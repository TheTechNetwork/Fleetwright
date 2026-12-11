// There is no admin token (decided 2026-12-10). Signing in is the only way in.
//
// FLEETWRIGHT_API_TOKEN was a shared break-glass admin: compared in worker.js,
// and then treated as admin inside the Durable Object, where a request with no
// client WAS an admin. It is gone from both. A coordinator that still holds the
// secret ignores it, because Cloudflare never deletes a secret on its own and a
// removal that a leftover value can undo is not a removal (SEC-CRED-4).
//
// THE OLD HAZARD STAYS PINNED. `timingSafeEqual('', '')` is TRUE, so a request
// with no Authorization header once compared '' against '' and, without an
// explicit emptiness check, was admitted AS ADMIN. There is no comparison left
// to get wrong, and the tests below that a bare request is refused stay here so
// that putting one back fails.

import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../worker/src/worker.js';
import { Fleet } from '../worker/src/fleet-do.js';

/** The parts of DurableObjectState the routes below touch. */
function fakeState() {
  /** @type {Map<string, any>} */
  const storage = new Map();
  return {
    storage: {
      get: async (/** @type {string} */ k) => storage.get(k),
      put: async (/** @type {string} */ k, /** @type {any} */ v) => { storage.set(k, JSON.parse(JSON.stringify(v))); },
    },
    blockConcurrencyWhile: (/** @type {() => Promise<any>} */ fn) => fn(),
    getWebSockets: () => [],
    getTags: undefined,
    setAlarm: () => {},
  };
}

/** A Durable Object binding that screams if a request reaches it. */
const noFleet = {
  idFromName() { throw new Error('the Durable Object was reached without a credential'); },
  get() { throw new Error('the Durable Object was reached without a credential'); },
};

/** Sign-in configured, which is the one way into a coordinator. */
const SIGNIN = {
  FLEETWRIGHT_AUTH_ISSUERS: 'https://accounts.google.com',
  FLEETWRIGHT_AUTH_AUDIENCES: 'network.thetech.fleetwright',
};

/** The value a deployment set as its admin token, still sitting in its secrets. */
const LEFTOVER = 'a-leftover-admin-token-16ch';

/** @param {string} path */
const call = (path, env = {}, headers = {}) =>
  worker.fetch(new Request(`https://fleet.example${path}`, { headers }), /** @type {any} */ ({ FLEET: noFleet, ...env }));

/**
 * The Worker in front of a real Durable Object, so a request the gates let
 * through has something to answer it.
 * @param {Record<string, string>} env
 */
function deployed(env) {
  const object = new Fleet(/** @type {any} */ (fakeState()), env);
  const binding = { idFromName: () => 'fleet', get: () => object };
  /** @param {string} path @param {string} [method] @param {unknown} [body] @param {Record<string, string>} [headers] */
  const send = (path, method = 'GET', body = null, headers = {}) =>
    worker.fetch(
      new Request(`https://fleet.example${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...headers },
        body: body === null ? undefined : JSON.stringify(body),
      }),
      /** @type {any} */ ({ ...env, FLEET: binding }),
    );
  return { object, send };
}

test('the old admin token, still set as a secret, is refused on every route that took it', async () => {
  // THE ONE THAT MATTERS. A deployment that updated and did not delete the
  // secret holds a value somebody may still have in a shell history. It must
  // open nothing: not the fleet, not a pin, not an intent, not MCP.
  const { object, send } = deployed({ ...SIGNIN, FLEETWRIGHT_API_TOKEN: LEFTOVER });
  const as = { authorization: `Bearer ${LEFTOVER}` };
  for (const [path, method, body] of /** @type {const} */ ([
    ['/api/hosts', 'GET', null],
    ['/api/enroll', 'POST', { label: 'a box' }],
    ['/api/intent', 'POST', { verb: 'status', params: {} }],
    ['/mcp', 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/list' }],
  ])) {
    const res = await send(path, method, body, as);
    assert.equal(res.status, 401, `${method} ${path} answered ${res.status} to the retired admin token`);
  }
  // And the query form, which a Shortcut uses and which is read by the same
  // function as the header.
  assert.equal((await send(`/api/hosts?token=${LEFTOVER}`)).status, 401, 'the retired token was admitted as ?token=');
  assert.equal(object.core.enrollment.outstanding().length, 0, 'a pin was minted on the retired token');
});

test('a request that reaches the object with no client is nobody, not the admin', async () => {
  // Inside the object a missing client WAS the admin, because the only such
  // request worker.js let through to these routes carried the admin token. It
  // is refused at the object as well as in front of it, so a route forwarded
  // without a credential by mistake is a 401 and not the fleet.
  const object = new Fleet(/** @type {any} */ (fakeState()), { ...SIGNIN });
  /** @param {string} path @param {string} method @param {unknown} [body] */
  const bare = (path, method, body) =>
    object.fetch(new Request(`https://fleet.example${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
  for (const [path, method, body] of /** @type {const} */ ([
    ['/api/hosts', 'GET', undefined],
    ['/api/me', 'GET', undefined],
    ['/api/enroll', 'POST', { label: 'a box' }],
    ['/api/invites', 'POST', { email: 'someone@example.test' }],
    ['/api/hosts/somebody-s-box', 'DELETE', undefined],
    ['/api/intent', 'POST', { verb: 'status', params: {} }],
  ])) {
    const res = await bare(path, method, body);
    assert.equal(res.status, 401, `${method} ${path} answered ${res.status} with no client at all`);
  }
  assert.equal(object.core.enrollment.outstanding().length, 0, 'a pin was minted for nobody');
  assert.equal(object.core.invites.has('someone@example.test'), false, 'somebody was invited by nobody');
});

test('no credential is refused in front of the object, and so is an empty one', async () => {
  // The header absent, and present and empty, are different paths through
  // credentialFrom and must end in the same refusal.
  for (const header of [null, '', 'Bearer ', 'Bearer']) {
    const res = await call('/api/hosts', SIGNIN, header === null ? {} : { authorization: header });
    assert.equal(res.status, 401, `${JSON.stringify(header)} was let through`);
    assert.equal(/** @type {any} */ (await res.json()).error.code, 'unauthorised');
  }
});

test('a coordinator with sign-in configured runs', async () => {
  const res = await call('/healthz', SIGNIN);
  assert.equal(res.status, 200);
  assert.equal(/** @type {any} */ (await res.json()).ok, true);
});

test('without sign-in the coordinator refuses everything, an admin token included, and names sign-in only', async () => {
  // A token alone used to be a way in. It is not, so a coordinator with an
  // admin token and no issuer or audience has no way in at all, and says so
  // rather than failing one 401 at a time.
  for (const env of [{}, { FLEETWRIGHT_API_TOKEN: LEFTOVER }]) {
    const res = await call('/api/hosts', env, { authorization: `Bearer ${LEFTOVER}` });
    assert.equal(res.status, 503, `${JSON.stringify(env)} was treated as a way in`);
    const body = /** @type {any} */ (await res.json());
    assert.equal(body.error.code, 'not_configured');
    assert.match(body.text, /FLEETWRIGHT_AUTH_ISSUERS/);
    assert.match(body.text, /FLEETWRIGHT_AUTH_AUDIENCES/);
    assert.match(body.text, /FLEETWRIGHT_FIRST_ADMIN/);
    assert.doesNotMatch(body.text, /API_TOKEN|break-glass/i, 'the refusal still offers the admin token as a way in');
    // And says hosts need none of it, because that is the question somebody
    // asks next.
    assert.match(body.text, /Hosts need none of these/);
  }
});

test('half a sign-in configuration is not a sign-in configuration', async () => {
  // An issuer with no audience verifies nothing, so it must not count as a way
  // in — otherwise the 503 stops firing for a fleet nobody can reach.
  for (const half of [
    { FLEETWRIGHT_AUTH_ISSUERS: 'https://accounts.google.com' },
    { FLEETWRIGHT_AUTH_AUDIENCES: 'network.thetech.fleetwright' },
    { FLEETWRIGHT_AUTH_ISSUERS: '  ', FLEETWRIGHT_AUTH_AUDIENCES: 'x' },
  ]) {
    const res = await call('/api/hosts', half);
    assert.equal(res.status, 503, `${JSON.stringify(half)} was treated as configured`);
  }
});

test('a token under a name from before the rename is never an admin token either', async () => {
  // A coordinator deployed before the rename holds AGENT_FLEET_API_TOKEN beside
  // FLEETWRIGHT_API_TOKEN, and the Worker once read the old name whenever the
  // new one was missing or empty, which brought back the token it replaced.
  // Under any name, with sign-in or without, it is not a way in (SEC-CRED-4).
  const old = 'a-superseded-token-16ch';
  for (const [label, env, refused] of /** @type {const} */ ([
    ['deleted, with sign-in', { ...SIGNIN, AGENT_FLEET_API_TOKEN: old }, 401],
    ['blank, with sign-in', { ...SIGNIN, FLEETWRIGHT_API_TOKEN: '', AGENT_FLEET_API_TOKEN: old }, 401],
    ['deleted, agent-hub prefix', { ...SIGNIN, AGENT_HUB_API_TOKEN: old }, 401],
    ['blank, no sign-in', { FLEETWRIGHT_API_TOKEN: '', AGENT_FLEET_API_TOKEN: old }, 503],
  ])) {
    const res = await call('/api/hosts', env, { authorization: `Bearer ${old}` });
    assert.equal(res.status, refused, `a token under an old name was let in (${label})`);
  }
});

test('the workerd suite and the container smoke reach their admin by signing in', async () => {
  // They are the two places the Worker runs in its own runtime, and both
  // reached an admin by presenting the token. That proved the token worked
  // and nothing about the way people actually get in. Each now signs in as
  // the address it names the first admin, through a stub issuer, and neither
  // names the token at all: a copy left behind would be one that still works
  // somewhere.
  const { readFile } = await import('node:fs/promises');
  for (const file of ['worker/test/live.test.js', 'scripts/container-smoke.sh']) {
    const src = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.equal(src.includes('FLEETWRIGHT_API_TOKEN'), false, `${file} still names the admin token`);
    assert.match(src, /FLEETWRIGHT_FIRST_ADMIN/, `${file} names no first admin`);
    assert.match(src, /\/api\/session|signIn\(/, `${file} never signs anybody in`);
  }
});
