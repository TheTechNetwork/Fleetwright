// A person's own engines on the wire (protocol 25, docs/engines.md): the
// list a start carries for nobody's member, the box's own narrowing, the
// images that carry engines, and the hosts each engine reaches.
//
// The coordinator's half is test/engines-coordinator.test.js and
// test/engine-signin-coordinator.test.js.

import test from 'node:test';
import assert from 'node:assert/strict';

import { PROTOCOL_VERSION, VERBS, buildIntent, validateIntent } from '../src/fleet/protocol/intents.js';
import { IMAGE_ENGINES, hostsFor } from '../src/fleet/protocol/engines.js';

const envelope = (/** @type {string} */ verb, /** @type {Record<string, unknown>} */ params) => ({ v: PROTOCOL_VERSION, kind: 'intent', id: 'own-0001', verb, params, issuedAt: Date.now(), actor: 'dana@example.com' });

test('a start carries a person’s own engines in the form a member’s travel in, and a box older than 25 is never built one', () => {
  for (const line of ['codex', 'claude-code,codex=model-a', 'opencode=github-copilot/model-a,claude-code', 'opencode=openrouter/vendor/model-a']) {
    assert.equal(validateIntent(envelope('start', { task: 'Mine.', engines: line })).ok, true, line);
  }
  for (const bad of ['codex model-a', 'codex;model-a', 'codex\nclaude-code', `codex=${'a'.repeat(300)}`]) {
    assert.equal(/** @type {any} */ (validateIntent(envelope('start', { engines: bad }))).code, 'bad_params', bad);
  }
  // Optional, so buildIntent would drop it for an older box: which is why the coordinator refuses that box first.
  assert.deepEqual(buildIntent({ id: 'own-0002', verb: 'start', params: { task: 'Mine.', engines: 'codex' }, speaks: 24 }).params, { task: 'Mine.' });
});

test('a box turns off engines and providers by name, "" turns none off, and Claude Code is not one it can', () => {
  for (const params of [{}, { engines: '' }, { providers: '' }, { engines: 'codex' }, { engines: 'opencode,codex' }, { providers: 'openrouter,ai-gateway' }, { engines: 'codex', providers: 'ai-gateway' }]) {
    assert.equal(validateIntent(envelope('boxengines', params)).ok, true, JSON.stringify(params));
  }
  for (const params of [{ engines: 'claude-code' }, { engines: 'codex,' }, { engines: 'codex,opencode,codex' }, { engines: 'Codex' }, { providers: 'vercel' }, { providers: 'openrouter ' }, { engines: 'codex', token: 'x' }]) {
    const r = /** @type {any} */ (validateIntent(envelope('boxengines', params)));
    assert.equal(r.code, 'bad_params', JSON.stringify(params));
  }
  assert.equal(/** @type {any} */ (validateIntent(envelope('boxengines', { engines: 'claude-code' }))).error, 'boxengines.engines is not in the form engines to turn off, like codex or codex,opencode, or nothing for none');
});

test('the images a box can be put on are the images whose engines the fleet knows', () => {
  assert.deepEqual(VERBS.sandbox.params.to.values, Object.keys(IMAGE_ENGINES));
  assert.deepEqual([IMAGE_ENGINES.minimal, IMAGE_ENGINES.browser, IMAGE_ENGINES.engines, IMAGE_ENGINES['browser-engines']], [[], [], ['codex', 'opencode'], ['codex', 'opencode']]);
});

test('the hosts a list reaches are each engine’s, and an OpenCode model on a key reaches its provider and not Copilot', () => {
  assert.deepEqual(hostsFor(['claude-code']), []);
  assert.deepEqual(hostsFor(['codex', 'claude-code', 'codex']), ['auth.openai.com', 'chatgpt.com']);
  assert.deepEqual(hostsFor([{ engine: 'opencode' }]), ['api.githubcopilot.com']);
  assert.deepEqual(hostsFor([{ engine: 'opencode', model: 'github-copilot/model-a' }]), ['api.githubcopilot.com']);
  assert.deepEqual(hostsFor([{ engine: 'opencode', model: 'openrouter/vendor/model-a' }]), ['openrouter.ai']);
  assert.deepEqual(hostsFor([{ engine: 'codex', model: 'model-a' }, { engine: 'opencode', model: 'vercel/vendor/model-a' }]), ['ai-gateway.vercel.sh', 'auth.openai.com', 'chatgpt.com']);
  assert.deepEqual(hostsFor(/** @type {any} */ (['gemini', null, 7, { engine: '__proto__' }])), []);
  assert.deepEqual(hostsFor(null), []);
});
