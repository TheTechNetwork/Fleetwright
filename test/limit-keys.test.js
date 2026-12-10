// Every rate limit is one fleet's, and spending it is spending nobody else's.
//
// A rate-limit binding counts by key and is shared by everything on the
// deployment, so a key without the fleet in it is one allowance for every
// fleet the coordinator holds: ten bad sign-ins to one fleet from an
// address would lock that address out of all of them, and one fleet's
// decisions would spend the thirty a minute everybody's boxes ask from.
// worker/src/limit-key.js is the one place a key is spelled; this holds the
// Worker and the Durable Object to it, and shows it doing its job with two
// fleets on one binding.
//
// The allowances are read from wrangler.production.toml rather than written
// here, so "the eleventh is refused" is the deployment's eleventh.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

import worker from '../worker/src/worker.js';
import { Fleet } from '../worker/src/fleet-do.js';
import { limitKey, overLimit } from '../worker/src/limit-key.js';
import { maskPane } from '../src/core/mask-pane.js';

const SRC = new URL('../worker/src/', import.meta.url);
const PRODUCTION = readFileSync(new URL('../worker/wrangler.production.toml', import.meta.url), 'utf8');

/** @param {string} name */
function allowance(name) {
  const m = PRODUCTION.match(new RegExp(`\\[\\[ratelimits\\]\\]\\nname = "${name}"\\n[^\\n]*\\nsimple = \\{ limit = (\\d+), period = 60 \\}`));
  assert.ok(m, `wrangler.production.toml has no per-minute ${name}`);
  return Number(m[1]);
}

/** A rate-limit binding as Cloudflare's behaves within one minute: a count per key, and nothing else. */
function binding(/** @type {number} */ limit) {
  /** @type {Map<string, number>} */
  const spent = new Map();
  return {
    spent,
    async limit(/** @type {{ key: string }} */ { key }) {
      spent.set(key, (spent.get(key) || 0) + 1);
      return { success: /** @type {number} */ (spent.get(key)) <= limit };
    },
  };
}

test('every rate limit under worker/src is keyed by limitKey, with the demo Worker the one exception', () => {
  /** @type {string[]} */
  const keyed = [];
  for (const file of readdirSync(SRC).filter((f) => f.endsWith('.js'))) {
    const text = readFileSync(new URL(file, SRC), 'utf8');
    for (const m of text.matchAll(/\.limit\(/g)) {
      const call = text.slice(/** @type {number} */ (m.index), /** @type {number} */ (m.index) + 120);
      // THE DEMO WORKER HAS NO FLEETS. It is its own deployment
      // (wrangler.demo.toml) with its own binding and namespace, answers
      // canned replies, and its budget is per address on purpose — one
      // abuser must not exhaust an App Store reviewer's. A fleet in its key
      // would be a constant naming nothing.
      if (file === 'demo-worker.js' && call.startsWith('.limit({ key })')) continue;
      assert.match(call, /^\.limit\(\{ key: limitKey\(/, `${file}: a rate limit whose key is not built by limitKey: ${call.split('\n')[0]}`);
      keyed.push(file);
    }
  }
  // The Worker's anonymous POSTs, all spent in the one call; the bucket for
  // addresses that name no fleet (L10); the directory's lookups; the decision
  // model; and the operator's sign-ins, in a bucket that is no fleet's. Fewer
  // would mean the scan stopped finding them, not that they went.
  assert.deepEqual(keyed.sort(), ['fleet-do.js', 'limit-key.js', 'limit-key.js', 'limit-key.js', 'ops.js']);
});

test('a key with no fleet is refused, never quietly the shared bucket', () => {
  assert.equal(limitKey('a', 'signin', '203.0.113.7'), 'a:signin:203.0.113.7');
  for (const fleet of [undefined, null, '']) {
    assert.throws(() => limitKey(/** @type {any} */ (fleet), 'signin', '203.0.113.7'), /no fleet/);
  }
});

/** A coordinator that can be signed in to, whose object answers 200 to anything that reaches it. */
function coordinator(/** @type {ReturnType<typeof binding>} */ limit) {
  let reached = 0;
  const stub = { fetch: async () => (reached++, new Response('{}', { status: 200 })) };
  return {
    env: {
      FLEET: { idFromName: () => 'id', get: () => stub },
      FLEETWRIGHT_AUTH_ISSUERS: 'https://issuer.example',
      FLEETWRIGHT_AUTH_AUDIENCES: 'app',
      SIGNIN_RATE_LIMIT: limit,
    },
    reached: () => reached,
  };
}

/** @param {string} path */
const from = (path) => new Request(`https://fleet.example${path}`, { method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.7' }, body: '{}' });

for (const path of ['/api/session', '/oauth/authorize', '/oauth/register']) {
  test(`${path}: bounded per address before the object, and one fleet's allowance is its own`, async () => {
    const n = allowance('SIGNIN_RATE_LIMIT');

    // THE WORKER, as deployed: one fleet. The limit is consulted on this
    // route, and a refused request never reaches the object.
    const c = coordinator(binding(n));
    for (let i = 1; i <= n; i++) assert.equal((await worker.fetch(from(path), /** @type {any} */ (c.env))).status, 200, `request ${i} of ${n} was refused`);
    assert.equal((await worker.fetch(from(path), /** @type {any} */ (c.env))).status, 429, `request ${n + 1} was admitted`);
    assert.equal(c.reached(), n, 'a refused request still reached the object');

    // TWO FLEETS ON ONE BINDING, through the same call the route makes.
    const env = { SIGNIN_RATE_LIMIT: binding(n) };
    for (let i = 1; i <= n; i++) assert.equal(await overLimit(from(path), env, 'a'), null, `fleet a's request ${i} of ${n} was refused`);
    assert.equal((await overLimit(from(path), env, 'a'))?.status, 429, `fleet a's request ${n + 1} was admitted`);
    assert.equal(await overLimit(from(path), env, 'b'), null, `fleet b's first request was refused because fleet a had spent its ${n}`);
  });
}

test('within one fleet, the MCP sign-in still spends the same allowance as signing in', async () => {
  // Both do a key-set fetch and a signature check for an anonymous caller,
  // so an address gets ten of either between them, not ten of each.
  const n = allowance('SIGNIN_RATE_LIMIT');
  const env = { SIGNIN_RATE_LIMIT: binding(n) };
  for (let i = 0; i < n; i++) assert.equal(await overLimit(from(i % 2 ? '/oauth/authorize' : '/api/session'), env, 'a'), null);
  assert.equal((await overLimit(from('/oauth/authorize'), env, 'a'))?.status, 429);
  assert.equal((await overLimit(from('/api/session'), env, 'a'))?.status, 429);
});

test('the decision model: one fleet spending its allowance leaves the next fleet\'s next decision asked', async () => {
  const n = allowance('DECIDE_RATE_LIMIT');
  const limit = binding(n);
  const answer = { answers: { asked: { type: 'noul', noul: 0.94 }, kind: { type: 'choice', choice: 'trust', confidence: 0.81 } }, usage: { input_tokens: 455, output_tokens: 0 } };
  const state = maskPane(readFileSync(new URL('./fixtures/claude-2.1.234-trust.txt', import.meta.url), 'utf8'));

  /** Two Durable Objects on one deployment, the way every fleet's object shares the binding. */
  const object = async (/** @type {string} */ fleet) => {
    const rows = new Map();
    const f = new Fleet(/** @type {any} */ ({
      storage: { get: async (/** @type {string} */ k) => rows.get(k), put: async (/** @type {string} */ k, /** @type {any} */ v) => void rows.set(k, v), delete: async () => {}, list: async () => new Map() },
      blockConcurrencyWhile: (/** @type {() => Promise<any>} */ fn) => fn(),
      getWebSockets: () => [],
      setAlarm: () => {},
      waitUntil: () => {},
    }), /** @type {any} */ ({ FLEETWRIGHT_DECIDE: '1', AI: { run: async () => answer }, DECIDE_RATE_LIMIT: limit }));
    await new Promise((r) => setImmediate(r));
    f.fleet = fleet;
    /** @type {any[]} */
    const replies = [];
    let asked = 0;
    // A host is allowed twenty an hour of its own, so enough boxes that only
    // the fleet's allowance can be what refuses.
    const boxes = Math.ceil((n + 1) / 20);
    for (let b = 0; b < boxes; b++) f.core.registry.connect(`box-${b}`, (/** @type {any} */ r) => replies.push(r), {});
    return async () => {
      const id = `decide-${++asked}`;
      const hostId = `box-${asked % boxes}`;
      await f.core.onHostMessage(hostId, { v: 1, kind: 'decide', hostId, id, name: `s${asked}`, hash: 'h', state });
      return replies.find((r) => r.id === id);
    };
  };

  const a = await object('a');
  const b = await object('b');
  for (let i = 1; i <= n; i++) assert.equal((await a()).ok, true, `fleet a's decision ${i} of ${n} was not asked`);
  assert.equal((await a()).why, 'ratelimited', `fleet a's decision ${n + 1} was asked`);
  // Refused by the binding, and not by a host's own hour or a session's ten
  // minutes, which answer the same word.
  assert.equal([...limit.spent.values()].reduce((x, y) => x + y, 0), n + 1, 'the refusal was not the binding\'s');
  const first = await b();
  assert.equal(first.ok, true, `fleet b's first decision was refused (${first.why}) because fleet a had spent its ${n}`);
});

test('L10: an address sending names that are no fleet spends a bucket of its own, and still signs in to the fleet it uses', async () => {
  // On a coordinator that holds several fleets, a request to an address that
  // names none belongs to nobody. It is answered before any fleet's object,
  // from a bucket of its own, so a flood of made-up names from one address
  // runs that out and never the address's allowance in a fleet it really uses.
  const n = allowance('SIGNIN_RATE_LIMIT');
  const limit = binding(n);
  const { Tenants } = await import('../worker/src/tenants-do.js');
  const TENANT_MODE = {
    FLEETWRIGHT_TENANT_DOMAIN: 'fltwrt.com',
    FLEETWRIGHT_LEGACY_HOST: 'fleet.example',
    FLEETWRIGHT_LEGACY_TENANT: 'bbb',
    FLEETWRIGHT_LEGACY_OBJECT: 'fleet',
  };
  /** @type {Map<string, any>} */
  const rows = new Map();
  const tenants = new Tenants(/** @type {any} */ ({
    storage: { get: async (/** @type {string} */ k) => rows.get(k), put: async (/** @type {string} */ k, /** @type {any} */ v) => void rows.set(k, v) },
    blockConcurrencyWhile: (/** @type {() => Promise<any>} */ fn) => fn(),
  }), TENANT_MODE);
  await new Promise((r) => setImmediate(r));
  const c = coordinator(limit);
  const env = {
    ...c.env,
    ...TENANT_MODE,
    TENANTS: { idFromName: (/** @type {string} */ x) => x, get: () => ({ fetch: (/** @type {string} */ u, /** @type {RequestInit} */ i) => tenants.fetch(new Request(u, i)) }) },
  };
  const at = (/** @type {string} */ host, /** @type {string} */ path, method = 'GET') =>
    worker.fetch(new Request(`https://${host}${path}`, { method, headers: { 'cf-connecting-ip': '203.0.113.7' }, body: method === 'POST' ? '{}' : undefined }), /** @type {any} */ (env));

  // Reserved, malformed and unknown alike: n of them, then refused.
  const names = ['auth.fltwrt.com', 'a.b.fltwrt.com', 'nobody.fltwrt.com', 'x.workers.dev'];
  for (let i = 0; i < n; i++) assert.equal((await at(names[i % names.length], '/healthz')).status, 404, `name ${i + 1} of ${n}`);
  assert.equal((await at('somebody-else.fltwrt.com', '/healthz')).status, 429, `name ${n + 1} was answered`);
  assert.equal(c.reached(), 0, 'an address that names no fleet reached a fleet\'s object');

  // The same address, signing in to the fleet it uses: its own bucket, keyed
  // by that fleet's id, untouched by the flood.
  assert.equal((await at('fleet.example', '/api/session', 'POST')).status, 200, 'the flood spent this address\'s sign-ins to its own fleet');
  const id = rows.get('row:bbb').id;
  // Both sides sorted: the id is random, and sorts before `none` about half
  // the time, which made this fail on about one run in three.
  assert.deepEqual([...limit.spent.keys()].sort(), [`${id}:signin:203.0.113.7`, 'none:host:203.0.113.7'].sort());
});

test('L10: a flood of made-up names runs out its own lookups before the directory is asked, and never evicts a real fleet', async () => {
  // There is one directory object for the deployment. The no-fleet bucket
  // above is spent only once the directory has said a name is nobody's, so
  // it cannot protect the directory: an address that had run it out still had
  // the directory asked about every new name it sent. And the Worker's copy of
  // the rows was one map, cleared whole at a thousand entries, so the same
  // flood emptied real fleets' rows out of it too.
  const n = allowance('DIRECTORY_RATE_LIMIT');
  assert.ok(n > allowance('SIGNIN_RATE_LIMIT'), 'a lookup allowance no larger than sign-in\'s would refuse an office its own fleets');
  const { Tenants } = await import('../worker/src/tenants-do.js');
  const TENANT_MODE = {
    FLEETWRIGHT_TENANT_DOMAIN: 'fltwrt.com',
    FLEETWRIGHT_LEGACY_HOST: 'fleet.example',
    FLEETWRIGHT_LEGACY_TENANT: 'bbb',
    FLEETWRIGHT_LEGACY_OBJECT: 'fleet',
  };
  /** A deployment of its own, so no other test's copy of a row is read; with the directory counting what it is asked. */
  const deployment = async (/** @type {Record<string, any>} */ limits) => {
    /** @type {Map<string, any>} */
    const rows = new Map();
    const tenants = new Tenants(/** @type {any} */ ({
      storage: { get: async (/** @type {string} */ k) => rows.get(k), put: async (/** @type {string} */ k, /** @type {any} */ v) => void rows.set(k, v) },
      blockConcurrencyWhile: (/** @type {() => Promise<any>} */ fn) => fn(),
    }), TENANT_MODE);
    await new Promise((r) => setImmediate(r));
    const asked = { n: 0 };
    const c = coordinator(binding(1e9));
    const env = {
      ...c.env,
      ...TENANT_MODE,
      ...limits,
      TENANTS: { idFromName: (/** @type {string} */ x) => x, get: () => ({ fetch: (/** @type {string} */ u, /** @type {RequestInit} */ i) => (asked.n++, tenants.fetch(new Request(u, i))) }) },
    };
    const at = (/** @type {string} */ host, address = '203.0.113.7') =>
      worker.fetch(new Request(`https://${host}/healthz`, { headers: { 'cf-connecting-ip': address } }), /** @type {any} */ (env));
    return { asked, at };
  };

  // ONE ADDRESS, A THOUSAND NAMES: the directory is asked its n times, and then
  // not at all; the rest are told to come back, not that no fleet is there.
  const one = await deployment({ DIRECTORY_RATE_LIMIT: binding(n) });
  assert.equal((await one.at('fleet.example')).status, 200);
  const before = one.asked.n;
  /** @type {Map<number, number>} */
  const statuses = new Map();
  for (let i = 0; i < 1000; i++) {
    const { status } = await one.at(`made-up-${i}.fltwrt.com`);
    statuses.set(status, (statuses.get(status) || 0) + 1);
  }
  // One of its n went on looking up the fleet it uses, a moment ago.
  assert.equal(one.asked.n - before, n - 1, 'the directory was asked about names past the address\'s allowance');
  assert.deepEqual([...statuses], [[404, n - 1], [429, 1000 - (n - 1)]]);
  // The fleet this address really uses is still served, from the copy the
  // isolate already held.
  assert.equal((await one.at('fleet.example')).status, 200);
  assert.equal(one.asked.n - before, n - 1, 'the real fleet had to be looked up again');

  // MANY ADDRESSES, EACH WITHIN ITS ALLOWANCE: more absences than the copy
  // holds, and the real fleet's row is still in it.
  const many = await deployment({});
  assert.equal((await many.at('fleet.example')).status, 200);
  for (let i = 0; i < 1100; i++) assert.equal((await many.at(`made-up-${i}.fltwrt.com`, `198.51.100.${i % 250}`)).status, 404);
  const asked = many.asked.n;
  assert.equal((await many.at('fleet.example')).status, 200);
  assert.equal(many.asked.n, asked, 'a flood of names that are nobody\'s evicted a real fleet\'s row');
});
