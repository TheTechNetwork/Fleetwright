// Enrolment used to end with "Start the sidecar: sudo systemctl restart
// fleetwright-sidecar", printed whatever the box was doing. On the common path
// — a sidecar already running, which is what the installer leaves behind — that
// instruction is wrong: the running process reconnects on its own.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { enrolNextStep } from '../src/fleet/host/enrol-next.js';

const base = { unitInstalled: true, state: 'inactive', tty: true, quiet: false, maxBackoffMs: 30_000 };

test('a running sidecar needs nothing, and says how long', () => {
  const r = enrolNextStep({ ...base, state: 'active' });
  assert.equal(r.kind, 'connects-itself');
  assert.match(r.text, /within 30s/);
  assert.doesNotMatch(r.text, /restart/);
});

test('a sidecar mid-start also needs nothing', () => {
  for (const state of ['activating', 'reloading']) {
    assert.equal(enrolNextStep({ ...base, state }).kind, 'connects-itself');
  }
});

test('a stopped sidecar is offered, not commanded', () => {
  const r = enrolNextStep({ ...base, state: 'inactive' });
  assert.equal(r.kind, 'offer-start');
});

test('a failed sidecar is offered too', () => {
  assert.equal(enrolNextStep({ ...base, state: 'failed' }).kind, 'offer-start');
});

test('the verb is start, never restart', () => {
  for (const state of ['inactive', 'failed', 'active']) {
    for (const quiet of [true, false]) {
      assert.doesNotMatch(enrolNextStep({ ...base, state, quiet }).text, /restart/);
    }
  }
});

test('no unit file means name no command — is-active says "inactive" for units it never heard of', () => {
  const r = enrolNextStep({ ...base, unitInstalled: false, state: 'inactive' });
  assert.equal(r.kind, 'no-service');
  assert.doesNotMatch(r.text, /systemctl/);
});

test('without a tty it states the command instead of asking into the void', () => {
  assert.equal(enrolNextStep({ ...base, tty: false }).kind, 'tell-start');
});

test('quiet never prompts — the installer enrols before it starts anything', () => {
  // Without this the installer would ask a question it is about to answer
  // itself, two lines later, by starting the service.
  assert.equal(enrolNextStep({ ...base, quiet: true }).kind, 'tell-start');
});

test('on a Mac the command that starts it is launchd’s, never systemctl, and still never a restart', () => {
  // A Mac has no systemctl, so the one instruction this printed there was a
  // command not found. A LaunchDaemon that is not running is one launchd does
  // not hold, so the start is a bootstrap of its plist.
  const r = enrolNextStep({ ...base, tty: false, platform: 'darwin' });
  assert.equal(r.kind, 'tell-start');
  assert.match(r.text, /sudo \/bin\/launchctl bootstrap system \/Library\/LaunchDaemons\/network\.thetech\.fleetwright-sidecar\.plist/);
  assert.doesNotMatch(r.text, /systemctl|restart|kickstart -k/);
  assert.match(enrolNextStep({ ...base, tty: false, platform: 'linux' }).text, /sudo systemctl start fleetwright-sidecar/);
});

test('the installer that starts the sidecar next is told to do nothing by hand', () => {
  // A Mac installed from the phone's line printed "The sidecar is not
  // running.  sudo /bin/launchctl bootstrap …" and, a moment later,
  // "ok   fleetwright-sidecar running": the installer enrols before it starts
  // the sidecar, so the sidecar is always stopped here on that path, and the
  // installer's next line is the one that says whether it came up.
  for (const platform of ['darwin', 'linux']) {
    for (const state of ['inactive', 'failed', 'active']) {
      for (const joined of [false, true]) {
        const r = enrolNextStep({ ...base, quiet: true, tty: false, platform, state, joined, startsNext: true });
        assert.deepEqual(r, { kind: 'caller-starts', text: '' }, `${platform} ${state} joined=${joined}`);
      }
    }
  }
  // Any other quiet run, which starts nothing, still names the command.
  assert.equal(enrolNextStep({ ...base, quiet: true, tty: false, platform: 'darwin' }).kind, 'tell-start');
});
