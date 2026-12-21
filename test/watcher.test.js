// The session watcher: noticing that a session needs a person.
//
//   node --test test/
//
// The behaviour worth pinning is what it does NOT do. A session parked at a
// prompt for an hour must produce one notification, not 180 — a phone that
// cries wolf gets its notifications turned off, which costs you the one that
// mattered.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { SessionWatcher } from '../src/fleet/host/watcher.js';
import { HubClient } from '../src/fleet/host/hub-client.js';
import { startStubHub, sessionRecord } from './helpers/stub-hub.js';

/**
 * The CLI's own word that it is mid-turn (src/core/activity.js). A restart is
 * only ever for a session that SAYS it is working while its screen is frozen;
 * a still pane with no such word is cannot-tell, and is reported as waiting
 * rather than restarted onto.
 */
const WORKING = 'Reading files…\n  esc to interrupt';

/** The CLI's own hook record saying the same (src/core/activity.js), which is what the restart gate reads. */
const HOOK_WORKING = { phase: 'working', event: 'PreToolUse', at: Date.now() };

const RESUME_DIALOG = [
  'This session is 6d 12h old and 347.8k tokens.',
  '  > 1. Resume from summary (recommended)',
  '    2. Resume full session as-is',
].join('\n');

/**
 * @param {import('node:test').TestContext} t
 * @param {object} [hubOpts]
 */
async function watcherFor(t, hubOpts = {}) {
  const stub = await startStubHub(hubOpts);
  t.after(() => stub.close());
  /** @type {Record<string, any>[]} */
  const events = [];
  const watcher = new SessionWatcher({
    hub: new HubClient({ baseUrl: stub.baseUrl, readTimeoutMs: 2000 }),
    emit: (e) => events.push(e),
  });
  return { stub, watcher, events };
}

test('the first pass is quiet, because a restart is not news', async (t) => {
  // Everything is "new" when the sidecar starts. Announcing all of it would
  // mean a notification storm every time the service is restarted.
  const { watcher, events } = await watcherFor(t, {
    sessions: [sessionRecord('live', { status: 'running' })],
    panes: { live: RESUME_DIALOG },
  });

  await watcher.tick({ quiet: true });

  assert.deepEqual(events, []);
});

test('a session that starts waiting produces exactly one event', async (t) => {
  const { stub, watcher, events } = await watcherFor(t, {
    sessions: [sessionRecord('live', { status: 'running' })],
    panes: { live: 'working away, nothing to see' },
  });
  await watcher.tick({ quiet: true });

  stub.panes.live = RESUME_DIALOG;
  await watcher.tick();
  await watcher.tick();
  await watcher.tick();

  const waiting = events.filter((e) => e.event === 'session.awaiting-input');
  assert.equal(waiting.length, 1, 'the transition is the event, not the state');
  assert.equal(waiting[0].name, 'live');
});

test('answering the prompt and hitting another one notifies again', async (t) => {
  // Deduplication must not become "tell me once, ever".
  const { stub, watcher, events } = await watcherFor(t, {
    sessions: [sessionRecord('live', { status: 'running' })],
    panes: { live: 'busy' },
  });
  await watcher.tick({ quiet: true });

  stub.panes.live = RESUME_DIALOG;
  await watcher.tick();
  stub.panes.live = 'busy again';
  await watcher.tick();
  stub.panes.live = 'Do you want to proceed?';
  await watcher.tick();

  assert.equal(events.filter((e) => e.event === 'session.awaiting-input').length, 2);
});

test('a session that ends is reported once', async (t) => {
  const { stub, watcher, events } = await watcherFor(t, {
    sessions: [sessionRecord('live', { status: 'running' })],
    panes: { live: 'busy' },
  });
  await watcher.tick({ quiet: true });

  stub.sessions[0].status = 'stopped';
  delete stub.panes.live;
  await watcher.tick();
  await watcher.tick();

  const ended = events.filter((e) => e.event === 'session.ended');
  assert.equal(ended.length, 1);
  assert.equal(ended[0].name, 'live');
});

test('a session that errors is an error, not an ordinary ending', async (t) => {
  const { stub, watcher, events } = await watcherFor(t, {
    sessions: [sessionRecord('live', { status: 'running' })],
    panes: { live: 'busy' },
  });
  await watcher.tick({ quiet: true });

  stub.sessions[0].status = 'error';
  stub.sessions[0].detail = 'session exited immediately';
  delete stub.panes.live;
  await watcher.tick();

  const [event] = events;
  assert.equal(event.event, 'session.error');
  assert.match(event.text, /exited immediately/);
});

test('Remote Control coming online is announced with its URL', async (t) => {
  // The one event that is useful rather than urgent: it is the moment the
  // session becomes drivable from the phone that just got the notification.
  const { stub, watcher, events } = await watcherFor(t, {
    sessions: [sessionRecord('live', { status: 'running' })],
    panes: { live: 'starting up' },
  });
  await watcher.tick({ quiet: true });

  stub.panes.live = '/remote-control is active · Continue here, on your phone, or at\nhttps://claude.ai/code/session_016zfBs7LYmQwg7WqfD6dY3M';
  await watcher.tick();
  await watcher.tick();

  const rc = events.filter((e) => e.event === 'session.rc-online');
  assert.equal(rc.length, 1, 'once, not on every poll');
  assert.equal(rc[0].url, 'https://claude.ai/code/session_016zfBs7LYmQwg7WqfD6dY3M');
});

test('what became of a message is told once each, as fields and no sentence; a restart says only what it just lost', async (t) => {
  // The hub's list (core/messages.js): who, how many bytes, and what
  // happened. This box's watcher adds no words of its own; the coordinator
  // writes the sentence from the fields (core.js messageEventText).
  const BY = 'fleet:e@example.com';
  const at = Date.now();
  const before = [
    { key: 'm1:queued', kind: 'queued', name: 'live', by: BY, bytes: 40, at: at - 600_000, position: 1 },
    { key: 'm0:dropped', kind: 'dropped', name: 'live', by: BY, bytes: 12, at: at - 600_000, why: 'restart' },
    // Lost when this machine restarted a moment ago: somebody is waiting to hear.
    { key: 'm2:dropped', kind: 'dropped', name: 'live', by: BY, bytes: 7, at: at - 5_000, why: 'restart' },
  ];
  const { stub, watcher, events } = await watcherFor(t, {
    sessions: [sessionRecord('live', { status: 'running' })],
    panes: { live: 'working away, nothing to see' },
    facts: { messageEvents: before },
  });

  // THE FIRST, QUIET PASS: nothing that was already there, but the loss is said.
  await watcher.tick({ quiet: true });
  assert.deepEqual(events, [{ event: 'session.message-dropped', name: 'live', by: BY, bytes: 7, why: 'restart' }]);

  // AFTER THAT, each new one once, with exactly its own fields.
  stub.setFacts({
    messageEvents: [
      ...before,
      // From 36, which message it was: the id the reply to `send` carried.
      { key: 'm3:queued', kind: 'queued', name: 'live', messageId: 'm3', by: BY, bytes: 9, at, position: 2, text: 'never forwarded', words: 'nor this' },
      { key: 'm3:delivered', kind: 'delivered', name: 'live', messageId: 'm3', by: BY, bytes: 9, at, waitedMs: 4_200, interrupted: true, confirmed: 'hook' },
      // An id that is not one is not passed on.
      { key: 'm4:dropped', kind: 'dropped', name: 'live', messageId: 'not an id\nat all', by: BY, bytes: 3, at, why: 'expired' },
      // Not one of the three things that happen to a message: not passed on.
      { key: 'm5:exploded', kind: 'exploded', name: 'live', by: BY, bytes: 3, at },
      'not an event',
    ],
  });
  events.length = 0;
  await watcher.tick();
  await watcher.tick();
  assert.deepEqual(events, [
    { event: 'session.message-queued', name: 'live', messageId: 'm3', by: BY, bytes: 9, position: 2 },
    { event: 'session.message-delivered', name: 'live', messageId: 'm3', by: BY, bytes: 9, waitedMs: 4_200, interrupted: true, confirmed: 'hook' },
    { event: 'session.message-dropped', name: 'live', by: BY, bytes: 3, why: 'expired' },
  ]);

  // A hub from before messages publishes no list: nothing, and no error.
  stub.setFacts({});
  events.length = 0;
  await watcher.tick();
  assert.deepEqual(events, []);
});

test('the hub being unreachable is not an event, and forgets nothing', async (t) => {
  // The hub going down is already reported through health. If it cleared what
  // we know, every session would "start" again when it came back.
  const stub = await startStubHub({
    sessions: [sessionRecord('live', { status: 'running' })],
    panes: { live: 'busy' },
  });
  /** @type {Record<string, any>[]} */
  const events = [];
  const watcher = new SessionWatcher({
    hub: new HubClient({ baseUrl: stub.baseUrl, readTimeoutMs: 500 }),
    emit: (e) => events.push(e),
  });
  await watcher.tick({ quiet: true });
  await stub.close();

  await watcher.tick();

  assert.deepEqual(events, [], 'a hub outage is not a session event');
  assert.ok(watcher.seen.has('live'), 'and it must not forget what it knew');
});

test('a forgotten session is dropped, so a reused name is not a stale ending', async (t) => {
  const { stub, watcher } = await watcherFor(t, {
    sessions: [sessionRecord('gone', { status: 'running' })],
    panes: { gone: 'busy' },
  });
  await watcher.tick({ quiet: true });

  stub.sessions.length = 0;
  await watcher.tick();

  assert.equal(watcher.seen.has('gone'), false);
});

// --- restarting a session that stopped moving -------------------------------
//
// "Auto restart sessions that are idle." The useful case is a session that
// wedged overnight, where the fix is mechanical and nobody was awake to do it.
// Every test below is about a case where it must NOT fire, because the cost of
// the two mistakes is not symmetric: a wedged session recovers an hour later
// than it might have, and a restarted one loses work that was happening.

/**
 * @param {import('node:test').TestContext} t
 * @param {object} hubOpts
 * @param {number} idleRestartMs
 */
async function restartingWatcherFor(t, hubOpts, idleRestartMs) {
  const stub = await startStubHub(hubOpts);
  t.after(() => stub.close());
  /** @type {Record<string, any>[]} */
  const events = [];
  const watcher = new SessionWatcher({
    hub: new HubClient({ baseUrl: stub.baseUrl, readTimeoutMs: 2000 }),
    emit: (e) => events.push(e),
    idleRestartMs,
  });
  return { stub, watcher, events };
}

/** Pretend the pane has been frozen for `ms`. @param {SessionWatcher} w @param {string} name @param {number} ms */
function frozenFor(w, name, ms) {
  const entry = w.idle.get(name);
  if (entry) entry.since = Date.now() - ms;
}

test('a session frozen past the threshold is stopped and resumed', async (t) => {
  const { stub, watcher, events } = await restartingWatcherFor(
    t,
    { sessions: [sessionRecord('wedged', { status: 'running', activity: HOOK_WORKING })], panes: { wedged: 'nothing has happened for hours' } },
    60 * 60_000,
  );
  await watcher.tick({ quiet: true });
  frozenFor(watcher, 'wedged', 90 * 60_000);

  await watcher.tick();

  // Stop then resume, rather than anything cleverer: resume is the path that
  // keeps the conversation, and it is the one a person would use.
  assert.deepEqual(stub.commands, ['/stop wedged', '/resume wedged summary']);
  const said = events.filter((e) => e.event === 'session.restarted');
  assert.equal(said.length, 1, 'a fleet that quietly restarts things is one nobody can debug');
  assert.match(said[0].text, /conversation was kept/);
});

test('a tick landing mid-restart does not start a second one', { timeout: 15_000 }, async (t) => {
  // THE INVARIANT THE CODE CLAIMS AND NOTHING CHECKED. #maybeRestartIdle sets
  // the idle clock and counts the attempt BEFORE it stops anything, and says
  // why: "stopping and resuming takes tens of seconds, and a tick landing in
  // the middle of it would read the same frozen pane and start a second
  // restart of the same session."
  //
  // Every other test here awaits its ticks one after another, so the gap that
  // sentence is about never existed. The health timer is fifteen seconds and a
  // restart is longer than that, so on a real box the gap is the normal case
  // rather than a race worth shrugging at — and getting it wrong is a session
  // stopped twice, the second time in the middle of its own resume.
  /** @type {() => void} */
  let release = () => {};
  const held = new Promise((r) => { release = r; });
  let stops = 0;
  const { stub, watcher, events } = await restartingWatcherFor(
    t,
    {
      sessions: [sessionRecord('wedged', { status: 'running', activity: HOOK_WORKING })],
      panes: { wedged: 'nothing has happened for hours' },
      // ONLY THE FIRST STOP IS HELD, deliberately. Holding every one would
      // deadlock a regression instead of failing it — the second tick would
      // wait on a promise this test only releases after that tick returns —
      // and a test that hangs when the invariant breaks teaches nothing and
      // costs a CI slot. Held once, a duplicate restart sails through and is
      // caught by the assertions below.
      onCommand: async (/** @type {string} */ line) => {
        if (line.startsWith('/stop') && ++stops === 1) await held;
        return { ok: true, text: `ran ${line}` };
      },
    },
    60 * 60_000,
  );
  await watcher.tick({ quiet: true });
  frozenFor(watcher, 'wedged', 90 * 60_000);

  // One tick, suspended inside its own /stop.
  const restarting = watcher.tick();
  const deadline = Date.now() + 2000;
  while (!stub.commands.includes('/stop wedged') && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.ok(stub.commands.includes('/stop wedged'), 'the restart never reached its stop');

  // And the next one, arriving while that is still in flight. The pane it
  // reads is the same frozen pane: nothing has moved, because the session is
  // mid-stop.
  await watcher.tick();

  release();
  await restarting;

  assert.deepEqual(
    stub.commands,
    ['/stop wedged', '/resume wedged summary'],
    'the second tick stopped a session that was already being restarted',
  );
  assert.equal(
    events.filter((e) => e.event === 'session.restarted').length,
    1,
    'one restart, one notification',
  );
  // AND THE BUDGET MOVED ONCE. Counting twice would spend the cap on a session
  // that had been restarted a single time, and the cap is what stops a genuinely
  // broken session looping for ever.
  assert.equal(watcher.restarts.get('wedged')?.count, 1);
});

test('a session waiting at a prompt is never restarted, however long it waits', async (t) => {
  // THE ONE THAT WOULD HURT. A pane waiting for an answer is perfectly still
  // and is the most active thing in the fleet — somebody has to answer it.
  // Restarting throws the question away, and the person about to answer never
  // learns why.
  const { stub, watcher } = await restartingWatcherFor(
    t,
    { sessions: [sessionRecord('asking', { status: 'running' })], panes: { asking: RESUME_DIALOG } },
    60 * 60_000,
  );
  await watcher.tick({ quiet: true });
  frozenFor(watcher, 'asking', 24 * 60 * 60_000);

  await watcher.tick();

  assert.deepEqual(stub.commands, [], 'the question was still there to answer');
});

test('a session that is still moving is left alone', async (t) => {
  const { stub, watcher } = await restartingWatcherFor(
    t,
    { sessions: [sessionRecord('busy', { status: 'running' })], panes: { busy: 'tick 1' } },
    60 * 60_000,
  );
  await watcher.tick({ quiet: true });
  stub.panes.busy = 'tick 2';

  await watcher.tick();

  assert.deepEqual(stub.commands, []);
});

test('zero minutes means off, which is a supported answer', async (t) => {
  const { stub, watcher } = await restartingWatcherFor(
    t,
    { sessions: [sessionRecord('wedged', { status: 'running', activity: HOOK_WORKING })], panes: { wedged: 'frozen' } },
    0,
  );
  await watcher.tick({ quiet: true });
  frozenFor(watcher, 'wedged', 999 * 60_000);

  await watcher.tick();

  assert.deepEqual(stub.commands, []);
});

test('a still pane nothing can read is reported as waiting, never restarted onto', async (t) => {
  // THE DIALOG THE PATTERNS MISS. The last time the trust dialog's wording
  // moved, the watcher stopped seeing it, called the session idle after an
  // hour and restarted it onto the same question (prompt.js). With the
  // decision model off there is nothing else to read a pane with, so a pane
  // this box cannot read, still for the idle window and not said to be
  // working by any hook, is cannot-tell: said as waiting, with a sentence
  // that says the box cannot tell what for, and left alone.
  const { stub, watcher, events } = await restartingWatcherFor(
    t,
    { sessions: [sessionRecord('unread', { status: 'running' })], panes: { unread: 'a dialog drawn in words none of the matchers know' } },
    60 * 60_000,
  );
  await watcher.tick({ quiet: true });
  frozenFor(watcher, 'unread', 90 * 60_000);

  await watcher.tick();
  await watcher.tick();

  assert.deepEqual(stub.commands, [], 'a question nobody could read was not thrown away');
  const said = events.filter((e) => e.event === 'session.awaiting-input');
  assert.equal(said.length, 1, 'the transition, once; not every tick until somebody opens it');
  assert.match(said[0].text, /^may need your attention: nothing on its screen has changed for 90 minutes and this box cannot tell whether it is asking something or stuck\. Open it to see$/);
  assert.equal(said[0].prompt, undefined, 'no question, no options: nothing to answer from a phone');
  // And health reports it as waiting from then on, which is what the phone's
  // "needs you" state reads.
  assert.equal(watcher.seen.get('unread')?.awaiting, true);
  assert.ok(watcher.awaitingSince('unread'), 'since when, for the row');
});

test('a hook that says ready is a finished session, not an unread one', async (t) => {
  // The pane need not match the prompt regex for a session at its prompt to be
  // at rest: the CLI said so. Neither restarted nor reported.
  const { stub, watcher, events } = await restartingWatcherFor(
    t,
    { sessions: [sessionRecord('rested', { status: 'running', activity: { phase: 'ready', event: 'Stop', at: Date.now() } })], panes: { rested: 'some output, no prompt chrome' } },
    60 * 60_000,
  );
  await watcher.tick({ quiet: true });
  frozenFor(watcher, 'rested', 24 * 60 * 60_000);
  await watcher.tick();
  assert.deepEqual(stub.commands, []);
  assert.deepEqual(events.filter((e) => e.event === 'session.awaiting-input'), []);
});

test('with idle restart off, stillness is not judged either way', async (t) => {
  const { stub, watcher, events } = await restartingWatcherFor(
    t,
    { sessions: [sessionRecord('quiet', { status: 'running' })], panes: { quiet: 'frozen' } },
    0,
  );
  await watcher.tick({ quiet: true });
  frozenFor(watcher, 'quiet', 999 * 60_000);
  await watcher.tick();
  assert.deepEqual(stub.commands, []);
  assert.deepEqual(events.filter((e) => e.event === 'session.awaiting-input'), []);
});

test('a session that goes straight back to idle is given up on, out loud', async (t) => {
  // A session idle because it is BROKEN comes back broken. A restarter with no
  // memory sits in that loop indefinitely — burning a slot, and doing it
  // silently, which is worse.
  const { stub, watcher, events } = await restartingWatcherFor(
    t,
    { sessions: [sessionRecord('broken', { status: 'running', activity: HOOK_WORKING })], panes: { broken: 'same as it ever was' } },
    60 * 60_000,
  );
  await watcher.tick({ quiet: true });

  for (let i = 0; i < 5; i++) {
    frozenFor(watcher, 'broken', 90 * 60_000);
    await watcher.tick();
  }

  const restarts = stub.commands.filter((c) => c.startsWith('/stop'));
  assert.equal(restarts.length, 2, 'twice, then it stops — a third try only delays somebody finding out');
  const gaveUp = events.filter((e) => e.event === 'session.stuck');
  assert.equal(gaveUp.length, 1);
  // Says what happens next, which is nothing. A message that only reports a
  // failure leaves somebody waiting for a retry that is not coming.
  assert.match(gaveUp[0].text, /Not trying again/);
});

test('a restart that works resets the budget, so next week it may restart again', async (t) => {
  // The count is cleared when the pane MOVES, not on a timer, so the limit
  // counts restarts that did not help rather than restarts. A long-lived
  // session that wedges once a week is not the same problem as one that
  // wedges every time it comes up.
  const { stub, watcher } = await restartingWatcherFor(
    t,
    { sessions: [sessionRecord('flaky', { status: 'running', activity: HOOK_WORKING })], panes: { flaky: 'frozen' } },
    60 * 60_000,
  );
  await watcher.tick({ quiet: true });

  frozenFor(watcher, 'flaky', 90 * 60_000);
  await watcher.tick();

  // Moving again, a full idle window later — which is what recovery means
  // here. A pane that moved one tick after the restart proves nothing: the
  // restart is what moved it.
  stub.panes.flaky = 'moving again after the restart';
  const restarted = watcher.restarts.get('flaky');
  if (restarted) restarted.at = Date.now() - 90 * 60_000;
  await watcher.tick();

  frozenFor(watcher, 'flaky', 90 * 60_000);
  await watcher.tick();
  frozenFor(watcher, 'flaky', 90 * 60_000);
  await watcher.tick();

  assert.equal(stub.commands.filter((c) => c.startsWith('/stop')).length, 3);
  assert.equal(watcher.restarts.get('flaky')?.count, 2, 'the budget started again, it did not carry over');
});

// --- the state that broke it in production ----------------------------------
//
// Reported from a phone within a day of auto-restart shipping, as three
// notifications arriving together:
//
//   cc-brave-narwhal on deb132 — finished
//   Restarted after 60 minutes with nothing happening. The conversation was kept.
//   Restarted 2 times and it went straight back to idle. Not trying again.
//
// Every one of them was wrong in its own way, and the first is the one that
// mattered: the session had FINISHED. A session that completed its work sits
// at the input prompt forever, and a pane at an input prompt does not change —
// so by the only measurement the watcher had, "done" and "wedged" were the
// same thing. They are opposites.

/** A pane showing Claude Code ready and waiting — the ordinary finished state. */
const AT_REST = ['❯ ', '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents'].join('\n');

test('a session that has finished is never restarted, however long it sits', async (t) => {
  // THE PRODUCTION BUG. Done is the most common state in the fleet and needs
  // nothing; wedged is rare and is the whole reason the feature exists.
  // Restarting a finished session puts it back at the same prompt — which is
  // exactly what "went straight back to idle" was reporting, the mechanism
  // working perfectly on a question nobody asked.
  const { stub, watcher, events } = await restartingWatcherFor(
    t,
    { sessions: [sessionRecord('done', { status: 'running' })], panes: { done: AT_REST } },
    60 * 60_000,
  );
  await watcher.tick({ quiet: true });
  frozenFor(watcher, 'done', 24 * 60 * 60_000);

  await watcher.tick();
  await watcher.tick();

  assert.deepEqual(stub.commands, [], 'a finished session was restarted');
  assert.deepEqual(events.filter((e) => e.event === 'session.restarted'), []);
});

test('a pane frozen mid-work, with no prompt on it, still restarts', async (t) => {
  // The narrowing must not turn the feature off. What is left after excluding
  // "waiting for an answer" and "waiting for you" is a pane stopped in the
  // middle of something, which is the case worth acting on.
  const { stub, watcher } = await restartingWatcherFor(
    t,
    { sessions: [sessionRecord('wedged', { status: 'running', activity: HOOK_WORKING })], panes: { wedged: 'Running tests…' } },
    60 * 60_000,
  );
  await watcher.tick({ quiet: true });
  frozenFor(watcher, 'wedged', 90 * 60_000);

  await watcher.tick();

  assert.deepEqual(stub.commands, ['/stop wedged', '/resume wedged summary']);
});

test('our own stop is not announced as the session finishing', async (t) => {
  // "cc-brave-narwhal on deb132 — finished". It had not finished; we ended it
  // one second earlier, on purpose. Telling somebody their session finished
  // when we stopped it ourselves is the kind of small lie that costs the whole
  // surface its credibility.
  const { stub, watcher, events } = await restartingWatcherFor(
    t,
    { sessions: [sessionRecord('wedged', { status: 'running', activity: HOOK_WORKING })], panes: { wedged: 'Running tests…' } },
    60 * 60_000,
  );
  await watcher.tick({ quiet: true });
  frozenFor(watcher, 'wedged', 90 * 60_000);
  await watcher.tick();

  // The resume did not take, so the next tick sees it stopped — which is the
  // path that produced the phantom "finished".
  stub.sessions[0].status = 'stopped';
  await watcher.tick();

  assert.deepEqual(events.filter((e) => e.event === 'session.ended'), []);
});

test('an error still gets through, because that is not our doing', async (t) => {
  // The suppression is about OUR action, not about silence. A session that
  // errored while we were restarting it is a fact about the session.
  const { stub, watcher, events } = await restartingWatcherFor(
    t,
    { sessions: [sessionRecord('wedged', { status: 'running', activity: HOOK_WORKING })], panes: { wedged: 'Running tests…' } },
    60 * 60_000,
  );
  await watcher.tick({ quiet: true });
  frozenFor(watcher, 'wedged', 90 * 60_000);
  await watcher.tick();

  stub.sessions[0].status = 'error';
  await watcher.tick();

  assert.equal(events.filter((e) => e.event === 'session.error').length, 1);
});

test('hitting the cap is one notification, not two', async (t) => {
  // These were separate events, so the last restart sent both "Restarted after
  // 60 minutes with nothing happening" and "Restarted 2 times and it went
  // straight back to idle" — together, the second contradicting the tone of
  // the first, for one decision. An interruption costs far more than the time
  // it takes to read; spending two on one event spends one against the person.
  const { watcher, events } = await restartingWatcherFor(
    t,
    { sessions: [sessionRecord('broken', { status: 'running', activity: HOOK_WORKING })], panes: { broken: 'Running tests…' } },
    60 * 60_000,
  );
  await watcher.tick({ quiet: true });

  for (let i = 0; i < 4; i++) {
    frozenFor(watcher, 'broken', 90 * 60_000);
    await watcher.tick();
  }

  const said = events.filter((e) => e.event === 'session.restarted' || e.event === 'session.stuck');
  assert.equal(said.length, 2, 'two restarts, two messages — one each, never two for one');
  assert.equal(said[0].event, 'session.restarted');
  assert.equal(said[1].event, 'session.stuck');
  assert.match(said[1].text, /Not trying again/);
});

// --- back at its prompt --------------------------------------------------------
//
// THE "DONE" BOTH BETA TESTERS RANKED DAILY. A session handed a job finishes it
// and looked exactly like one that had never started: `fleet_await` waits for
// an ending, and a finished session does not end. So the watcher announces the
// TRANSITION back to the CLI's own prompt — after the session was seen working,
// once per return, and never on the first pass.

const AT_PROMPT = '> \n  ? for shortcuts · shift+tab to cycle modes';

test('a session that comes back to its prompt after working is announced once', async (t) => {
  const { stub, watcher, events } = await watcherFor(t, {
    sessions: [sessionRecord('job', { status: 'running', profile: 'nightly' })],
    panes: { job: AT_PROMPT },
  });
  // First pass: at its prompt already, and quiet. Nothing has been done yet,
  // so "back at its prompt" would announce the completion of nothing.
  await watcher.tick({ quiet: true });
  await watcher.tick();
  assert.equal(events.filter((e) => e.event === 'session.ready').length, 0, 'sitting at the prompt is not news');

  stub.panes.job = WORKING;
  await watcher.tick();
  await watcher.tick();
  stub.panes.job = AT_PROMPT;
  await watcher.tick();
  await watcher.tick();
  await watcher.tick();

  const ready = events.filter((e) => e.event === 'session.ready');
  assert.equal(ready.length, 1, 'the transition is the event, not the state');
  assert.equal(ready[0].name, 'job');
  assert.equal(ready[0].text, 'is back at its prompt');
  // The profile's NAME rides along, so the coordinator can tell a job that
  // was handed over from a conversation somebody is driving by hand. Never
  // its content.
  assert.equal(ready[0].profile, 'nightly');
  assert.equal('prompt' in ready[0] && typeof ready[0].prompt === 'string', false);
});

test('every return to the prompt is one event, and a session without a profile carries none', async (t) => {
  const { stub, watcher, events } = await watcherFor(t, {
    sessions: [sessionRecord('chat', { status: 'running' })],
    panes: { chat: WORKING },
  });
  await watcher.tick({ quiet: true });
  stub.panes.chat = AT_PROMPT;
  await watcher.tick();
  stub.panes.chat = WORKING;
  await watcher.tick();
  stub.panes.chat = AT_PROMPT;
  await watcher.tick();

  const ready = events.filter((e) => e.event === 'session.ready');
  assert.equal(ready.length, 2, 'two returns, two events');
  assert.equal(ready[0].profile, undefined, 'no profile, no field');
  assert.equal(ready[0].tasked, undefined, 'no task, no field');
});

test('a session handed its task in words says it had one when it comes back, and nothing of what it said', async (t) => {
  const { stub, watcher, events } = await watcherFor(t, {
    sessions: [sessionRecord('build', { status: 'running', tasked: true })],
    panes: { build: WORKING },
  });
  await watcher.tick({ quiet: true });
  stub.panes.build = AT_PROMPT;
  await watcher.tick();

  const ready = events.filter((e) => e.event === 'session.ready');
  assert.equal(ready.length, 1);
  assert.equal(ready[0].tasked, true);
});

test('a session on a task brings back what it wrote in RESULT.md, read once, and cut where a result is', async (t) => {
  // docs/tasks.md, "The result packet". The file is read through the hub's
  // own /readfile, which confines the path to the session's workspace.
  const { stub, watcher, events } = await watcherFor(t, {
    sessions: [sessionRecord('on-t12', { status: 'running', tasked: true, taskId: 't12', taskBranch: 'task/t12-fix-it' }), sessionRecord('chat', { status: 'running', tasked: true })],
    panes: { 'on-t12': WORKING, chat: WORKING },
    onCommand: (line) => (line === '/readfile on-t12 RESULT.md' ? { ok: true, text: `DONE\n${'字'.repeat(3000)}` } : { ok: false, text: 'no such file' }),
  });
  await watcher.tick({ quiet: true });
  stub.panes['on-t12'] = AT_PROMPT;
  stub.panes.chat = AT_PROMPT;
  await watcher.tick();
  await watcher.tick();

  const ready = events.filter((e) => e.event === 'session.ready');
  const task = ready.find((e) => e.name === 'on-t12');
  assert.equal(task?.taskId, 't12');
  assert.ok(task?.result.text.startsWith('DONE\n字'));
  assert.ok(new TextEncoder().encode(task?.result.text).length <= 4000);
  assert.equal(task?.result.truncated, true);
  // A session on no task is asked for no file and says nothing of one.
  const chat = ready.find((e) => e.name === 'chat');
  assert.deepEqual([chat?.taskId, chat?.result], [undefined, undefined]);
  assert.deepEqual(stub.commands.filter((c) => c.startsWith('/readfile')), ['/readfile on-t12 RESULT.md'], 'read on the tick it came back, and not again');
});

test('a task session that wrote no result says which task it was and sends none, and its ending names the task too', async (t) => {
  const { stub, watcher, events } = await watcherFor(t, {
    sessions: [sessionRecord('on-t12', { status: 'running', tasked: true, taskId: 't12' })],
    panes: { 'on-t12': WORKING },
    onCommand: () => ({ ok: false, text: 'RESULT.md: not a file' }),
  });
  await watcher.tick({ quiet: true });
  stub.panes['on-t12'] = AT_PROMPT;
  await watcher.tick();
  const ready = events.find((e) => e.event === 'session.ready');
  assert.equal(ready?.taskId, 't12');
  assert.equal('result' in /** @type {any} */ (ready), false, 'no file is no result, and nothing is made up from the pane');

  stub.sessions[0].status = 'stopped';
  delete stub.panes['on-t12'];
  await watcher.tick();
  assert.equal(events.find((e) => e.event === 'session.ended')?.taskId, 't12');
});

test('a question is not a return to the prompt', async (t) => {
  // A dialog blocks the pane and a person must answer it; that is
  // awaiting-input, already announced, and announcing "back at its prompt"
  // over the top of it would be two notifications about one pane.
  const { stub, watcher, events } = await watcherFor(t, {
    sessions: [sessionRecord('ask', { status: 'running' })],
    panes: { ask: WORKING },
  });
  await watcher.tick({ quiet: true });
  stub.panes.ask = `${RESUME_DIALOG}\n  shift+tab to cycle`;
  await watcher.tick();
  await watcher.tick();
  assert.equal(events.filter((e) => e.event === 'session.ready').length, 0);
  assert.equal(events.filter((e) => e.event === 'session.awaiting-input').length, 1);
});

test('when it came back to its prompt is remembered for this run, and forgotten on a restart', async (t) => {
  const { stub, watcher } = await watcherFor(t, {
    sessions: [sessionRecord('job', { status: 'running' })],
    panes: { job: WORKING },
  });
  await watcher.tick({ quiet: true });
  assert.equal(watcher.readyAt('job'), null, 'not yet');
  stub.panes.job = AT_PROMPT;
  await watcher.tick();
  const at = watcher.readyAt('job');
  assert.equal(typeof at, 'number', 'the tick that fired recorded when');
  await watcher.tick();
  assert.equal(watcher.readyAt('job'), at, 'carried forward, not re-stamped every tick');

  // Stopped and resumed: a "back at its prompt" from the previous life must
  // not answer a wait on the next.
  stub.sessions[0].status = 'stopped';
  await watcher.tick();
  stub.sessions[0].status = 'running';
  stub.panes.job = AT_PROMPT;
  await watcher.tick();
  assert.equal(watcher.readyAt('job'), null, 'a resumed session starts with no return on record');
});

// --- what the CLI said, over what the pane looks like -------------------------
//
// A running record carries its last lifecycle hook (src/core/activity.js).
// Where one exists it answers "ready" and "awaiting"; the pane still decides
// whether the CLI is painting, and still catches the resume dialog, which
// fires before any hook can.

test('a Stop hook is "back at its prompt" even when the pane looks like it is working', async (t) => {
  // The permission-mode line is drawn in both states — watcher.js records at
  // length how a regex got this wrong both ways. The hook cannot.
  const rec = sessionRecord('job', { status: 'running', activity: { phase: 'working', event: 'PostToolUse', detail: 'Bash', at: 1 } });
  const { stub, watcher, events } = await watcherFor(t, {
    sessions: [rec],
    panes: { job: WORKING },
  });
  await watcher.tick({ quiet: true });
  await watcher.tick();
  assert.equal(events.filter((e) => e.event === 'session.ready').length, 0);

  // The pane text does not change at all; only the CLI's word does.
  stub.sessions[0].activity = { phase: 'ready', event: 'Stop', detail: null, at: 2 };
  await watcher.tick();
  await watcher.tick();

  const ready = events.filter((e) => e.event === 'session.ready');
  assert.equal(ready.length, 1);
  assert.equal(ready[0].name, 'job');
});

test('a working hook keeps a session from reading as ready off a prompt-shaped pane', async (t) => {
  const rec = sessionRecord('job', { status: 'running', activity: { phase: 'working', event: 'UserPromptSubmit', detail: null, at: 1 } });
  const { stub, watcher, events } = await watcherFor(t, {
    sessions: [rec],
    panes: { job: WORKING },
  });
  await watcher.tick({ quiet: true });
  // The pane now shows the prompt chrome, which used to mean "ready". The CLI
  // has said it is working, and it has not said otherwise.
  stub.panes.job = AT_PROMPT;
  await watcher.tick();
  await watcher.tick();
  assert.equal(events.filter((e) => e.event === 'session.ready').length, 0, 'the pane does not outrank the hook');
  assert.equal(watcher.readyAt('job'), null);
});

test('a PermissionRequest hook is awaiting input, whatever the pane shows', async (t) => {
  const { stub, watcher, events } = await watcherFor(t, {
    sessions: [sessionRecord('job', { status: 'running' })],
    panes: { job: 'a dialog this box has never seen the shape of' },
  });
  await watcher.tick({ quiet: true });
  stub.sessions[0].activity = { phase: 'awaiting', event: 'PermissionRequest', detail: 'Bash', at: 2 };
  await watcher.tick();
  await watcher.tick();

  const waiting = events.filter((e) => e.event === 'session.awaiting-input');
  assert.equal(waiting.length, 1, 'the transition, once');
  assert.equal(waiting[0].name, 'job');
});

test('the resume dialog still comes off the pane, because it fires before any hook can', async (t) => {
  const { stub, watcher, events } = await watcherFor(t, {
    sessions: [sessionRecord('job', { status: 'running', activity: null })],
    panes: { job: 'starting' },
  });
  await watcher.tick({ quiet: true });
  stub.panes.job = RESUME_DIALOG;
  await watcher.tick();
  assert.equal(events.filter((e) => e.event === 'session.awaiting-input').length, 1);
});

test('/cd asking to move the session is noticed, and is not asked as a trust question', async (t) => {
  // Drawn from the strings of Claude Code 2.1.310's /cd dialog, laid out the
  // way test/fixtures/claude-2.1.234-trust.txt shows that CLI drawing a
  // titled dialog; not a capture. Its question borrows the trust dialog's
  // sentence with "directory" for "project", and a matcher widened to take
  // both had the phone ask "Do you trust the files in this folder?" about a
  // move. Unwidened, nothing noticed it at all, and the session sat there.
  const CD_DIALOG = [
    '─'.repeat(80),
    ' Moving to a new directory:',
    '',
    ' /work/elsewhere',
    '',
    " This session hasn't worked here before. Is this a directory you created or one you trust?",
    '',
    " Claude Code'll be able to read, edit, and execute files here.",
    '',
    ' Security guide',
    '',
    ' ❯ No, stay put',
    '   Yes, move here',
    '',
    ' Enter to confirm · Esc to cancel',
  ].join('\n');
  const { stub, watcher, events } = await watcherFor(t, {
    sessions: [sessionRecord('job', { status: 'running' })],
    panes: { job: 'busy' },
  });
  await watcher.tick({ quiet: true });
  stub.panes.job = CD_DIALOG;
  await watcher.tick();
  const waiting = events.filter((e) => e.event === 'session.awaiting-input');
  assert.equal(waiting.length, 1, 'a session held by /cd needs a person');
  assert.equal(waiting[0].prompt, undefined, 'and the fleet has no question of its own to put to them');
  assert.notEqual(waiting[0].text, 'Do you trust the files in this folder?');
});

test('a session held by the worktree dialog is waiting, though its hook last said working', async (t) => {
  // Captured from Claude Code 2.1.346 by scripts/claude-dialog-check.mjs:
  // the model's EnterWorktree into a worktree of a repository nobody trusted.
  // The dialog opens mid tool call, so the last hook is PreToolUse, and its
  // question is /cd's, which nothing keys on. Read off the hook, this session
  // was working while it waited for a person to trust a repository.
  const WORKTREE_DIALOG = readFileSync(new URL('./fixtures/claude-2.1.346-worktree.txt', import.meta.url), 'utf8');
  const { stub, watcher, events } = await watcherFor(t, {
    sessions: [sessionRecord('job', { status: 'running', activity: { phase: 'working', event: 'PreToolUse', detail: 'EnterWorktree', at: 1 } })],
    panes: { job: WORKING },
  });
  await watcher.tick({ quiet: true });
  stub.panes.job = WORKTREE_DIALOG;
  await watcher.tick();
  const waiting = events.filter((e) => e.event === 'session.awaiting-input');
  assert.equal(waiting.length, 1, 'a session held by the worktree dialog needs a person');
  assert.equal(waiting[0].prompt, undefined, 'and the fleet has no question of its own to put to them');
});

// --- since when it has needed a person ----------------------------------------

test('since when it has waited: the hook\'s moment when it said one, the first tick that saw it otherwise', async (t) => {
  // "Waiting for you" without "for how long" was all a phone could say, and
  // fleet_await read a key nothing sent. The moment is kept while it waits
  // and dropped when it stops, so an answered question does not lend its
  // start to the next one.
  const { stub, watcher } = await watcherFor(t, {
    sessions: [sessionRecord('job', { status: 'running' })],
    panes: { job: WORKING },
  });
  await watcher.tick({ quiet: true });
  assert.equal(watcher.awaitingSince('job'), null, 'working is not waiting');

  // Off the pane alone: the first tick that saw it, carried, not re-stamped.
  const before = Date.now();
  stub.panes.job = RESUME_DIALOG;
  await watcher.tick();
  const seen = watcher.awaitingSince('job');
  assert.ok(seen !== null && seen >= before, 'stamped by the tick that saw it');
  await watcher.tick();
  assert.equal(watcher.awaitingSince('job'), seen, 'carried while it goes on waiting');

  // Answered: gone.
  stub.panes.job = WORKING;
  await watcher.tick();
  assert.equal(watcher.awaitingSince('job'), null);

  // The hook said when, and it was before this tick could have seen it.
  stub.sessions[0].activity = { phase: 'awaiting', event: 'PermissionRequest', detail: 'Bash', at: 5000 };
  stub.sessions[0].phases = { since: 1000, current: 'awaiting', currentSince: 5000, workingMs: 4000, awaitingMs: 0, readyMs: 0 };
  await watcher.tick();
  assert.equal(watcher.awaitingSince('job'), 5000);
});

// THE DECISION MODEL, the last-resort reader (docs/decide.md). A dialog no
// matcher knows, on a still pane, may be asked about once; only a confident
// yes acts, and all it can do is mark the pane waiting with no question.

const UNKNOWN_DIALOG = [
  '────────────────────────────────────────────────────────────────────────────────',
  ' Opening a workspace:',
  '',
  ' /work/app',
  '',
  ' Before we start: did you make this project yourself, or does it come from somewhere you rely on?',
  '',
  ' ❯ 1. Yes, continue in this folder',
  '   2. No, quit',
].join('\n');

/**
 * A watcher with a decision model that answers `p` and records what it was sent.
 *
 * @param {import('node:test').TestContext} t @param {object} hubOpts @param {number} p
 */
async function decidingWatcherFor(t, hubOpts, p) {
  const stub = await startStubHub(hubOpts);
  t.after(() => stub.close());
  /** @type {Record<string, any>[]} */
  const events = [];
  /** @type {Array<{ name: string, hash: string, state: string }>} */
  const asks = [];
  const watcher = new SessionWatcher({
    hub: new HubClient({ baseUrl: stub.baseUrl, readTimeoutMs: 2000 }),
    emit: (e) => events.push(e),
    idleRestartMs: 60 * 60_000,
    decide: async (ask) => (asks.push(ask), { ok: true, asked: p >= 0.5, p, dialog: 'trust', confidence: 0.4 }),
  });
  /** Let the un-awaited ask settle. */
  const settle = () => new Promise((r) => setImmediate(r));
  return { stub, watcher, events, asks, settle };
}

test('a still dialog nothing can read, read as waiting by the model: one event, no question, no restart', async (t) => {
  const { stub, watcher, events, asks, settle } = await decidingWatcherFor(
    t,
    { sessions: [sessionRecord('stuck', { status: 'running' })], panes: { stuck: UNKNOWN_DIALOG } },
    0.97,
  );
  await watcher.tick({ quiet: true });
  await watcher.tick();
  assert.equal(asks.length, 0, 'asked about a pane that had not been still for long');

  // Still for longer than DECIDE_AFTER_MS, well inside the restart window.
  frozenFor(watcher, 'stuck', 2 * 60_000);
  await watcher.tick();
  await settle();
  assert.equal(asks.length, 1);
  assert.ok(!asks[0].state.includes('/work/app'), 'the pane left the host unmasked');
  assert.ok(asks[0].state.includes('1. Yes, continue in this folder'));

  await watcher.tick();
  // And then frozen past the restart window, which is the incident this
  // exists for: a dialog nobody could read, restarted back onto itself.
  frozenFor(watcher, 'stuck', 2 * 60 * 60_000);
  await watcher.tick();
  const waiting = events.filter((e) => e.event === 'session.awaiting-input');
  assert.equal(waiting.length, 1, 'fired on the state, not on the transition');
  assert.equal(waiting[0].text, 'is waiting for you; the fleet could not read what it is asking, open it to see');
  assert.equal(waiting[0].prompt, undefined, 'a model-read wait carried a prompt, which a phone could answer');
  assert.ok(watcher.awaitingSince('stuck'));
  assert.deepEqual(stub.commands, [], 'a session read as waiting was restarted onto its own dialog');
  assert.equal(asks.length, 1, 'the same pane was asked about twice');

  // The pane moves on: the claim goes with its evidence.
  stub.panes.stuck = 'Working on it now';
  await watcher.tick();
  assert.equal(watcher.awaitingSince('stuck'), null);
});

test('a model that is not confident enough changes nothing, and the pane is not asked about again', async (t) => {
  const { stub, watcher, events, asks, settle } = await decidingWatcherFor(
    t,
    { sessions: [sessionRecord('stuck', { status: 'running' })], panes: { stuck: UNKNOWN_DIALOG } },
    0.85,
  );
  await watcher.tick({ quiet: true });
  frozenFor(watcher, 'stuck', 30 * 60_000);
  await watcher.tick();
  await settle();
  await watcher.tick();
  assert.equal(asks.length, 1);
  assert.equal(events.filter((e) => e.event === 'session.awaiting-input').length, 0);
  assert.equal(watcher.awaitingSince('stuck'), null, 'below the threshold read as waiting');
  void stub;
});

test('a Stop hook that fired before the watcher noticed the pane is not second-guessed', async (t) => {
  // The hook is stamped when Claude finishes. The watcher stamps the pane
  // when it next reads it, one tick later. A finished session must not be
  // sent to the model after 90s of that stillness.
  const rec = sessionRecord('job', { status: 'running', activity: { phase: 'ready', event: 'Stop', detail: null, at: 1 } });
  const { stub, watcher, asks, settle } = await decidingWatcherFor(t, { sessions: [rec], panes: { job: UNKNOWN_DIALOG } }, 0.99);
  await watcher.tick({ quiet: true });
  const noticed = Date.now() - 95_000;
  stub.sessions[0].activity.at = noticed - 5_000;
  watcher.idle.get('job').since = noticed;
  await watcher.tick();
  await settle();
  assert.equal(asks.length, 0, 'a finished session was sent to the model after its Stop hook');
});

test('a dialog that appears well after the last ready hook is still asked about', async (t) => {
  const rec = sessionRecord('job', { status: 'running', activity: { phase: 'ready', event: 'Stop', detail: null, at: 1 } });
  const { stub, watcher, asks, settle } = await decidingWatcherFor(t, { sessions: [rec], panes: { job: UNKNOWN_DIALOG } }, 0.99);
  await watcher.tick({ quiet: true });
  const noticed = Date.now() - 95_000;
  stub.sessions[0].activity.at = noticed - 60_000;
  watcher.idle.get('job').since = noticed;
  await watcher.tick();
  await settle();
  assert.equal(asks.length, 1, 'a dialog painted long after the last hook was left unasked');
});

test('two sessions showing the same pane are each asked once', async (t) => {
  const { watcher, asks, settle } = await decidingWatcherFor(t, {
    sessions: [sessionRecord('one', { status: 'running' }), sessionRecord('two', { status: 'running' })],
    panes: { one: UNKNOWN_DIALOG, two: UNKNOWN_DIALOG },
  }, 0.97);
  await watcher.tick({ quiet: true });
  frozenFor(watcher, 'one', 2 * 60_000);
  frozenFor(watcher, 'two', 2 * 60_000);
  await watcher.tick();
  await settle();
  assert.deepEqual(asks.map((a) => a.name).sort(), ['one', 'two']);
});
