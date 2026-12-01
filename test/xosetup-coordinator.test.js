// Adding a hypervisor, as the coordinator sees it: who may, which machine, and
// what reaches the person's phone while it runs.
//
//   node --test test/xosetup-coordinator.test.js
//
// ASKED FOR: onboarding a Xen Orchestra pool that proxies through a machine
// already in the fleet, "so you don't need the app to stay alive", with its
// progress on a Live Activity and the Dynamic Island. docs/hypervisors.md.
//
// The machines are played by a transport that answers from a function, the
// way runner-repo.test.js does it: what is pinned here is the coordinator's
// half, and the host's half has its own tests.

import test from 'node:test';
import assert from 'node:assert/strict';

import { ACTIVITY_FILL_EVERY_MS, CoordinatorCore, narrowProgress, narrowCertificate, SETUP_TEXT_MAX } from '../src/fleet/coordinator/core.js';
import { XOSETUP_STEPS, XOPOLICY_STEPS, XODEPLOY_STEPS, XOWATCHDOG_STEPS, PVESETUP_STEPS, XORECONNECT_STEPS } from '../src/fleet/protocol/intents.js';

const JOB = 'a1b2c3d4e5f6';
const admin = { email: 'eli@example.com', admin: true };
const member = { email: 'sam@example.com', admin: false };

/**
 * Permanent machines, a transport that records what each was sent, and a push
 * sender that records what each phone would have been shown.
 * @param {string[]} boxes
 * @param {(hostId: string, spec: any) => any} reply
 */
function fleet(boxes, reply) {
  /** @type {Array<{ devices: any[], message: any }>} */
  const sent = [];
  /** @type {Array<{ tokens: string[], update: any }>} */
  const activities = [];
  const push = {
    send: async (/** @type {any[]} */ devices, /** @type {any} */ message) => {
      sent.push({ devices, message });
      return { sent: devices.length, dead: [] };
    },
    activity: async (/** @type {string[]} */ tokens, /** @type {any} */ update) => {
      activities.push({ tokens, update });
      return { sent: tokens.length, dead: [] };
    },
  };
  const clock = { now: Date.now() };
  const core = new CoordinatorCore({ push: /** @type {any} */ (push), now: () => clock.now });
  for (const hostId of boxes) {
    core.registry.connect(hostId, () => {});
    core.registry.recordHealth(hostId, { hub: { reachable: true }, protocol: 7, maxSessions: 5, running: 0, free: 5, labels: [] });
  }
  /** @type {Array<{ hostId: string, spec: any }>} */
  const asked = [];
  core.send = /** @type {any} */ (async (/** @type {any} */ host, /** @type {any} */ spec) => {
    asked.push({ hostId: host.hostId, spec });
    return reply(host.hostId, spec);
  });
  return { core, asked, sent, activities, clock };
}

/** A machine that answers `begin` with a job, and anything else plainly. */
const machine = (/** @type {string} */ _hostId, /** @type {any} */ spec) =>
  spec.params.phase === 'begin'
    ? { ok: true, text: 'Ready for the sign-in.', xosetup: { job: JOB, state: 'waiting', key: 'k', keySig: 's', hostKey: 'h' } }
    : { ok: true, text: 'Running.', xosetup: { job: JOB, state: 'running', step: 0, of: XOSETUP_STEPS.length } };

const begin = (/** @type {any} */ requester, /** @type {any} */ extra = {}) => ({
  verb: 'xosetup',
  params: { phase: 'begin', address: 'xo.lan', pin: 'a'.repeat(64) },
  actor: requester ? `fleet:${requester.email}` : undefined,
  requester,
  ...extra,
});

test('adding a hypervisor is an admin’s, the probe included', async () => {
  const { core, asked } = fleet(['deb14'], machine);
  for (const verb of ['xoprobe', 'xosetup']) {
    const params = verb === 'xoprobe' ? { address: 'xo.lan' } : { phase: 'begin', address: 'xo.lan' };
    const r = await core.dispatch({ verb, params, actor: `fleet:${member.email}`, requester: member });
    assert.equal(r.ok, false, verb);
    assert.equal(r.error.code, 'not_admin', verb);
  }
  assert.equal(asked.length, 0, 'nothing reached a machine');
});

test('the probe asks every permanent machine and says which reached it, never a runner', async () => {
  const { core, asked } = fleet(['deb14', 'rpi-7550'], (hostId) => ({
    ok: true,
    text: hostId === 'deb14' ? 'Xen Orchestra answered.' : 'Nothing answered.',
    xoprobe:
      hostId === 'deb14'
        ? {
            reachable: true,
            xo: true,
            tls: true,
            cert: 'b'.repeat(64),
            certificate: { trusted: false, problems: ['self-signed'], subject: 'CN=xo.lan', issuer: 'CN=xo.lan', notBefore: '2026-01-01T00:00:00Z', notAfter: '2036-01-01T00:00:00Z', names: ['xo.lan'], extra: 'no' },
            version: '5.170',
            extra: 'not forwarded',
          }
        : { reachable: false, xo: null, tls: false, cert: null },
  }));
  core.registry.connect('gha-1', () => {}, { ephemeral: true });
  core.registry.recordHealth('gha-1', { hub: { reachable: true }, protocol: 7, maxSessions: 5, running: 0, free: 5, labels: [] });

  const r = await core.dispatch({ verb: 'xoprobe', params: { address: 'xo.lan' }, actor: `fleet:${admin.email}`, requester: admin });
  assert.deepEqual(asked.map((a) => a.hostId).sort(), ['deb14', 'rpi-7550']);
  const deb = r.probes.find((/** @type {any} */ p) => p.hostId === 'deb14');
  assert.deepEqual(deb, {
    hostId: 'deb14',
    reachable: true,
    xo: true,
    tls: true,
    cert: 'b'.repeat(64),
    certificate: {
      trusted: false,
      problems: ['self-signed'],
      subject: 'CN=xo.lan',
      issuer: 'CN=xo.lan',
      notBefore: '2026-01-01T00:00:00.000Z',
      notAfter: '2036-01-01T00:00:00.000Z',
      names: ['xo.lan'],
    },
    version: '5.170',
    // A MACHINE FROM BEFORE THE PROXMOX VE LOOK, as this stand-in answers:
    // it did not look, and the phone is told so rather than "nothing there".
    pveLooked: false,
  });
  assert.equal(r.probes.find((/** @type {any} */ p) => p.hostId === 'rpi-7550').reachable, false);
});

test('with several machines a person chooses, and every later phase goes back to that one', async () => {
  const { core, asked } = fleet(['deb14', 'rpi-7550'], machine);
  const unchosen = await core.dispatch(begin(admin));
  assert.equal(unchosen.ok, false);
  assert.equal(unchosen.error.code, 'ambiguous_host');

  const started = await core.dispatch(begin(admin, { preferHost: 'rpi-7550' }));
  assert.equal(started.ok, true, started.text);
  assert.equal(started.hostId, 'rpi-7550');
  assert.equal(started.xosetup.job, JOB);

  // Asking for another machine does not move it: the key is in rpi-7550's memory.
  const run = await core.dispatch({
    verb: 'xosetup',
    params: { phase: 'run', job: JOB, sealed: 'epk.iv.ct' },
    actor: `fleet:${admin.email}`,
    requester: admin,
    preferHost: 'deb14',
  });
  assert.equal(run.ok, true, run.text);
  assert.deepEqual(asked.map((a) => a.hostId), ['rpi-7550', 'rpi-7550']);
  assert.equal(asked[1].spec.params.sealed, 'epk.iv.ct');
});

test('a box a member enrolled is never sent an admin’s probe or setup', async () => {
  // A later audit: the probe and `begin` asked only whether a machine was
  // permanent. A box a member enrolled with a pin they minted was probed with
  // the admin's address, taken for `begin` by name or as the only permanent
  // box, and then sent `run` with the admin's sealed sign-in, to be opened
  // where that member has root.
  const { admit } = await import('./helpers/enrolled-hosts.js');
  const { core, asked } = fleet(['deb14'], machine);
  await admit(core, 'aaa-sam', { enrolledBy: member.email });
  core.registry.recordHealth('aaa-sam', { hub: { reachable: true }, protocol: 7, maxSessions: 5, running: 0, free: 5, labels: [] });

  await core.dispatch({ verb: 'xoprobe', params: { address: 'xo.lan' }, actor: `fleet:${admin.email}`, requester: admin });
  assert.deepEqual(asked.map((a) => a.hostId), ['deb14'], 'the admin’s probe reached a member’s box');

  asked.length = 0;
  const named = await core.dispatch(begin(admin, { preferHost: 'aaa-sam' }));
  assert.equal(named.error?.code, 'host_unavailable', named.text);

  // Nor is it the machine nobody had to choose, once it is the only one.
  core.hostDisconnected('deb14', 'gone');
  const alone = await core.dispatch(begin(admin));
  assert.equal(alone.error?.code, 'no_hosts', alone.text);
  assert.deepEqual(asked, [], 'a setup reached a box that does not act for the admin');
});

test('a job is only its owner’s, and a stranger hears the same as for a job that never was', async () => {
  const { core, asked } = fleet(['deb14'], machine);
  await core.dispatch(begin(admin));
  const other = { email: 'ops@example.com', admin: true };
  const theirs = await core.dispatch({ verb: 'xosetup', params: { phase: 'status', job: JOB }, actor: `fleet:${other.email}`, requester: other });
  const none = await core.dispatch({ verb: 'xosetup', params: { phase: 'status', job: 'ffffffffffff' }, actor: `fleet:${admin.email}`, requester: admin });
  assert.equal(theirs.ok, false);
  assert.equal(theirs.text, none.text);
  assert.equal(asked.length, 1, 'only the begin reached a machine');
});

test('progress becomes a Live Activity update with numbers only, and an Android notification', async () => {
  const { core, sent, activities } = fleet(['deb14'], machine);
  await core.registerDevice({ platform: 'ios', token: 'f'.repeat(64), actor: `fleet:${admin.email}` });
  await core.registerDevice({ platform: 'android', token: 'a'.repeat(64), actor: `fleet:${admin.email}` });
  await core.dispatch(begin(admin));

  const token = 'c0ffee'.repeat(12);
  const registered = core.registerSetupActivity(admin, { job: JOB, token });
  assert.equal(registered.ok, true, registered.text);
  assert.equal(core.registerSetupActivity(member, { job: JOB, token }).ok, false, 'somebody else’s job');

  await core.onHostMessage('deb14', { kind: 'event', event: 'xosetup.progress', job: JOB, step: 3, of: 8, phase: 'user', state: 'running', text: 'Making the fleetwright user on xo.lan.' });

  assert.equal(activities.length, 1);
  assert.deepEqual(activities[0].tokens, [token]);
  assert.equal(activities[0].update.event, 'update');
  // NOTHING A LOCK SCREEN SHOULD NOT SHOW: the address is in the sentence and
  // not in the activity, because the activity cannot be sealed.
  assert.deepEqual(activities[0].update.state, { step: 3, of: 8, phase: 'user', state: 'running' });
  assert.ok(!JSON.stringify(activities[0].update).includes('xo.lan'));

  // Android draws progress as an ongoing notification; iOS has the activity.
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].devices.map((/** @type {any} */ d) => d.platform), ['android']);
  assert.equal(sent[0].message.data.kind, 'xosetup');
  assert.equal(sent[0].message.data.name, `xosetup-${JOB}`, 'each step replaces the last');
  assert.equal(sent[0].message.drawnByApp, true, 'Android draws it as one ongoing notification, so FCM must not');

  // The end goes to both, and ends the activity.
  await core.onHostMessage('deb14', { kind: 'event', event: 'xosetup.progress', job: JOB, step: 8, of: 8, phase: 'done', state: 'done', text: 'xo.lan is in the fleet.' });
  assert.equal(activities[1].update.event, 'end');
  assert.ok(activities[1].update.dismissAt > Date.now());
  assert.deepEqual(sent[1].devices.map((/** @type {any} */ d) => d.platform).sort(), ['android', 'ios']);
  assert.equal(sent[1].message.title, 'Hypervisor added');
  // And a phone that opens later is told where it got to.
  assert.equal(core.registerSetupActivity(admin, { job: JOB, token }).progress.state, 'done');
});

test('a policy job building the edge router reaches the Lock Screen as a change, not a hypervisor added', async () => {
  // ASKED FOR: the Live Activity during "Applying what you chose", where the
  // OPNsense download takes minutes. The first version dropped every policy
  // report, because `apply` is not one of onboarding's steps.
  const { core, sent, activities, clock } = fleet(['deb14'], machine);
  await core.registerDevice({ platform: 'ios', token: 'f'.repeat(64), actor: `fleet:${admin.email}` });
  await core.registerDevice({ platform: 'android', token: 'a'.repeat(64), actor: `fleet:${admin.email}` });
  await core.dispatch(begin(admin));
  core.registerSetupActivity(admin, { job: JOB, token: 'c0ffee'.repeat(12) });
  const apply = XOPOLICY_STEPS.indexOf('apply');

  await core.onHostMessage('deb14', { kind: 'event', event: 'xosetup.progress', job: JOB, step: apply, of: XOPOLICY_STEPS.length, phase: 'apply', state: 'running', purpose: 'policy', text: 'Downloading OPNsense 26.7: 128 of 468 MB.' });
  assert.deepEqual(activities[0].update.state, { step: apply, of: XOPOLICY_STEPS.length, phase: 'apply', state: 'running' });
  assert.equal(sent[0].message.title, 'Changing what the fleet may use');
  assert.equal(sent[0].message.data.purpose, 'policy', 'Android draws its own words, so it is told which');

  assert.equal(activities[0].update.priority, 10, 'a step is news');

  // HOW FAR THE BUILD HAS GOT, in thousandths, and WHAT IS BEING BUILT AND
  // WHICH PART, so the Lock Screen says more than a percentage. Asked for:
  // "this needs proper progress", then "Why no actual updates in the live
  // activity?" A new part is news, sent at once.
  const progress = (/** @type {any} */ extra) => core.onHostMessage('deb14', { kind: 'event', event: 'xosetup.progress', job: JOB, step: apply, of: XOPOLICY_STEPS.length, phase: 'apply', state: 'running', purpose: 'policy', text: 'Writing the machine image’s disk to tn-vms: 192 of 3072 MB.', ...extra });
  await progress({ fill: 420, build: 'image', stage: 2, stages: 4 });
  assert.deepEqual(activities[1].update.state, { step: apply, of: XOPOLICY_STEPS.length, phase: 'apply', state: 'running', fill: 420, build: 'image', stage: 2, stages: 4 });
  assert.equal(activities[1].update.priority, 10);
  assert.equal(sent[1].message.data.fill, '420');
  assert.deepEqual([sent[1].message.data.build, sent[1].message.data.stage, sent[1].message.data.stages], ['image', '2', '4']);
  assert.equal(narrowProgress({ step: apply, of: 5, phase: 'apply', state: 'running', purpose: 'policy', fill: 1001 })?.fill, null, 'past the end is not a fill');
  assert.equal(narrowProgress({ step: apply, of: 5, phase: 'apply', state: 'running', purpose: 'policy', build: 'rm -rf' })?.build, null, 'a build from the fixed list only');

  // WHAT THE BYTES ARE DOING, as a key and megabytes, so the Lock Screen can
  // say "Writing the image's disk: 192 of 3072 MB" without the sentence,
  // which names the storage. A new key is news; the counts ride with the bar.
  await progress({ fill: 440, build: 'image', stage: 2, stages: 4, doing: 'keep', done: 192, total: 3072 });
  assert.deepEqual(activities.at(-1).update.state, { step: apply, of: XOPOLICY_STEPS.length, phase: 'apply', state: 'running', fill: 440, build: 'image', stage: 2, stages: 4, doing: 'keep', done: 192, total: 3072 });
  assert.equal(activities.at(-1).update.priority, 10, 'what the bytes are doing changed, which is news');
  assert.deepEqual([sent.at(-1).message.data.doing, sent.at(-1).message.data.done, sent.at(-1).message.data.total], ['keep', '192', '3072']);
  const narrowed = (/** @type {any} */ extra) => narrowProgress({ step: apply, of: 5, phase: 'apply', state: 'running', purpose: 'policy', ...extra });
  assert.equal(narrowed({ doing: 'rm -rf', done: 1, total: 2 }).doing, null, 'a key from the fixed list only');
  assert.deepEqual([narrowed({ doing: 'read', done: 3, total: 2 }).doing, narrowed({ doing: 'read', done: 1 }).done, narrowed({ doing: 'read', done: 1, total: 2_000_000 }).total], [null, null, null], 'the counts are held to each other and to a terabyte');
  assert.ok(!('doing' in activities.at(-1).update.state && narrowed({}).doing !== null), 'nothing said about bytes that are not moving');
  const n = activities.length;

  // THE BAR MOVING IS PACED. Apple throttles an app that spends its
  // priority-10 budget, which is what froze the Lock Screen at 5%: within
  // thirty seconds only Android hears it, and after that it goes at 5. The
  // megabytes move with the bar, not as news.
  await progress({ fill: 470, build: 'image', stage: 2, stages: 4, doing: 'keep', done: 400, total: 3072 });
  assert.equal(activities.length, n, 'the bar moving was sent to Apple at once');
  assert.equal(sent.at(-1).message.data.fill, '470', 'Android draws every one');
  clock.now += ACTIVITY_FILL_EVERY_MS;
  await progress({ fill: 520, build: 'image', stage: 2, stages: 4, doing: 'keep', done: 600, total: 3072 });
  assert.deepEqual([activities[n].update.state.fill, activities[n].update.state.done, activities[n].update.priority], [520, 600, 5]);

  await core.onHostMessage('deb14', { kind: 'event', event: 'xosetup.progress', job: JOB, step: XOPOLICY_STEPS.length, of: XOPOLICY_STEPS.length, phase: 'done', state: 'done', purpose: 'policy', text: 'The edge router is up.' });
  assert.equal(activities.at(-1).update.event, 'end');
  assert.equal(activities.at(-1).update.priority, 10, 'the end is news');
  assert.equal(sent.at(-1).message.title, 'What the fleet may use is changed');

  // A policy step from a host that did not say it is one is refused, as any
  // phase onboarding does not have is.
  assert.equal(narrowProgress({ step: apply, of: XOPOLICY_STEPS.length, phase: 'apply', state: 'running' }), null);
});

// THE WHOLE SENTENCE. A failed Apply's end said what stopped it, what it
// left behind and what to do next, in 400 characters; the coordinator kept
// 200 and the person read "…the same), so" on a Lock Screen and nothing
// after it.
test('a job’s end reaches the phone whole, up to the coordinator’s own cap', async () => {
  const { core, sent } = fleet(['deb14'], machine);
  await core.registerDevice({ platform: 'android', token: 'a'.repeat(64), actor: `fleet:${admin.email}` });
  await core.dispatch(begin(admin, { preferHost: 'deb14' }));
  const end = 'Applying what you chose stopped: the machine image’s build VM stopped before it said the install was done (the last it said was that clearing what would make two machines cloned from it the same), so it was not made the template. Its build VM was kept, stopped, as "fleetwright-image-build (stopped before done)". Applying again removes it and starts over. Before it stopped: the edge router pair was rebuilt and answers. The resource set is as you chose.';
  assert.ok(end.length > 200 && end.length < SETUP_TEXT_MAX, `the sentence is ${end.length} characters`);
  const apply = XOPOLICY_STEPS.indexOf('apply');
  await core.onHostMessage('deb14', { kind: 'event', event: 'xosetup.progress', job: JOB, step: apply, of: XOPOLICY_STEPS.length, phase: 'apply', state: 'failed', purpose: 'policy', text: end });
  assert.equal(sent.at(-1).message.title, 'The change stopped');
  assert.equal(sent.at(-1).message.body, end, 'the push carries less than the box said');
  assert.equal(core.setups.get(JOB)?.last?.text, end, 'the record carries less than the box said');
  // And the cap is a cap: a sentence past it is cut there, not refused.
  await core.onHostMessage('deb14', { kind: 'event', event: 'xosetup.progress', job: JOB, step: apply, of: XOPOLICY_STEPS.length, phase: 'apply', state: 'failed', purpose: 'policy', text: 'x'.repeat(SETUP_TEXT_MAX + 50) });
  assert.equal(sent.at(-1).message.body.length, SETUP_TEXT_MAX);
});

test('only the machine running a job can report on it, and only in its known shape', async () => {
  const { core, sent, activities } = fleet(['deb14', 'rpi-7550'], machine);
  await core.registerDevice({ platform: 'android', token: 'a'.repeat(64), actor: `fleet:${admin.email}` });
  await core.dispatch(begin(admin, { preferHost: 'deb14' }));
  core.registerSetupActivity(admin, { job: JOB, token: 'c0ffee'.repeat(12) });

  await core.onHostMessage('rpi-7550', { kind: 'event', event: 'xosetup.progress', job: JOB, step: 1, of: 8, phase: 'sign-in', state: 'running' });
  assert.equal(sent.length + activities.length, 0, 'another machine cannot paint onto it');

  for (const bad of [
    { step: 9, of: 8, phase: 'user', state: 'running' },
    { step: 1, of: 8, phase: 'rm -rf', state: 'running' },
    { step: 1, of: 8, phase: 'user', state: 'exploded' },
    { step: 1.5, of: 8, phase: 'user', state: 'running' },
  ]) {
    assert.equal(narrowProgress(bad), null, JSON.stringify(bad));
  }
  assert.equal(narrowProgress({ step: 0, of: 8, phase: 'connect', state: 'running', text: 'a\u0007b' })?.text, 'a b');
});

test('a machine that stops acting for a setup’s owner cannot report on it, and the setup ends', async () => {
  // Removing the admin who enrolled a box changes neither its name nor its
  // key, so another admin's setup on it kept taking the box's frames: its own
  // words and a "Hypervisor added" with nothing behind it reached every
  // admin's phone, from a machine its removed admin alone now runs (seventh
  // audit). #retier records that change on the registry; this is it.
  const { core, sent, activities } = fleet(['deb14'], machine);
  await core.registerDevice({ platform: 'android', token: 'a'.repeat(64), actor: `fleet:${admin.email}` });
  await core.dispatch(begin(admin));
  const token = 'c0ffee'.repeat(12);
  assert.equal(core.registerSetupActivity(admin, { job: JOB, token }).ok, true);

  core.registry.actFor('deb14', 'gone@example.com');
  await core.onHostMessage('deb14', { kind: 'event', event: 'xosetup.progress', job: JOB, step: 8, of: 8, phase: 'done', state: 'done', text: 'Open https://example.invalid to finish.' });
  assert.equal(sent.length + activities.length, 0, 'a box that no longer acts for the owner painted onto their job');
  assert.equal(core.registerSetupActivity(admin, { job: JOB, token }).ok, false, 'the setup outlived the box acting for its owner');
});

test('the Live Activity route is the owner’s and takes a token, nothing else', () => {
  const { core } = fleet(['deb14'], machine);
  assert.equal(core.registerSetupActivity(admin, { job: 'nope', token: 'c0ffee'.repeat(12) }).error.code, 'bad_params');
  assert.equal(core.registerSetupActivity(admin, { job: JOB, token: 'not hex' }).error.code, 'bad_params');
  assert.equal(core.registerSetupActivity(admin, { job: JOB, token: 'c0ffee'.repeat(12) }).error.code, 'unknown_job');
});

test('a certificate is called trusted only when the machine said so and named nothing wrong with it', () => {
  // The doubtful case lands on the side that asks the person.
  assert.equal(narrowCertificate({ trusted: true, problems: ['expired'] })?.trusted, false);
  assert.equal(narrowCertificate({ trusted: 'yes', problems: [] })?.trusted, false);
  assert.equal(narrowCertificate({ trusted: true, problems: [] })?.trusted, true);
  // Only the problems there are words for, and nothing that is not a date.
  const odd = narrowCertificate({ problems: ['self-signed', 'rm -rf'], notAfter: 'tomorrow', subject: 'CN=a\u0007b' });
  assert.deepEqual(odd?.problems, ['self-signed']);
  assert.equal(odd?.notAfter, null);
  assert.equal(odd?.subject, 'CN=a b');
  assert.equal(narrowCertificate(null), null);
});

test('a job outlives the coordinator being rebuilt from storage between phases', async () => {
  // The Worker's Durable Object is evicted between messages as a matter of
  // course: begun on one instance, run and reported on the next.
  const first = fleet(['deb14'], machine);
  let changed = 0;
  first.core.onStateChanged = () => changed++;
  await first.core.dispatch(begin(admin));
  assert.ok(changed > 0, 'a begun job asks to be written down');
  const stored = JSON.parse(JSON.stringify(first.core.serialiseSetups()));

  const second = fleet(['deb14'], machine);
  await second.core.registerDevice({ platform: 'android', token: 'a'.repeat(64), actor: `fleet:${admin.email}` });
  second.core.restoreSetups(stored);
  const ran = await second.core.dispatch({ verb: 'xosetup', params: { phase: 'run', job: JOB, sealed: 'a.b.c' }, actor: `fleet:${admin.email}`, requester: admin });
  assert.equal(ran.ok, true, ran.text);
  assert.equal(second.asked.at(-1)?.hostId, 'deb14');
  await second.core.onHostMessage('deb14', { kind: 'event', event: 'xosetup.progress', job: JOB, step: 1, of: 8, phase: 'sign-in', state: 'running' });
  assert.equal(second.sent.length, 1, 'progress from the machine still running it is shown');
  // Still nobody else's after the restore.
  const theirs = await second.core.dispatch({ verb: 'xosetup', params: { phase: 'status', job: JOB }, actor: 'fleet:other@example.com', requester: { email: 'other@example.com', admin: true } });
  assert.equal(theirs.error?.code, 'unknown_job');
  // And a stored row that is not a job's shape is not half-believed.
  const third = fleet(['deb14'], machine);
  third.core.restoreSetups([['nope', {}], [JOB, { hostId: 5 }], 'junk']);
  assert.equal(third.core.setups.size, 0);
});

test('a machine that did not answer the probe is not listed as finding nothing', async () => {
  const { core } = fleet(['deb14', 'rpi-7550'], (hostId) =>
    hostId === 'deb14'
      ? { ok: true, text: 'Xen Orchestra answered.', xoprobe: { reachable: true, xo: true, tls: true, cert: 'b'.repeat(64) } }
      : { ok: false, error: { code: 'unknown_verb' }, text: 'This machine does not know xoprobe.' });
  const r = await core.dispatch({ verb: 'xoprobe', params: { address: 'xo.lan' }, actor: `fleet:${admin.email}`, requester: admin });
  assert.deepEqual(r.probes.map((/** @type {any} */ p) => p.hostId), ['deb14']);
  assert.match(r.hosts.find((/** @type {any} */ h) => h.hostId === 'rpi-7550').text, /does not know/);
});

test('a plain-HTTP setup reaches its machine with the person’s acceptance and no pin', async () => {
  const { core, asked } = fleet(['deb14'], machine);
  const r = await core.dispatch({ verb: 'xosetup', params: { phase: 'begin', address: 'xo.lan', plain: 'accepted' }, actor: `fleet:${admin.email}`, requester: admin });
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(asked.at(-1)?.spec.params, { phase: 'begin', address: 'xo.lan', plain: 'accepted' });
  // Only the one word: anything else is not an acceptance.
  const odd = await core.dispatch({ verb: 'xosetup', params: { phase: 'begin', address: 'xo.lan', plain: 'yes' }, actor: `fleet:${admin.email}`, requester: admin });
  assert.equal(odd.ok, false);
});

// A POOL WITH NO XEN ORCHESTRA. The machine installs it with the installer's
// own xo-remote-deploy.sh and goes on into onboarding against it, in one job,
// so the coordinator's part is the same three: the probe, the routing, and
// what reaches the phone.

// A key's fingerprint twice, as narrowSsh wants it: OpenSSH's form and hex,
// the same digest. GitHub's published ed25519 host key's.
const KEY = 'SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU';
const KEY_HEX = Buffer.from('+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU', 'base64').toString('hex');

test('the probe says over SSH a key and a yes or no, and cannot tell stays cannot tell', async () => {
  const { core } = fleet(['deb14', 'rpi-7550', 'old', 'holder', 'shouty'], (hostId) => {
    if (hostId === 'old') return { ok: true, text: 'Nothing answered.', xoprobe: { reachable: false, xo: null, tls: false, cert: null } };
    // WHY, beside a no: the server's own words, one line, and nothing beside
    // a yes or a cannot tell, where there is no failure to explain.
    if (hostId === 'holder' || hostId === 'shouty') {
      const said = hostId === 'holder' ? 'connect to host 192.168.1.128 port 22: Connection refused' : `refused\u0007\nby\u2028${'x'.repeat(400)}`;
      return { ok: true, text: 'Something answered.', xoprobe: { reachable: true, xo: false, tls: true, cert: null, ssh: { reachable: false, keys: [], deploy: true, missing: [], said } } };
    }
    return {
      ok: true,
      text: 'The pool master answered.',
      xoprobe: {
        reachable: true,
        xo: false,
        tls: true,
        cert: null,
        ssh:
          hostId === 'deb14'
            ? {
                reachable: true,
                keys: [
                  { type: 'ssh-ed25519', fingerprint: KEY, sha256: KEY_HEX },
                  { type: 'ssh-dss', fingerprint: KEY, sha256: KEY_HEX },
                  // The person would compare one digest and the machine be pinned to another.
                  { type: 'ssh-rsa', fingerprint: KEY, sha256: 'b'.repeat(64) },
                ],
                deploy: true,
                missing: [],
                banner: 'SSH-2.0-OpenSSH_9.6 not forwarded',
              }
            : { reachable: 'maybe', keys: 'none', deploy: 'no', missing: ['getopt', 'rm -rf'] },
      },
    };
  });
  const r = await core.dispatch({ verb: 'xoprobe', params: { address: 'xcp1.lan' }, actor: `fleet:${admin.email}`, requester: admin });
  const by = Object.fromEntries(r.probes.map((/** @type {any} */ p) => [p.hostId, p]));
  assert.deepEqual(by.deb14.ssh, { reachable: true, keys: [{ type: 'ssh-ed25519', fingerprint: KEY, sha256: KEY_HEX }], deploy: true, missing: [] });
  assert.deepEqual(by['rpi-7550'].ssh, { reachable: null, keys: [], deploy: null, missing: ['getopt'] });
  assert.equal(by.holder.ssh.said, 'connect to host 192.168.1.128 port 22: Connection refused');
  assert.equal(by.shouty.ssh.said, `refused by ${'x'.repeat(149)}`, 'one printable line, cut to 160');
  assert.equal('said' in by.deb14.ssh, false, 'a machine that reached it has no reason');
  // A host too old to look over SSH has said nothing about it, and is not
  // listed as finding no key.
  assert.equal('ssh' in by.old, false);
});

test('an install is begun like a setup, and a machine too old for it is said to be', async () => {
  const install = { verb: 'xosetup', params: { phase: 'deploy', address: 'xcp1.lan', pin: KEY_HEX }, actor: `fleet:${admin.email}`, requester: admin };
  const { core, asked } = fleet(['deb14', 'rpi-7550'], (_hostId, spec) =>
    spec.params.phase === 'deploy'
      ? { ok: true, text: 'Ready for the passwords.', xosetup: { job: JOB, state: 'waiting', key: 'k', keySig: 's', hostKey: 'h', can: ['deploy'] } }
      : machine(_hostId, spec));
  // Placed as a begin is: two machines are a choice.
  assert.equal((await core.dispatch(install)).error.code, 'ambiguous_host');
  const begun = await core.dispatch({ ...install, preferHost: 'rpi-7550' });
  assert.equal(begun.ok, true, begun.text);
  assert.equal(begun.hostId, 'rpi-7550');
  // And its job is recorded, so every later phase goes back to that machine.
  const run = await core.dispatch({ verb: 'xosetup', params: { phase: 'run', job: JOB, sealed: 'a.b.c' }, actor: `fleet:${admin.email}`, requester: admin, preferHost: 'deb14' });
  assert.equal(run.ok, true, run.text);
  assert.deepEqual(asked.map((a) => a.hostId), ['rpi-7550', 'rpi-7550']);

  // AN OLDER MACHINE refuses the phase as a value it does not know, in words
  // about a parameter; the person is told what it means.
  const old = fleet(['deb14'], () => ({ ok: false, error: { code: 'bad_params' }, text: 'xosetup.phase must be one of begin, run, status, cancel, policy' }));
  const refused = await old.core.dispatch(install);
  assert.equal(refused.error.code, 'host_outdated');
  assert.match(refused.text, /deb14 is too old to install Xen Orchestra/);
  assert.equal(old.core.setups.size, 0, 'no job recorded for an install that never began');
});

test('an install reaches the Lock Screen as one, through its own steps and onboarding’s', async () => {
  const { core, sent, activities } = fleet(['deb14'], machine);
  await core.registerDevice({ platform: 'android', token: 'a'.repeat(64), actor: `fleet:${admin.email}` });
  await core.dispatch({ verb: 'xosetup', params: { phase: 'deploy', address: 'xcp1.lan', pin: KEY_HEX }, actor: `fleet:${admin.email}`, requester: admin });
  core.registerSetupActivity(admin, { job: JOB, token: 'c0ffee'.repeat(12) });
  const of = XODEPLOY_STEPS.length;
  const image = XODEPLOY_STEPS.indexOf('image');

  await core.onHostMessage('deb14', { kind: 'event', event: 'xosetup.progress', job: JOB, step: image, of, phase: 'image', state: 'running', purpose: 'deploy', fill: 300, text: 'Downloading Debian 13: 30%.' });
  assert.deepEqual(activities[0].update.state, { step: image, of, phase: 'image', state: 'running', fill: 300 });
  assert.equal(sent[0].message.title, 'Installing Xen Orchestra');
  assert.equal(sent[0].message.data.purpose, 'deploy');

  // Onboarding's steps are an install's too, once its Xen Orchestra is up.
  const user = XODEPLOY_STEPS.indexOf('user');
  await core.onHostMessage('deb14', { kind: 'event', event: 'xosetup.progress', job: JOB, step: user, of, phase: 'user', state: 'running', purpose: 'deploy' });
  assert.equal(activities[1].update.state.phase, 'user');

  await core.onHostMessage('deb14', { kind: 'event', event: 'xosetup.progress', job: JOB, step: of, of, phase: 'done', state: 'done', purpose: 'deploy' });
  assert.equal(sent.at(-1)?.message.title, 'Xen Orchestra installed and added');
  // An install's own step from a host that did not say it is one is refused.
  assert.equal(narrowProgress({ step: image, of, phase: 'image', state: 'running' }), null);
});

// ADDING THE WATCHDOG and SETTING UP PROXMOX VE are each begun as an install
// is, pinned to an SSH host key, and each reaches the phone as its own job.
for (const c of [
  { phase: 'watchdog', steps: XOWATCHDOG_STEPS, step: 'add', running: 'Adding the reconnect watchdog', done: 'Watchdog added', outdated: /deb14 is too old to add the reconnect watchdog/ },
  { phase: 'pve', steps: PVESETUP_STEPS, step: 'image', running: 'Setting up Proxmox VE', done: 'Proxmox VE set up', outdated: /deb14 is too old to set up Proxmox VE/ },
]) {
  test(`${c.phase} is begun as an install is, and reaches the phone as its own job`, async () => {
    const ask = { verb: 'xosetup', params: { phase: c.phase, address: 'xcp1.lan', pin: KEY_HEX }, actor: `fleet:${admin.email}`, requester: admin };
    const { core, sent, asked } = fleet(['deb14'], (_hostId, spec) =>
      spec.params.phase === c.phase
        ? { ok: true, text: 'Ready for the root password.', xosetup: { job: JOB, state: 'waiting', key: 'k', keySig: 's', hostKey: 'h', can: [c.phase] } }
        : machine(_hostId, spec));
    await core.registerDevice({ platform: 'android', token: 'a'.repeat(64), actor: `fleet:${admin.email}` });
    const begun = await core.dispatch(ask);
    assert.equal(begun.ok, true, begun.text);
    // Its job recorded, so the sealed root password goes to the same machine.
    const run = await core.dispatch({ verb: 'xosetup', params: { phase: 'run', job: JOB, sealed: 'a.b.c' }, actor: `fleet:${admin.email}`, requester: admin });
    assert.equal(run.ok, true, run.text);
    assert.deepEqual(asked.map((a) => a.hostId), ['deb14', 'deb14']);

    const of = c.steps.length;
    const at = c.steps.indexOf(c.step);
    await core.onHostMessage('deb14', { kind: 'event', event: 'xosetup.progress', job: JOB, step: at, of, phase: c.step, state: 'running', purpose: c.phase });
    assert.equal(sent.at(-1)?.message.title, c.running);
    assert.equal(sent.at(-1)?.message.data.purpose, c.phase);
    await core.onHostMessage('deb14', { kind: 'event', event: 'xosetup.progress', job: JOB, step: of, of, phase: 'done', state: 'done', purpose: c.phase });
    assert.equal(sent.at(-1)?.message.title, c.done);
    // Its own step from a host that did not say it is one is refused.
    if (!XOSETUP_STEPS.includes(c.step)) assert.equal(narrowProgress({ step: at, of, phase: c.step, state: 'running' }), null);

    const old = fleet(['deb14'], () => ({ ok: false, error: { code: 'bad_params' }, text: 'xosetup.phase must be one of begin, run, status, cancel, policy, deploy' }));
    const refused = await old.core.dispatch(ask);
    assert.equal(refused.error.code, 'host_outdated');
    assert.match(refused.text, c.outdated);
  });
}

test('a holder the job removed to make it again is retired, and only the owner’s own', async () => {
  // ASKED FOR: "Recreating holder didn't delete old one". The VM was gone;
  // the host under its name sat under Machines as "not reporting" beside
  // the new one, for good. The job reports the name it removed, and the
  // coordinator retires that host, held to the job's box and its owner.
  const { admit, makeAdmin } = await import('./helpers/enrolled-hosts.js');
  const { core } = fleet(['deb14', 'rpi-7550'], machine);
  await makeAdmin(core, admin.email);
  await admit(core, 'holder-a1b2c3', { enrolledBy: `holder:${admin.email}` });
  await admit(core, 'holder-b2c3d4', { enrolledBy: 'holder:somebody-else@example.com' });
  await core.dispatch(begin(admin, { preferHost: 'deb14' }));
  const gone = (/** @type {string} */ name) => core.hostIds.get(name)?.revokedAt != null;
  // Not from a box that is not running the job, not a name that is not a
  // holder's, not another person's holder, and never the box itself.
  await core.onHostMessage('rpi-7550', { kind: 'event', event: 'xosetup.holder-removed', job: JOB, hostId: 'holder-a1b2c3' });
  await core.onHostMessage('deb14', { kind: 'event', event: 'xosetup.holder-removed', job: JOB, hostId: 'rpi-7550' });
  await core.onHostMessage('deb14', { kind: 'event', event: 'xosetup.holder-removed', job: JOB, hostId: 'holder-b2c3d4' });
  await core.onHostMessage('deb14', { kind: 'event', event: 'xosetup.holder-removed', job: JOB, hostId: 'deb14' });
  assert.deepEqual([gone('holder-a1b2c3'), gone('holder-b2c3d4'), gone('rpi-7550'), gone('deb14')], [false, false, false, false]);
  // The owner's own, from the box running the job: revoked, off the list a
  // phone reads, and the ring says why.
  await core.onHostMessage('deb14', { kind: 'event', event: 'xosetup.holder-removed', job: JOB, hostId: 'holder-a1b2c3' });
  assert.equal(gone('holder-a1b2c3'), true);
  assert.ok(!core.hostIds.list().some((/** @type {any} */ h) => h.hostId === 'holder-a1b2c3'), 'still listed');
  assert.ok(!core.registry.hosts.has('holder-a1b2c3'));
  assert.ok(core.events.some((/** @type {any} */ e) => e.event === 'host.retired' && e.hostId === 'holder-a1b2c3' && /removed by deb14/.test(e.text)));
  // Said once: a second report of the same name is nothing to do.
  const before = core.events.length;
  await core.onHostMessage('deb14', { kind: 'event', event: 'xosetup.holder-removed', job: JOB, hostId: 'holder-a1b2c3' });
  assert.equal(core.events.length, before);
});

test('a reconnect runs on the pool’s own machine and reaches the Lock Screen as one', async () => {
  // ASKED FOR: "When Xen shows no pool, reconnecting all hosts usually fixes
  // it. Why don't we do it instead of me logging in?" A reconnect is a setup
  // job whose sealed sign-in says so; the coordinator sees it only in how the
  // machine reports. It is begun where the pool is held, the pool's own
  // machine when it has one, which runs no sessions and is still a machine
  // the admin's setup may go to.
  const { admit, makeAdmin } = await import('./helpers/enrolled-hosts.js');
  const { core, asked, sent, activities } = fleet(['deb14'], machine);
  await makeAdmin(core, admin.email);
  await admit(core, 'holder-a1b2c3', { enrolledBy: `holder:${admin.email}` });
  core.registry.recordHealth('holder-a1b2c3', { hub: { reachable: true }, protocol: 7, maxSessions: 5, running: 0, free: 5, labels: [] });
  await core.registerDevice({ platform: 'android', token: 'a'.repeat(64), actor: `fleet:${admin.email}` });
  const begun = await core.dispatch(begin(admin, { preferHost: 'holder-a1b2c3' }));
  assert.equal(begun.hostId, 'holder-a1b2c3', begun.text);
  assert.deepEqual(asked.map((a) => a.hostId), ['holder-a1b2c3']);
  core.registerSetupActivity(admin, { job: JOB, token: 'c0ffee'.repeat(12) });

  const of = XORECONNECT_STEPS.length;
  const step = XORECONNECT_STEPS.indexOf('reconnect');
  await core.onHostMessage('holder-a1b2c3', { kind: 'event', event: 'xosetup.progress', job: JOB, step, of, phase: 'reconnect', state: 'running', purpose: 'reconnect', text: '1 of 3 servers reconnected.' });
  assert.equal(activities.length, 1, 'a reconnect’s step was refused as one onboarding does not have');
  assert.deepEqual(activities[0].update.state, { step, of, phase: 'reconnect', state: 'running' });
  assert.equal(sent[0].message.title, 'Reconnecting Xen Orchestra’s servers');
  assert.equal(sent[0].message.data.purpose, 'reconnect', 'Android draws its own words, so it is told which');

  // STORAGE LAST, after the servers: asked for, "reconnect a host in a pool
  // plus reconnect a storage repo". The box says how far, in words.
  const storage = XORECONNECT_STEPS.indexOf('storage');
  assert.equal(storage, of - 1, 'storage is not the reconnect’s last step');
  await core.onHostMessage('holder-a1b2c3', { kind: 'event', event: 'xosetup.progress', job: JOB, step: storage, of, phase: 'storage', state: 'running', purpose: 'reconnect', text: 'Reconnecting storage: 2 of 3.' });
  assert.equal(activities.length, 2, 'the storage step was refused');
  assert.deepEqual(activities[1].update.state, { step: storage, of, phase: 'storage', state: 'running' });
  assert.equal(sent[1].message.body, 'Reconnecting storage: 2 of 3.');
  assert.equal(sent[1].message.data.phase, 'storage');

  await core.onHostMessage('holder-a1b2c3', { kind: 'event', event: 'xosetup.progress', job: JOB, step: of, of, phase: 'done', state: 'failed', purpose: 'reconnect', text: '1 of 3 servers are connected again; Xen Orchestra shows 1 pool.' });
  assert.equal(activities[2].update.event, 'end');
  assert.equal(sent[2].message.title, 'The pools did not come back');

  // A reconnect's step from a host that did not say it is one is refused, and
  // so is a step a reconnect does not have.
  assert.equal(narrowProgress({ step, of, phase: 'reconnect', state: 'running' }), null);
  assert.equal(narrowProgress({ step: 2, of, phase: 'inventory', state: 'running', purpose: 'reconnect' }), null);
  assert.equal(narrowProgress({ step: of, of, phase: 'done', state: 'done', purpose: 'reconnect' })?.purpose, 'reconnect');
});
