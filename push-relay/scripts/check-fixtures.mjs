#!/usr/bin/env node
// Every request fixture in the directories named validates against
// contract/v1.json and is accepted by the relay's own validator
// (src/validate.js), and every reply in them validates too.
//
//   node scripts/check-fixtures.mjs contract/fixtures/v1
//   node scripts/check-fixtures.mjs ../test/fixtures/push-apn-relay/v1
//
// THE SECOND IS THE POINT. Fleetwright records the requests its client really
// sends there, and `npm run check` runs this on them, so
// a change here that would refuse a request Fleetwright sends fails here,
// before it is deployed. A directory that is missing or empty fails as well:
// a green check that read nothing would say Fleetwright's requests are
// accepted when nobody looked.
//
// A fixture is one JSON file (CONTRACT.md, "Fixtures"):
//
//   { "name": "...",
//     "transport": "https" | "binding",
//     "request": { "method": "POST", "path": "/v1/push", "body": { ... } },   (binding: { "body": { ... } })
//     "response": { "status": 200, "body": { ... } } }                         (optional)

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { checkPush, checkRegister } from '../src/validate.js';
import { contractValidators } from './contract.mjs';

const dirs = process.argv.slice(2);
if (!dirs.length) {
  console.error('Name the fixture directories to check.');
  process.exit(2);
}

const validators = contractValidators();
let checked = 0;
/** @type {string[]} */
const failures = [];

for (const dir of dirs) {
  let files;
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.json') && statSync(join(dir, f)).isFile()).sort();
  } catch {
    failures.push(`${dir}: not a directory this can read`);
    continue;
  }
  if (!files.length) failures.push(`${dir}: no fixtures in it`);
  for (const file of files) {
    const where = join(dir, file);
    for (const problem of checkFixture(JSON.parse(readFileSync(where, 'utf8')))) failures.push(`${where}: ${problem}`);
    checked++;
  }
}

if (failures.length) {
  console.error(failures.join('\n'));
  process.exit(1);
}
console.log(`${checked} fixture${checked === 1 ? '' : 's'} valid against contract/v1.json and src/validate.js.`);

/**
 * What is wrong with one fixture, or nothing.
 *
 * @param {any} fixture @returns {string[]}
 */
function checkFixture(fixture) {
  /** @type {string[]} */
  const problems = [];
  const transport = fixture?.transport ?? 'https';
  const body = fixture?.request?.body;
  if (transport === 'binding') {
    if (!validators.binding.request(body)) problems.push(`request: ${validators.errors(validators.binding.request)}`);
    const own = checkPush(body);
    if (!own.ok) problems.push(`the relay refuses it: ${own.text}`);
    if (fixture.response && !validators.binding.reply(fixture.response.body)) problems.push(`response: ${validators.errors(validators.binding.reply)}`);
    return problems;
  }
  if (transport !== 'https') return [`transport is https or binding, not ${transport}`];
  const { method, path } = fixture.request ?? {};
  const status = fixture.response?.status;
  // A fixture that records a malformed request is held to both refusing it:
  // the contract's schema and the relay's own validator. Any other request
  // is held to both accepting it, since the drift this exists to catch is a
  // request the contract allows and the relay refuses, or the reverse.
  const malformed = status === 400 && fixture.response?.body?.error?.code === 'invalid_request';
  try {
    if (body !== undefined) {
      const v = validators.request(path, method);
      const valid = v(body);
      if (malformed && valid) problems.push('request: recorded as malformed, and the contract accepts it');
      if (!malformed && !valid) problems.push(`request: ${validators.errors(v)}`);
    }
    if (fixture.response) {
      const v = validators.reply(path, method, status);
      if (!v(fixture.response.body)) problems.push(`response: ${validators.errors(v)}`);
    }
  } catch (err) {
    problems.push(err instanceof Error ? err.message : String(err));
  }
  const own = path === '/v1/push' ? checkPush(body) : path === '/v1/senders' && method === 'POST' ? checkRegister(body) : null;
  if (own && malformed && own.ok) problems.push('recorded as malformed, and the relay accepts it');
  if (own && !malformed && !own.ok) problems.push(`the relay refuses it: ${own.text}`);
  return problems;
}
