// What a self-hoster is told to do to get push through push-apn-relay, read
// from the pages they read. CONTRACT-T §16.13, P4.
//
//   node --test test/push-relay-docs.test.js
//
// THE DOCS ARE THE INTERFACE HERE. A coordinator that is not ours reaches the
// relay only by following docs/push.md: its own log line says so
// ("then set FLEETWRIGHT_PUSH_RELAY_INVITE (docs/push.md)"), and so does the
// relay's 410 to a retired v1 sender. Two ways that page can fail a person,
// and both happened:
//
//   - a step that no longer works. Until P4 the docs told a new coordinator
//     to run `curl … /v1/senders` or `push-apn-relay.mjs sender register`,
//     which push-apn-relay has answered 403 registration_closed since
//     10 December 2026. A person following it gets a refusal and no way on.
//   - the step that does work, missing: the invite variable and the public
//     page the relay's owner needs the key from.
//
// Held at the level a person reads: a COMMAND (a code span or block a person
// would copy) that registers on v1 is refused anywhere in docs/, while prose
// saying that v1 registration is closed stays allowed. And the two pages that
// walk a self-hoster through push name the variable to set and the URL to
// read the key from.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const DOCS = new URL('../docs/', import.meta.url);
const read = (/** @type {string} */ name) => readFileSync(new URL(name, DOCS), 'utf8');

/**
 * Every piece of code on a page: fenced blocks, then inline spans in what is
 * left. What a person would paste into a shell is in one or the other.
 *
 * @param {string} text @returns {string[]}
 */
function codeOf(text) {
  /** @type {string[]} */
  const code = [];
  const prose = text.replace(/^(```|~~~)[^\n]*\n([\s\S]*?)^\1[ \t]*$/gm, (_m, _f, body) => {
    code.push(body);
    return '';
  });
  for (const m of prose.matchAll(/(`+)([\s\S]+?)\1/g)) code.push(m[2]);
  return code.map((c) => c.replace(/\\\n/g, ' ').replace(/\s+/g, ' '));
}

/** A command that would register a v1 sender, which the relay refuses. */
const V1_REGISTER = [/\bcurl\b.*\/v1\/senders\b/, /\bsender register\b/];

test('no page in docs/ gives a self-hoster a command that registers a v1 sender, which the relay refuses', () => {
  const offenders = [];
  for (const name of readdirSync(DOCS).filter((f) => f.endsWith('.md'))) {
    for (const code of codeOf(read(name))) {
      if (V1_REGISTER.some((re) => re.test(code))) offenders.push(`${name}: ${code.slice(0, 120)}`);
    }
  }
  assert.deepEqual(offenders, [], 'registration is by invite now (docs/push.md, "Your own coordinator: an invite for its key")');
});

test('the pages that walk a self-hoster through push say where the key is read and which variable takes the invite', () => {
  for (const name of ['push.md', 'coordinator-deploy.md']) {
    const code = codeOf(read(name)).join('\n');
    assert.ok(/https:\/\/<[^>]*host>\/\.well-known\/push-apn-relay\b/.test(code), `${name} names the page the relay's owner reads the key from`);
    assert.ok(/\bFLEETWRIGHT_PUSH_RELAY_INVITE\b/.test(code), `${name} names the variable the invite is set in`);
  }
});
