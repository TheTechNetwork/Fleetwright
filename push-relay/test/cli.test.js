// The v1 command a sender's operator ran once: it registers (for an `open`
// app, which none is any more) and prints the three values to set and
// nothing else of the relay's answer, and forgets with the secret read from
// the environment, never from an argument.
//
//   npm test -- test/cli.test.js
//
// Against the real Worker, served on this machine's loopback, which is the
// one plain-HTTP address the command accepts.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';

import worker from '../src/worker.js';
import { V1_OPEN, relay } from './support/relay.mjs';

const run = promisify(execFile);
const BIN = new URL('../bin/push-apn-relay.mjs', import.meta.url).pathname;

/** The relay's Worker on 127.0.0.1, for the length of the test. @param {import('node:test').TestContext} t */
async function serve(t) {
  const r = relay();
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const answer = await worker.fetch(new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers: /** @type {any} */ (req.headers), body }), r.env);
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    res.end(Buffer.from(await answer.arrayBuffer()));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  t.after(() => server.close());
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  return { r, origin: `http://127.0.0.1:${port}` };
}

test('register says why the relay refused it, and forget, given an existing sender\'s values, leaves nothing behind', async (t) => {
  // v1 registration is closed: a sender now needs an owner's invite (v2).
  // Forgetting an existing v1 sender is still this command's job until v1Until.
  t.mock.timers.enable({ apis: ['Date'], now: V1_OPEN });
  const { r, origin } = await serve(t);
  await assert.rejects(run(process.execPath, [BIN, 'sender', 'register', '--relay', origin, '--app', 'fleetwright']), /did not register this sender \(403\): This app does not take new senders here/);
  const made = await r.register();
  const values = { PUSH_RELAY_SENDER: made.sender, PUSH_RELAY_SECRET: made.secret };
  const gone = await run(process.execPath, [BIN, 'sender', 'forget', '--relay', origin], { env: { ...process.env, ...values } });
  assert.match(gone.stdout, /Forgotten/);
  assert.ok(![...r.storage.rows.keys()].some((k) => k.startsWith('s:')), 'the sender is still kept');
});

test('it refuses a relay that is not https, and says why a registration failed', async (t) => {
  const { origin } = await serve(t);
  await assert.rejects(run(process.execPath, [BIN, 'sender', 'register', '--relay', 'http://relay.example', '--app', 'fleetwright']), /--relay https:/);
  await assert.rejects(run(process.execPath, [BIN, 'sender', 'register', '--relay', origin, '--app', 'no-such-app']), /did not register this sender \(404\): This relay has no app by that id\./);
});
