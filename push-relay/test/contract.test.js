// The contract, held to the relay both ways. Every fixture in
// contract/fixtures/v1/ is replayed through the real Worker or the real
// binding, and its recorded answer is the answer the relay gives now, which
// also validates against contract/v1.json. And the contract's schema refuses
// every malformed push the relay refuses, so neither can loosen alone.
//
//   npm test -- test/contract.test.js
//   UPDATE_FIXTURES=1 npm test -- test/contract.test.js    rewrite the recorded answers
//
// THE ANSWERS ARE RECORDED, NOT WRITTEN. A fixture's request is written by
// hand, as a sender would send it; its `response` is what the relay said,
// written here, so what Fleetwright's tests pin is the relay's real answer.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';

import { contractValidators } from '../scripts/contract.mjs';
import { ACCEPTED, REFUSED } from './support/cases.mjs';
import { checkPush } from '../src/validate.js';
import { replay } from './support/replay.mjs';

const DIR = new URL('../contract/fixtures/v1/', import.meta.url);
const NOON = Date.UTC(2026, 11, 10, 12, 0, 0);
const validators = contractValidators();
const files = readdirSync(DIR).filter((f) => f.endsWith('.json')).sort();

test('there are fixtures for every operation and both ways in', () => {
  const all = files.map((f) => JSON.parse(readFileSync(new URL(f, DIR), 'utf8')));
  const seen = new Set(all.map((f) => (f.transport === 'binding' ? 'binding' : `${f.request.method} ${f.request.path}`)));
  assert.deepEqual([...seen].sort(), ['DELETE /v1/senders/self', 'POST /v1/push', 'POST /v1/senders', 'binding']);
});

for (const file of files) {
  test(`fixture ${file}: the relay answers what is recorded, and the answer is the contract's`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOON + 15 * 60_000 });
    const fixture = JSON.parse(readFileSync(new URL(file, DIR), 'utf8'));
    const answer = /** @type {any} */ (await replay(fixture));
    if (process.env.UPDATE_FIXTURES === '1') {
      writeFileSync(new URL(file, DIR), `${JSON.stringify({ ...fixture, response: answer }, null, 2)}\n`);
    } else {
      assert.deepEqual(fixture.response, answer);
    }
    const validate = fixture.transport === 'binding'
      ? validators.binding.reply
      : validators.reply(fixture.request.path, fixture.request.method, answer.status);
    assert.ok(validate(answer.body), validators.errors(validate));
  });
}

test('the contract and the relay agree on every push, both ways: what one refuses the other refuses', () => {
  const validate = validators.request('/v1/push', 'POST');
  const fixtures = files.map((f) => JSON.parse(readFileSync(new URL(f, DIR), 'utf8'))).filter((f) => f.request?.path === '/v1/push' || f.transport === 'binding');
  const cases = [...REFUSED, ...ACCEPTED, ...fixtures.map((f) => ({ name: f.name, body: f.request.body }))];
  for (const { name, body, schema } of /** @type {Array<{ name: string, body: unknown, schema?: false }>} */ (cases)) {
    if (schema === false) continue;
    assert.equal(validate(body), checkPush(body).ok, `the contract and the relay disagree on ${name}`);
  }
});
