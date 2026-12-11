// The relay in workerd itself: the bundle `wrangler deploy` would upload,
// its Durable Object on SQLite storage, its HTTPS entrypoint, and its
// `Sender` entrypoint reached through a real service binding whose props
// name the sender, from a second Worker playing the central coordinator.
// Apple, Google, the DNS-over-HTTPS resolver and the sender's own host are a
// stand-in for the Worker's outbound fetch, so nothing leaves this machine and
// no credential is real.
//
//   npm test -- test/workerd.test.js
//
// The other tests run the same classes under Node with `cloudflare:workers`
// stood in (test/support/register.mjs). This one is what says the stand-in
// did not hide anything: the base classes, RPC to the object, `ctx.props`
// and the JSON imports are workerd's own here.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

import { canonical } from '../src/signing.js';
import { credentials, keyPair, mint, proof, signRequest } from './support/relay.mjs';

const HOST = 'push.consultinc.group';
const DOMAIN = 'fleet.example.org';

test('in workerd, an invited sender registers with its domain checked and delivers signed, the coordinator delivers through the binding, and a replay and a cap hold under concurrency', async (t) => {
  const out = mkdtempSync(join(tmpdir(), 'push-apn-relay-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  // `--dry-run` builds the bundle and contacts no account.
  execFileSync(process.execPath, [join('node_modules', 'wrangler', 'bin', 'wrangler.js'), 'deploy', '--dry-run', '--outdir', out], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CLOUDFLARE_API_TOKEN: '', CLOUDFLARE_ACCOUNT_ID: '' },
    stdio: 'pipe',
  });

  /** @type {Array<{ host: string, path: string, topic: string|null, body: any }>} */
  const reached = [];
  const owner = await keyPair();
  /** The key each pending challenge's host shows. @type {Map<string, string>} */
  const keyFor = new Map();
  const mf = new Miniflare(convertV4MiniflareOptions({
    workers: [
      {
        name: 'push-apn-relay',
        modules: true,
        scriptPath: join(out, 'worker.js'),
        modulesRoot: out,
        compatibilityDate: '2026-01-15',
        durableObjects: { RELAY: { className: 'RelayState', useSQLite: true } },
        bindings: credentials({ RELAY_INVITE_KEY: owner.public }),
        outboundService: async (/** @type {Request} */ request) => {
          const url = new URL(request.url);
          if (url.hostname === 'oauth2.googleapis.com') return Response.json({ access_token: 'ya29.stand-in', expires_in: 3600 });
          if (url.hostname === 'cloudflare-dns.com') {
            return Response.json({ Status: 0, Answer: url.searchParams.get('type') === 'A' ? [{ name: DOMAIN, type: 1, TTL: 60, data: '93.184.215.14' }] : [] });
          }
          if (url.hostname === DOMAIN) {
            // The sender's coordinator, answering the challenge with its key.
            const challenge = url.pathname.split('/').at(-1);
            return new Response(canonical({ challenge, key: keyFor.get(String(challenge)), v: 1 }), { headers: { 'content-type': 'application/json' } });
          }
          const body = await request.json();
          reached.push({ host: url.hostname, path: url.pathname, topic: request.headers.get('apns-topic'), body });
          if (url.pathname.endsWith('/gone')) return Response.json({ reason: 'Unregistered' }, { status: 410 });
          return new Response(null, { status: 200 });
        },
      },
      {
        name: 'coordinator',
        modules: true,
        compatibilityDate: '2026-01-15',
        // Two bindings to the same entrypoint, differing only in the sender
        // their props name: the path picks which one the call goes through.
        script: 'export default { async fetch(request, env) { return Response.json(await env[new URL(request.url).pathname.slice(1)].push(await request.json())); } };',
        serviceBindings: {
          PUSH: { name: 'push-apn-relay', entrypoint: 'Sender', props: { sender: 'fltwrt-central' } },
          UNLISTED: { name: 'push-apn-relay', entrypoint: 'Sender', props: { sender: 'not-in-apps-json' } },
        },
      },
    ],
  }));
  t.after(() => mf.dispose());

  const ios = (/** @type {string} */ token) => ({ platform: 'ios', token, apns: { headers: { 'apns-push-type': 'alert', 'apns-priority': '10' }, payload: { aps: { alert: 'x', 'mutable-content': 1 }, e: 'sealed' } } });
  const post = (/** @type {string} */ path, /** @type {unknown} */ body) => mf.dispatchFetch(`https://${HOST}${path}`, { method: 'POST', body: JSON.stringify(body) });
  /** A sender, registered as a coordinator does it: invited, begun, its domain checked, proved. */
  const registered = async () => {
    const key = await keyPair();
    const { invite } = await mint(owner, { key: key.public, domain: DOMAIN });
    const begun = /** @type {any} */ (await (await post('/v2/senders', { app: 'fleetwright', invite, key: key.public, domain: DOMAIN })).json());
    keyFor.set(begun.challenge, key.public);
    const done = await post('/v2/senders/verify', await proof(key, { app: 'fleetwright', challenge: begun.challenge, domain: DOMAIN, invite, host: HOST }));
    assert.equal(done.status, 201, await done.clone().text());
    return { sender: /** @type {string} */ ((/** @type {any} */ (await done.json())).sender), key };
  };
  /** @param {{ sender: string, key: { privateKey: CryptoKey } }} who @param {string} body @param {string} [nonce] */
  const signedPush = async (who, body, nonce) => mf.dispatchFetch(`https://${HOST}/v2/push`, {
    method: 'POST',
    headers: { authorization: await signRequest(who, 'POST', '/v2/push', body, { host: HOST, ...(nonce ? { nonce } : {}) }) },
    body,
  });

  const sender = await registered();
  const pushed = await signedPush(sender, JSON.stringify({ app: 'fleetwright', items: [ios('abc123'), ios('gone'), { platform: 'android', token: 'fcm-1', fcm: { message: { data: { e: 'sealed' } } } }] }));
  assert.deepEqual(await pushed.json(), { ok: true, sent: 2, dead: ['gone'] });
  assert.equal(reached.find((r) => r.path === '/3/device/abc123')?.topic, 'network.thetech.fleetwright');
  assert.equal(reached.find((r) => r.host === 'fcm.googleapis.com')?.body.message.token, 'fcm-1');

  const coordinator = /** @type {any} */ (await mf.getWorker('coordinator'));
  const body = JSON.stringify({ app: 'fleetwright', scope: 'bbb', items: [ios('def456')] });
  const through = await coordinator.fetch('https://coordinator.internal/PUSH', { method: 'POST', body });
  assert.deepEqual(await through.json(), { ok: true, sent: 1, dead: [] });
  // The sender is the props', in workerd too: the same call through a binding
  // whose props name a sender apps.json does not list is refused.
  const unlisted = /** @type {any} */ (await (await coordinator.fetch('https://coordinator.internal/UNLISTED', { method: 'POST', body })).json());
  assert.equal(unlisted.error?.code, 'unauthorised');
  assert.equal(reached.filter((r) => r.path === '/3/device/def456').length, 1);

  // ONE REQUEST IS DELIVERED ONCE under concurrency, in the runtime whose
  // input gate makes the nonce check and the caps one step (state.js, "Why a
  // count is exact"): ten copies of one signed request, all at once, and
  // exactly one is admitted.
  const once = JSON.stringify({ app: 'fleetwright', items: [ios('once')] });
  const header = await signRequest(sender, 'POST', '/v2/push', once, { host: HOST });
  const copies = await Promise.all(Array.from({ length: 10 }, async () => (await mf.dispatchFetch(`https://${HOST}/v2/push`, { method: 'POST', headers: { authorization: header }, body: once })).status));
  assert.deepEqual(copies.sort(), [200, 401, 401, 401, 401, 401, 401, 401, 401, 401]);
  assert.equal(reached.filter((r) => r.path === '/3/device/once').length, 1);

  // THE CAP IS EXACT under concurrency: ten different pages of a hundred,
  // all at once, against a cap of 600, and exactly six are admitted.
  const racer = await registered();
  const page = JSON.stringify({ app: 'fleetwright', items: Array.from({ length: 100 }, (_, i) => ({ platform: 'android', token: `race-${i}`, fcm: { message: {} } })) });
  const statuses = await Promise.all(Array.from({ length: 10 }, async () => (await signedPush(racer, page)).status));
  assert.deepEqual(statuses.sort(), [200, 200, 200, 200, 200, 200, 429, 429, 429, 429]);
  assert.equal(reached.filter((r) => r.body?.message?.token?.startsWith('race-')).length, 600);
});
