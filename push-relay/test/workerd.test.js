// The relay in workerd itself: the bundle `wrangler deploy` would upload,
// its Durable Object on SQLite storage, its HTTPS entrypoint, and its
// `Sender` entrypoint reached through a real service binding whose props
// name the sender, from a second Worker playing the central coordinator.
// Apple and Google are a stand-in for the Worker's outbound fetch, so nothing
// leaves this machine and no credential is real.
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
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

import { credentials } from './support/relay.mjs';

test('in workerd, a sender the relay already has delivers over HTTPS, the coordinator delivers through the binding, and a cap holds under concurrency', async (t) => {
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
  const mf = new Miniflare(convertV4MiniflareOptions({
    workers: [
      {
        name: 'push-apn-relay',
        modules: true,
        scriptPath: join(out, 'worker.js'),
        modulesRoot: out,
        compatibilityDate: '2026-01-15',
        durableObjects: { RELAY: { className: 'RelayState', useSQLite: true } },
        // The import route open, as the import run opens it for an hour.
        bindings: credentials({ RELAY_IMPORT_KEY: 'the-one-time-key', RELAY_IMPORT_OPENED_AT: String(Date.now()) }),
        outboundService: async (/** @type {Request} */ request) => {
          const url = new URL(request.url);
          if (url.hostname === 'oauth2.googleapis.com') return Response.json({ access_token: 'ya29.stand-in', expires_in: 3600 });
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
  // Two senders as the relay already has them. Fleetwright's app takes no
  // new ones over HTTPS (apps.json, `invite`), so they come in by the import,
  // which is how a fleet registered with the old relay became one.
  const senders = ['A', 'B'].map((c) => ({ sender: c.repeat(22), secret: c.toLowerCase().repeat(43) }));
  const imported = await mf.dispatchFetch('https://push.consultinc.group/v1/import', {
    method: 'POST',
    headers: { authorization: 'Bearer the-one-time-key' },
    body: JSON.stringify({ app: 'fleetwright', senders: senders.map((s) => ({ id: s.sender, secret: createHash('sha256').update(s.secret).digest('hex') })) }),
  });
  assert.deepEqual(await imported.json(), { ok: true, imported: 2, kept: 0 });
  const [{ sender, secret }, racer] = senders;

  const pushed = await mf.dispatchFetch('https://push.consultinc.group/v1/push', {
    method: 'POST',
    headers: { authorization: `Bearer ${sender}.${secret}` },
    body: JSON.stringify({ app: 'fleetwright', items: [ios('abc123'), ios('gone'), { platform: 'android', token: 'fcm-1', fcm: { message: { data: { e: 'sealed' } } } }] }),
  });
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

  // THE CAP IS EXACT under concurrency, in the runtime whose input gate is
  // what makes it so (state.js, "One call, no interleaving"): ten pages of a
  // hundred, all at once, against a cap of 600, and exactly six are admitted.
  const page = JSON.stringify({ app: 'fleetwright', items: Array.from({ length: 100 }, (_, i) => ({ platform: 'android', token: `race-${i}`, fcm: { message: {} } })) });
  const statuses = await Promise.all(Array.from({ length: 10 }, async () => (await mf.dispatchFetch('https://push.consultinc.group/v1/push', {
    method: 'POST',
    headers: { authorization: `Bearer ${racer.sender}.${racer.secret}` },
    body: page,
  })).status));
  assert.deepEqual(statuses.sort(), [200, 200, 200, 200, 200, 200, 429, 429, 429, 429]);
  assert.equal(reached.filter((r) => r.body?.message?.token?.startsWith('race-')).length, 600);
});
