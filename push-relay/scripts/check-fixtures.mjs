#!/usr/bin/env node
// Every request fixture in the directories named validates against its
// contract (contract/v2.json for a `/v2/` path, contract/v1.json otherwise)
// and is accepted by the relay's own validator (src/validate.js), and every
// reply in them validates too.
//
//   node scripts/check-fixtures.mjs contract/fixtures/v1
//   node scripts/check-fixtures.mjs ../test/fixtures/push-apn-relay/v1 ../test/fixtures/push-apn-relay/v2
//
// AND THE SIGNING FIXTURE, `signing.json` in Fleetwright's v2 directory: a
// fixed test key pair, the exact text of each of the three signed strings,
// and signatures over them. Here every text is rebuilt with src/signing.js
// and must be the same bytes, every signature must verify, and every invite
// and header must be the one its parts make. Fleetwright's coordinator checks
// the same file with its own copy of the construction, so the two copies
// cannot drift apart without one of the two checks failing.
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
import { b64url, canonical, kidOf, publicOf, relaySigningInput, sha256Hex, verifyP256 } from '../src/signing.js';
import { checkPush, checkRegister } from '../src/validate.js';
import { contractsByPath } from './contract.mjs';

const dirs = process.argv.slice(2);
if (!dirs.length) {
  console.error('Name the fixture directories to check.');
  process.exit(2);
}

const contractFor = contractsByPath();
const binding = contractFor('/v1/').binding;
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
    const fixture = JSON.parse(readFileSync(where, 'utf8'));
    const problems = fixture?.signing ? await checkSigning(fixture.signing) : checkFixture(fixture);
    for (const problem of problems) failures.push(`${where}: ${problem}`);
    checked++;
  }
}

if (failures.length) {
  console.error(failures.join('\n'));
  process.exit(1);
}
console.log(`${checked} fixture${checked === 1 ? '' : 's'} valid against the contracts, src/validate.js and src/signing.js.`);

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
    const v1 = contractFor('/v1/');
    if (!binding.request(body)) problems.push(`request: ${v1.errors(binding.request)}`);
    const own = checkPush(body);
    if (!own.ok) problems.push(`the relay refuses it: ${own.text}`);
    if (fixture.response && !binding.reply(fixture.response.body)) problems.push(`response: ${v1.errors(binding.reply)}`);
    return problems;
  }
  if (transport !== 'https') return [`transport is https or binding, not ${transport}`];
  const { method, path } = fixture.request ?? {};
  const validators = contractFor(path);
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
  const own = path === '/v1/push' || path === '/v2/push' ? checkPush(body) : path === '/v1/senders' && method === 'POST' ? checkRegister(body) : null;
  if (own && malformed && own.ok) problems.push('recorded as malformed, and the relay accepts it');
  if (own && !malformed && !own.ok) problems.push(`the relay refuses it: ${own.text}`);
  return problems;
}

/**
 * What is wrong with the signing fixture, or nothing.
 *
 * @param {any} signing @returns {Promise<string[]>}
 */
async function checkSigning(signing) {
  /** @type {string[]} */
  const problems = [];
  if (signing.prefix !== 'push-apn-relay/v1/') problems.push(`prefix is push-apn-relay/v1/, not ${signing.prefix}`);
  const keys = signing.keys ?? {};
  for (const [name, k] of Object.entries(/** @type {Record<string, any>} */ (keys))) {
    let made = '';
    try {
      made = publicOf(k.privateJwk);
    } catch {
      problems.push(`key ${name}: privateJwk is not a P-256 key`);
    }
    if (made !== k.public) problems.push(`key ${name}: public is not the point of privateJwk`);
    if ((await kidOf(k.public)) !== k.kid) problems.push(`key ${name}: kid is not the fingerprint of public`);
  }
  const cases = Array.isArray(signing.cases) ? signing.cases : [];
  const contexts = new Set(cases.map((/** @type {any} */ c) => c.context));
  for (const context of ['invite', 'register', 'request']) if (!contexts.has(context)) problems.push(`no ${context} case`);
  for (const c of cases) {
    const where = `case "${c.name}"`;
    const text = relaySigningInput(c.context, c.payload);
    if (text !== c.text) problems.push(`${where}: text is not ${JSON.stringify(text)}`);
    const key = keys[c.signedBy]?.public;
    if (!key || !(await verifyP256(key, c.signature, c.text))) problems.push(`${where}: signature does not verify with ${c.signedBy}'s key`);
    if (c.context === 'invite' && c.wire !== `invite1.${b64url(new TextEncoder().encode(canonical(c.payload)))}.${c.signature}`) {
      problems.push(`${where}: wire is not invite1.<canonical payload>.<signature>`);
    }
    if (c.context === 'request') {
      if ((await sha256Hex(new TextEncoder().encode(c.bodyText ?? ''))) !== c.payload.body) problems.push(`${where}: payload.body is not the SHA-256 of bodyText`);
      const header = `Signed ${c.payload.sender}.${c.payload.ts}.${c.payload.nonce}.${c.signature}`;
      if (c.header !== header) problems.push(`${where}: header is not ${header}`);
    }
  }
  return problems;
}
