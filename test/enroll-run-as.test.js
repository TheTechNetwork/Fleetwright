// Which account names a pin may carry, and the words for the ones it may not.
//
// Add a machine can name the local account a box runs as. The name is kept
// with the pin and handed back inside the install line, which a person pastes
// into a root shell, unquoted. So this is the table of what may reach that
// shell: every character the pattern lets through has to mean nothing to
// /bin/sh, and every name it lets through has to be one a box can safely run
// sessions as. runAsRefusal is the one place both are decided; the two
// coordinators call it (test/install-command.test.js holds that they do, and
// in what order), the phones copy its pattern, and the installer checks again
// on the box.
//
// The sentences are written out here rather than imported, because the words
// are the contract: the phones and the docs repeat them, and a change to one
// is a change a person reads.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { Enrollment, RUN_AS_PATTERN, runAsRefusal } from '../src/fleet/coordinator/enrollment.js';

const SPEC = JSON.parse(readFileSync(new URL('../openapi.json', import.meta.url), 'utf8'));

const NOT_TEXT = 'An account name is text, such as fleetbox.';
const BAD = 'That is not an account name: use letters, digits, dot, dash and underscore, starting with a letter or underscore, up to 32.';
const ROOT = 'Not root: every session would run with full control of the machine. Name an ordinary account, or leave it blank.';
const SIDECAR = "fleetwright-sidecar is the account the machine's link to your fleet runs as, kept apart from sessions. Name another account, or leave it blank.";

test('an ordinary account name is kept exactly as sent', () => {
  for (const name of ['fleetbox', '_svc', 'a.b-c_d', 'a'.repeat(32)]) {
    assert.deepEqual(runAsRefusal(name), { runAs: name });
  }
});

test('absent, null and empty are no account, which is every pin before this', () => {
  for (const none of [undefined, null, '']) {
    assert.deepEqual(runAsRefusal(none), { runAs: null }, JSON.stringify(none));
  }
});

test('anything that could mean something to a shell, or is not a name, is refused in words', () => {
  /** @type {[unknown, string][]} */
  const table = [
    ['a'.repeat(33), BAD],
    // Not trimmed: the phones trim, and a coordinator that did would be
    // keeping a name it was not sent.
    [' fleetbox', BAD],
    ['fleet box', BAD],
    ['fleetbox\n', BAD],
    // An option, a hidden name, a uid.
    ['-x', BAD],
    ['.x', BAD],
    ['1abc', BAD],
    ['501', BAD],
    // Every one of these is a shell metacharacter in an unquoted root line.
    ["a'b", BAD],
    ['a"b', BAD],
    ['$USER', BAD],
    ['a`b', BAD],
    ['a;b', BAD],
    ['a\nb', BAD],
    ['a|b', BAD],
    ['#0', BAD],
    ['%admin', BAD],
    ['+net', BAD],
    ['a,b', BAD],
    ['a=b', BAD],
    ['é', BAD],
    // Not coerced: String(42) is an account nobody typed.
    [42, NOT_TEXT],
    [{}, NOT_TEXT],
    // Allowed by the pattern, and never a box's account. Without case,
    // because a Mac matches account names that way.
    ['root', ROOT],
    ['ROOT', ROOT],
    ['toor', ROOT],
    ['fleetwright-sidecar', SIDECAR],
  ];
  for (const [value, text] of table) {
    assert.deepEqual(runAsRefusal(value), { status: 400, code: 'bad_params', text }, JSON.stringify(value));
  }
});

test('a pin cannot be minted with an account the routes would refuse, whoever calls mint', () => {
  // The routes refuse first, with a sentence. This is the backstop for the
  // next caller of mint() that forgets to: it throws instead of keeping a
  // name that would be pasted into a root shell, and keeps nothing.
  const pins = new Enrollment();
  assert.throws(() => pins.mint({ purpose: 'host', runAs: 'a;b' }), /not an account name/);
  assert.throws(() => pins.mint({ purpose: 'host', runAs: 'root' }), /Not root/);
  assert.throws(() => pins.mint({ purpose: 'device', runAs: 'fleetbox' }), /device's takes none/);
  assert.equal(pins.outstanding().length, 0);
  assert.equal(pins.mint({ purpose: 'host', runAs: 'fleetbox' })?.runAs, 'fleetbox');
});

test('the API document states the pattern the coordinator enforces', () => {
  // The phones and anyone writing a client read the pattern here. A copy
  // that drifted from the code would have them offering names the fleet
  // refuses, or the fleet keeping names they were told it would not.
  const field = SPEC.paths['/api/enroll'].post.requestBody.content['application/json'].schema.properties.runAs;
  assert.equal(field.pattern, RUN_AS_PATTERN.source);
  assert.equal(field.maxLength, 32);
});
