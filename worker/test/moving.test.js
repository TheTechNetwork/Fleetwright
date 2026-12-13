// The legacy fleet's old address after its move, in workerd (CONTRACT-T §5,
// docs/tenancy.md "Moving to fltwrt.com", M3 and M4).
//
// WHY IN WORKERD. What the old address does after the move is a runtime fact
// about three things Node can only describe: a 308 a browser follows, a header
// on an answer that came back from a Durable Object's stub, and a socket's
// upgrade on the old host. test/moving.test.js holds the decisions in Node,
// the object's list and the signed move included; this holds what workerd
// does with them.
//
//   M3  after T0: a page on the old address is a 308 to the same page on the
//       new one; GET /api/me there is 200 and says where the fleet is; a box's
//       socket there still upgrades; the new address says nothing of a move
//   M4  after R: the old address is 410 to everything, an upgrade included,
//       and the new one is unaffected
//
// THROUGH WRANGLER'S TEST HARNESS, as worker/test/tenants.test.js, on a copy of
// the committed config with its one remote binding made local. No minting
// Worker is bound there, so `moved` on /api/me is the Node test's to hold.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';

import { enrol, proveIdentity } from '../../src/fleet/host/identity.js';
import { startIssuer } from '../../test/helpers/stub-issuer.js';

const requireWorker = createRequire(new URL('../package.json', import.meta.url));

const DOMAIN = 'fltwrt.test';
const LEGACY = 'fleet.legacy.test';
const NEW = `https://bbb.${DOMAIN}`;
const ADMIN = 'eli@example.test';
const AUDIENCE = 'moving-test-app';
const DAY = 24 * 60 * 60_000;
const day = (/** @type {number} */ ms) => new Date(ms).toISOString().slice(0, 10);

/** The committed config, its one remote binding made local, beside it so `main` still resolves. */
const DIR = new URL('../.wrangler/moving-test/', import.meta.url);
const CONFIG = new URL('wrangler.toml', DIR);

/** @type {any} */
let issuer;
/** @type {any} */
let server;
const fleet = { token: '', key: /** @type {any} */ (null) };

/** @param {Record<string, string>} more */
const vars = (more = {}) => ({
  FLEETWRIGHT_AUTH_ISSUERS: issuer.url,
  FLEETWRIGHT_AUTH_AUDIENCES: AUDIENCE,
  FLEETWRIGHT_AUTH_ALLOW: '@example.test',
  FLEETWRIGHT_FIRST_ADMIN: ADMIN,
  FLEETWRIGHT_INSTALL_URL: 'https://example.test/bootstrap.sh',
  FLEETWRIGHT_TENANT_DOMAIN: DOMAIN,
  FLEETWRIGHT_LEGACY_HOST: LEGACY,
  FLEETWRIGHT_LEGACY_TENANT: 'bbb',
  FLEETWRIGHT_LEGACY_OBJECT: 'fleet',
  ...more,
});

/**
 * @param {string} host @param {string} path
 * @param {{ method?: string, token?: string, body?: unknown, headers?: Record<string, string> }} [opts]
 */
function call(host, path, { method = 'GET', token, body, headers = {} } = {}) {
  return server.fetch(`https://${host}${path}`, {
    method,
    redirect: 'manual',
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** `fetch` for the host's own identity code, aimed at the harness. */
const through = (/** @type {string} */ url, /** @type {any} */ init) => server.fetch(url, init);

/** Open the host socket at `host` with a proof made there. @param {string} host */
async function connect(host) {
  const { nonce, proof } = await proveIdentity({ origin: `https://${host}`, hostId: fleet.key.hostId, privateJwk: fleet.key.privateJwk, fetchImpl: through });
  return server.fetch(`https://${host}/host/connect?hostId=${fleet.key.hostId}`, {
    headers: { upgrade: 'websocket', 'x-fleet-nonce': nonce, 'x-fleet-proof': proof },
  });
}

before(async () => {
  // Nothing here may reach a Cloudflare account, whatever this machine holds.
  delete process.env.CLOUDFLARE_API_TOKEN;
  delete process.env.CLOUDFLARE_ACCOUNT_ID;
  mkdirSync(DIR, { recursive: true });
  const committed = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  const local = committed.replace(/^main = "src\//m, 'main = "../../src/').replace(/^remote = true$/m, '');
  assert.notEqual(local, committed, 'the config copy changed nothing; wrangler.toml moved `main` or the email binding');
  writeFileSync(CONFIG, local);

  issuer = await startIssuer();
  const { createTestHarness } = await import(requireWorker.resolve('wrangler'));
  // TENANT MODE BEFORE THE MOVE: the admin signs in and a box is enrolled at
  // the old address, as every one of them was.
  server = createTestHarness({ workers: [{ configPath: CONFIG, vars: vars() }] });
  await server.listen();
  const session = await (await call(LEGACY, '/api/session', { method: 'POST', body: { idToken: await issuer.token(ADMIN, AUDIENCE) } })).json();
  assert.ok(session.token, `no credential at ${LEGACY}: ${JSON.stringify(session)}`);
  fleet.token = session.token;
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const minted = await (await call(LEGACY, '/api/enroll', { method: 'POST', token: fleet.token })).json();
  assert.ok(minted.code, `no pin at ${LEGACY}: ${JSON.stringify(minted)}`);
  fleet.key = { hostId: 'old-box', privateJwk: await crypto.subtle.exportKey('jwk', pair.privateKey) };
  await enrol({ origin: `https://${LEGACY}`, code: minted.code, hostId: 'old-box', publicJwk: await crypto.subtle.exportKey('jwk', pair.publicKey), fetchImpl: through });

  // THE MOVE, three days ago: the deploy that sets FLEETWRIGHT_LEGACY_MOVED.
  await server.update({ workers: [{ configPath: CONFIG, vars: vars({ FLEETWRIGHT_LEGACY_MOVED: day(Date.now() - 3 * DAY) }) }] });
});

after(async () => {
  await server?.close();
  issuer?.close();
  rmSync(DIR, { recursive: true, force: true });
});

test('M3: after T0 the old address sends a browser to the new one and serves everything else, saying where', async () => {
  const page = await call(LEGACY, '/me?from=bookmark', { headers: { accept: 'text/html' } });
  assert.equal(page.status, 308);
  assert.equal(page.headers.get('location'), `${NEW}/me?from=bookmark`);

  const me = await call(LEGACY, '/api/me', { token: fleet.token });
  assert.equal(me.status, 200);
  assert.equal(me.headers.get('fleetwright-moved'), NEW);
  const said = await me.json();
  assert.equal(said.email, ADMIN);
  assert.equal(said.fleet?.origin, NEW, 'the fleet still hands out its old address');

  // A box on the old address still gets its socket.
  const socket = await connect(LEGACY);
  assert.equal(socket.status, 101, `the old address refused a box's socket: ${socket.status}`);
  socket.webSocket?.accept();
  socket.webSocket?.close(1000, 'done');

  // The new address: the same fleet, and nothing about a move.
  const own = await call(`bbb.${DOMAIN}`, '/api/me', { token: fleet.token });
  assert.equal(own.status, 200);
  assert.equal(own.headers.get('fleetwright-moved'), null);
  assert.equal((await own.json()).moved, undefined);
});

test('M4: after R the old address is 410 to everything, a socket included, and the new one is unaffected', async () => {
  await server.update({ workers: [{ configPath: CONFIG, vars: vars({ FLEETWRIGHT_LEGACY_MOVED: day(Date.now() - 100 * DAY) }) }] });
  const api = await call(LEGACY, '/api/me', { token: fleet.token });
  assert.equal(api.status, 410);
  assert.deepEqual(await api.json(), { ok: false, error: { code: 'moved' }, text: `This fleet moved to ${NEW}, and this address no longer answers.` });
  const page = await call(LEGACY, '/', { headers: { accept: 'text/html' } });
  assert.equal(page.status, 410);
  assert.match(await page.text(), /This fleet moved to <a href=/);
  const socket = await server.fetch(`https://${LEGACY}/host/connect?hostId=old-box`, { headers: { upgrade: 'websocket' } });
  assert.equal(socket.status, 410);
  const own = await call(`bbb.${DOMAIN}`, '/api/me', { token: fleet.token });
  assert.equal(own.status, 200);
  assert.equal((await own.json()).email, ADMIN);
});
