// One contract fixture through a fresh relay, and what it answered: the real
// Worker or the real binding, with stand-ins for Apple and Google, and the
// real sender's credentials put back as the fixture's example ones.
//
// A FIXTURE WITH ITS OWN `registry` is one the committed apps.json cannot
// reach: a sender of another app naming this one, an app that takes no new
// senders, and, since Fleetwright's stopped taking them, an app that does.
// apps.json is read once, when the Worker's modules load, so such a fixture
// is replayed in a child process whose loader reads `registry` in apps.json's
// place (cloudflare-workers-loader.mjs), and nothing in the Worker can tell.
// Run that way, this file reads the fixture on stdin and prints the answer.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { androidItem, relay, withProviders } from './relay.mjs';

/** The credentials the fixtures are written with, swapped for a real sender's on replay. */
export const EXAMPLE = { sender: 'EXAMPLEsenderID0000000', secret: `EXAMPLEsecret${'0'.repeat(30)}` };

/** @param {any} fixture @returns {Promise<any>} */
export async function replay(fixture) {
  if (fixture.registry && !process.env.PUSH_RELAY_TEST_APPS) return replayElsewhere(fixture);
  const r = relay();
  return withProviders(async (seen) => {
    for (const [token, a] of Object.entries(fixture.providers ?? {})) seen.answers.set(token, /** @type {any} */ (a));
    if (fixture.transport === 'binding') {
      return { body: await r.binding(fixture.props).push(fixture.request.body) };
    }
    const { method, path, body, headers = {} } = fixture.request;
    const real = JSON.stringify(headers).includes(EXAMPLE.sender) ? await r.register(fixture.setup?.senderOf ?? 'fleetwright') : null;
    for (let i = 0; i < (fixture.setup?.sentThisHour ?? 0) / 100; i++) {
      const page = await r.call('POST', '/v1/push', { app: 'fleetwright', items: Array.from({ length: 100 }, (_, n) => androidItem(`setup-${n}`)) }, { bearer: `${real?.sender}.${real?.secret}` });
      assert.equal(page.status, 200, 'the setup was refused');
    }
    // The object every sender shares, unreachable, as an overloaded or failed one is.
    if (fixture.setup?.stateUnavailable) r.breakState();
    const swap = (/** @type {string} */ s) => (real ? s.replaceAll(EXAMPLE.sender, real.sender).replaceAll(EXAMPLE.secret, real.secret) : s);
    const res = await r.call(method, path, body, { headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, swap(String(v))])) });
    let got = res.body;
    // A new sender's id and secret are random; their shape is the contract's
    // to check, and the recorded answer shows the example ones.
    if (res.status === 201) got = { ...got, sender: EXAMPLE.sender, secret: EXAMPLE.secret };
    const retryAfter = res.headers.get('retry-after');
    return { status: res.status, ...(retryAfter ? { headers: { 'retry-after': retryAfter } } : {}), body: got };
  });
}

/** The same, in a child whose apps.json is the fixture's registry. @param {any} fixture */
async function replayElsewhere(fixture) {
  const dir = mkdtempSync(join(tmpdir(), 'push-apn-relay-registry-'));
  try {
    const registry = join(dir, 'apps.json');
    writeFileSync(registry, JSON.stringify(fixture.registry));
    const child = execFile(process.execPath, ['--import', fileURLToPath(new URL('./register.mjs', import.meta.url)), fileURLToPath(import.meta.url)], {
      env: { ...process.env, PUSH_RELAY_TEST_APPS: registry },
    });
    child.stdin?.end(JSON.stringify(fixture));
    let out = '';
    let err = '';
    child.stdout?.on('data', (c) => { out += c; });
    child.stderr?.on('data', (c) => { err += c; });
    const code = await new Promise((resolve) => child.on('close', resolve));
    if (code !== 0) throw new Error(`the replay failed: ${err}`);
    return JSON.parse(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  process.stdout.write(JSON.stringify(await replay(JSON.parse(input))));
}
