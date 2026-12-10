// What the tests run the relay in: the real Worker, the real `Sender`
// entrypoint and the real `RelayState` object, over storage that lives in a
// Map, with Apple, Google, Google's token endpoint, the DNS-over-HTTPS
// resolver and the senders' own hosts played by a stand-in put where `fetch`
// is. Nothing here reaches a network.

import assert from 'node:assert/strict';

import worker from '../../src/worker.js';
import { APPS, loadApps } from '../../src/apps.js';
import { mintInvite } from '../../src/invites.js';
import { canonical, kidOf, publicOf, randomB64url, relaySigningInput, sha256Hex, signP256 } from '../../src/signing.js';
import { RelayState, register as registerV1 } from '../../src/state.js';
import { Sender } from '../../src/sender.js';
import { contractsByPath } from '../../scripts/contract.mjs';

export const ORIGIN = 'https://push.test';
export const HOST = 'push.test';

/**
 * A moment while v1 is open for fleetwright: the tests of v1 behaviour run at
 * it, so they do not start failing on the day v1 closes.
 */
export const V1_OPEN = Date.UTC(2026, 11, 10, 12);
assert.ok(APPS.get('fleetwright')?.v1Until == null || V1_OPEN < Date.parse(`${APPS.get('fleetwright')?.v1Until}T00:00:00Z`),
  'fleetwright\'s v1Until is before the moment the v1 tests run at: move V1_OPEN, or retire those tests with v1');

const contractFor = contractsByPath();

/**
 * Durable Object storage as RelayState uses it: values copied in and out, as
 * the real storage serialises them, `list` in key order, and one alarm.
 */
export function memoryStorage() {
  /** @type {Map<string, any>} */
  const rows = new Map();
  /** @type {number|null} */
  let alarm = null;
  return {
    rows,
    getAlarm: async () => alarm,
    setAlarm: async (/** @type {number} */ at) => { alarm = at; },
    deleteAlarm: async () => { alarm = null; },
    get: async (/** @type {string} */ k) => structuredClone(rows.get(k)),
    put: async (/** @type {string} */ k, /** @type {any} */ v) => void rows.set(k, structuredClone(v)),
    delete: async (/** @type {string} */ k) => rows.delete(k),
    list: async (/** @type {{ prefix: string, startAfter?: string, limit: number }} */ { prefix, startAfter, limit }) => new Map(
      [...rows.keys()].filter((k) => k.startsWith(prefix) && (startAfter === undefined || k > startAfter)).sort().slice(0, limit)
        .map((k) => [k, structuredClone(rows.get(k))]),
    ),
  };
}

/** Real keys of the kinds each provider takes, made once per run. */
export const keys = await (async () => {
  const ec = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const rsa = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const pem = async (/** @type {CryptoKey} */ k) => `-----BEGIN PRIVATE KEY-----\n${Buffer.from(await crypto.subtle.exportKey('pkcs8', k)).toString('base64')}\n-----END PRIVATE KEY-----\n`;
  return { apns: { pem: await pem(ec.privateKey), publicKey: ec.publicKey }, fcm: { pem: await pem(rsa.privateKey), publicKey: rsa.publicKey } };
})();

/** The Worker's secrets for the fleetwright app, as the deploy puts them. @param {Record<string, string>} [more] */
export function credentials(more = {}) {
  return {
    FLEETWRIGHT_APNS_KEY: keys.apns.pem,
    FLEETWRIGHT_APNS_KEY_ID: 'KEYID12345',
    FLEETWRIGHT_APNS_TEAM_ID: 'TEAMID6789',
    FLEETWRIGHT_FCM_SERVICE_ACCOUNT: JSON.stringify({ client_email: 'relay@project.iam.gserviceaccount.com', private_key: keys.fcm.pem, project_id: 'fleetwright-test' }),
    ...more,
  };
}

/**
 * A relay: the Worker and its binding entrypoint over RelayState objects, one
 * per name the code asks the namespace for, as Durable Objects are. `storage`
 * is the object every HTTPS sender shares ("relay"); `objects` has the rest.
 * `calls` records every method called on any object, by its name, and
 * `breakState` makes every object unreachable from then on, as an overloaded
 * or failed Durable Object is.
 *
 * @param {Record<string, string>} [secrets] the Worker's secrets; the app's credentials unless said otherwise
 */
export function relay(secrets = credentials()) {
  /** @type {any} */
  const env = { ...secrets };
  /** @type {Map<string, { storage: ReturnType<typeof memoryStorage>, object: RelayState }>} */
  const objects = new Map();
  /** @type {Array<[string, string]>} */
  const calls = [];
  let broken = false;
  const objectFor = (/** @type {string} */ name) => {
    let o = objects.get(name);
    if (!o) {
      const storage = memoryStorage();
      o = { storage, object: new RelayState(/** @type {any} */ ({ storage }), env) };
      objects.set(name, o);
    }
    return o;
  };
  const unreachable = new Proxy({}, { get: () => async () => { throw new Error('the object is unavailable'); } });
  env.RELAY = {
    idFromName: (/** @type {string} */ name) => name,
    get: (/** @type {string} */ name) => {
      if (broken) return unreachable;
      const { object } = objectFor(name);
      return new Proxy(object, {
        get(target, prop) {
          const v = /** @type {any} */ (target)[prop];
          return typeof v === 'function' ? (/** @type {unknown[]} */ ...args) => { calls.push([name, String(prop)]); return v.apply(target, args); } : v;
        },
      });
    },
  };
  const storage = objectFor('relay').storage;
  return {
    storage,
    objects,
    calls,
    env,
    breakState() {
      broken = true;
    },
    /**
     * A call to the Worker. EVERY v2 ANSWER IS HELD TO contract/v2.json here,
     * whatever the test is about, so no v2 reply can leave the contract
     * without some test failing.
     *
     * @param {string} method @param {string} path @param {unknown} [body]
     * @param {{ bearer?: string, headers?: Record<string, string>, raw?: BodyInit, origin?: string }} [opts]
     */
    async call(method, path, body, { bearer, headers = {}, raw, origin = ORIGIN } = {}) {
      const res = await worker.fetch(new Request(`${origin}${path}`, {
        method,
        headers: { ...(body === undefined && raw === undefined ? {} : { 'content-type': 'application/json' }), ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...headers },
        ...(raw !== undefined ? { body: raw, ...(raw instanceof ReadableStream ? { duplex: 'half' } : {}) } : body === undefined ? {} : { body: JSON.stringify(body) }),
      }), env);
      const got = { status: res.status, headers: res.headers, body: /** @type {any} */ (await res.json()) };
      const route = new URL(`${origin}${path}`).pathname;
      if (route.startsWith('/v2/') && route !== '/v2/contract.json' && res.status !== 404 && res.status !== 405) {
        const v = contractFor(route);
        const validate = v.reply(route, method, res.status);
        assert.ok(validate(got.body), `${method} ${route} ${res.status} is not v2's contract: ${v.errors(validate)}`);
      }
      return got;
    },
    /**
     * A v1 sender, AS ONE ALREADY EXISTS: written into the shared object as
     * v1 registration or the import made them before v2. v1 registration is
     * closed for every app the committed apps.json has.
     *
     * @returns {Promise<{ sender: string, secret: string, bearer: string }>}
     */
    async register(app = 'fleetwright') {
      const made = /** @type {any} */ (await registerV1(/** @type {any} */ (storage), app, Date.now()));
      if (!made.ok) throw new Error(`making a v1 sender failed: ${JSON.stringify(made)}`);
      return { sender: made.sender, secret: made.secret, bearer: `${made.sender}.${made.secret}` };
    },
    /**
     * A v2 sender, registered as a coordinator does it: an invite from
     * `owner` for a new key, begun, proved, and for an `invite+domain` app
     * checked at `domain`, which `seen` (withProviders) is told to answer.
     *
     * @param {Awaited<ReturnType<typeof keyPair>>} owner
     * @param {any} seen @param {{ app?: string, domain?: string }} [opts]
     */
    async registerV2(owner, seen, { app = 'fleetwright', domain = 'fleet.example.org' } = {}) {
      const key = await keyPair();
      const policy = APPS.get(app)?.senders;
      const { invite } = await mint(owner, { app, key: key.public, ...(policy === 'invite+domain' ? { domain } : {}) });
      const begun = await this.call('POST', '/v2/senders', { app, invite, key: key.public, ...(policy === 'invite+domain' ? { domain } : {}) });
      assert.equal(begun.status, 202, JSON.stringify(begun.body));
      if (policy === 'invite+domain') serveKey(seen, domain, begun.body.challenge, key.public);
      const done = await this.call('POST', '/v2/senders/verify', await proof(key, { app, challenge: begun.body.challenge, domain: policy === 'invite+domain' ? domain : undefined, invite }));
      assert.equal(done.status, 201, JSON.stringify(done.body));
      return { sender: /** @type {string} */ (done.body.sender), key };
    },
    /**
     * A signed v2 call, as a sender makes one. `tamper` changes the request
     * after it is signed, as somebody in between would.
     *
     * @param {{ sender: string, key: { privateKey: CryptoKey } }} who
     * @param {string} method @param {string} path @param {unknown} [body]
     * @param {{ ts?: number, nonce?: string, host?: string, origin?: string, bytes?: string, signature?: string }} [opts]
     */
    async signed(who, method, path, body, opts = {}) {
      const header = await signRequest(who, method, path, opts.bytes ?? (body === undefined ? '' : JSON.stringify(body)), opts);
      const raw = opts.bytes ?? (body === undefined ? undefined : JSON.stringify(body));
      return this.call(method, path, undefined, { headers: { authorization: header, ...(raw === undefined ? {} : { 'content-type': 'application/json' }) }, ...(raw === undefined ? {} : { raw }), origin: opts.origin });
    },
    /** The binding entrypoint, as a Worker whose props name `sender` reaches it. @param {unknown} props */
    binding(props = { sender: 'fltwrt-central' }) {
      return new Sender(/** @type {any} */ ({ props }), env);
    },
  };
}

/**
 * What the stand-ins were sent, and what they answer.
 *
 * @typedef {{ apns: any[], fcm: any[], exchanges: number, refuseExchange: boolean,
 *   answers: Map<string, { status?: number, body?: unknown, drop?: boolean }>,
 *   dns: Map<string, string[]>, hosts: Map<string, (init: RequestInit) => Response|Promise<Response>>,
 *   fetched: Array<{ url: string, init: RequestInit }> }} Seen
 */

/**
 * Apple, Google and Google's token endpoint, standing where `fetch` is for
 * the length of `run`. Each records what it was sent; each answers 200
 * unless `answers` names the token, in which case it answers that, or drops
 * the connection for `{ drop: true }`. Google's token endpoint refuses while
 * `refuseExchange` is set. The resolver answers from `dns`, and a sender's
 * host from `hosts` (404 for a path it does not have), recording each
 * request in `fetched`.
 *
 * @template T
 * @param {(p: Seen) => Promise<T>} run
 * @returns {Promise<T>}
 */
export async function withProviders(run) {
  /** @type {Seen} */
  const seen = {
    apns: /** @type {any[]} */ ([]),
    fcm: /** @type {any[]} */ ([]),
    exchanges: 0,
    refuseExchange: false,
    answers: new Map(),
    /** The resolver's A and AAAA answers, by name. */
    dns: /** @type {Map<string, string[]>} */ (new Map()),
    /** Senders' hosts: `<host><path>` to what it answers. */
    hosts: /** @type {Map<string, (init: RequestInit) => Response|Promise<Response>>} */ (new Map()),
    /** Every request to a sender's host, with its options. */
    fetched: /** @type {Array<{ url: string, init: RequestInit }>} */ ([]),
  };
  const real = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (async (/** @type {string|URL|Request} */ input, /** @type {RequestInit} */ init = {}) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const body = String(init.body ?? '');
    const answer = (/** @type {string} */ token) => {
      const a = seen.answers.get(token) ?? { status: 200 };
      if (a.drop) throw new TypeError('the connection was reset');
      return new Response(a.body === undefined ? null : JSON.stringify(a.body), { status: a.status ?? 200 });
    };
    if (url.origin === 'https://oauth2.googleapis.com' && url.pathname === '/token') {
      seen.exchanges++;
      if (seen.refuseExchange) return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
      return new Response(JSON.stringify({ access_token: 'ya29.stand-in', expires_in: 3600 }), { status: 200 });
    }
    if (url.hostname === 'api.push.apple.com' || url.hostname === 'api.sandbox.push.apple.com') {
      const token = decodeURIComponent(url.pathname.replace(/^\/3\/device\//, ''));
      seen.apns.push({ url: url.toString(), host: url.hostname, path: url.pathname, token, headers: { ...(/** @type {any} */ (init.headers)) }, body });
      return answer(token);
    }
    if (url.origin === 'https://cloudflare-dns.com' && url.pathname === '/dns-query') {
      const addresses = seen.dns.get(String(url.searchParams.get('name'))) ?? [];
      const type = url.searchParams.get('type') === 'AAAA' ? 28 : 1;
      const Answer = addresses.filter((a) => a.includes(':') === (type === 28)).map((data) => ({ name: url.searchParams.get('name'), type, TTL: 60, data }));
      return Response.json({ Status: 0, Answer });
    }
    const served = seen.hosts.get(`${url.host}${url.pathname}`);
    if (served || seen.dns.has(url.hostname)) {
      seen.fetched.push({ url: url.toString(), init });
      return served ? served(init) : new Response('not here', { status: 404 });
    }
    if (url.origin === 'https://fcm.googleapis.com') {
      const sent = JSON.parse(body);
      seen.fcm.push({ url: url.toString(), headers: { ...(/** @type {any} */ (init.headers)) }, body, message: sent.message });
      return answer(sent.message.token);
    }
    throw new Error(`a test reached for the network: ${url.origin}`);
  });
  try {
    return await run(seen);
  } finally {
    globalThis.fetch = real;
  }
}

/** Every console line written during `run`, and its result. @template T @param {() => Promise<T>} run */
export async function capturingConsole(run) {
  /** @type {string[]} */
  const lines = [];
  const methods = /** @type {const} */ (['log', 'info', 'warn', 'error', 'debug']);
  const saved = methods.map((m) => console[m]);
  for (const m of methods) console[m] = (/** @type {unknown[]} */ ...args) => void lines.push(args.map(String).join(' '));
  try {
    return { result: await run(), lines };
  } finally {
    methods.forEach((m, i) => { console[m] = saved[i]; });
  }
}

/**
 * A pattern that matches `text` anywhere in a string, every metacharacter
 * escaped: `assert.doesNotMatch(line, anywhere(DOMAIN))` is exactly
 * `!line.includes(DOMAIN)`. It is written this way because CodeQL reads
 * `.includes('<a hostname>')` as a URL being sanitised by substring (its
 * js/incomplete-url-substring-sanitization), and the tests that say a host
 * is never logged or kept are the opposite of that. The dots are escaped, so
 * the pattern is not an incomplete hostname regex either.
 *
 * @param {string} text
 */
export function anywhere(text) {
  return new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
}

/** An iOS alert item, as Fleetwright's coordinator sends a sealed one. @param {string} token @param {Record<string, string>} [headers] */
export function iosItem(token, headers = {}) {
  return {
    platform: 'ios',
    token,
    apns: {
      headers: { 'apns-push-type': 'alert', 'apns-priority': '10', ...headers },
      payload: { aps: { alert: { title: 'Fleetwright', body: 'Something needs you. Open to see.' }, 'mutable-content': 1, sound: 'default' }, e: 'sealed-envelope' },
    },
  };
}

/** A Live Activity update item. @param {string} token */
export function activityItem(token) {
  return {
    platform: 'ios',
    token,
    apns: { headers: { 'apns-push-type': 'liveactivity', 'apns-priority': '5' }, payload: { aps: { timestamp: 1, event: 'update', 'content-state': { step: 2 } } } },
  };
}

/** An Android data-only item. @param {string} token */
export function androidItem(token) {
  return { platform: 'android', token, fcm: { message: { data: { e: 'sealed-envelope' }, android: { priority: 'HIGH', ttl: '3600s' } } } };
}

/** A P-256 key pair, with its public key in the 87-character form and its kid. */
export async function keyPair() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pub = publicOf(await crypto.subtle.exportKey('jwk', pair.publicKey));
  return { privateKey: pair.privateKey, public: pub, kid: /** @type {string} */ (await kidOf(pub)) };
}

/**
 * An invite from `owner`, as the mint signs one, issued now and good for 7
 * days unless said otherwise.
 *
 * @param {Awaited<ReturnType<typeof keyPair>>} owner
 * @param {{ app?: string, domain?: string, key: string, days?: number, now?: number }} what
 */
export async function mint(owner, { app = 'fleetwright', domain, key, days = 7, now = Date.now() }) {
  return mintInvite({ app, ...(domain === undefined ? {} : { domain }), key, days, now }, owner.privateKey, owner.public);
}

/**
 * An invite signed over exactly the payload given, with nothing checked: for
 * the invites the mint refuses to make (31 days, issued in the future), or
 * whose bytes are not canonical.
 *
 * @param {Awaited<ReturnType<typeof keyPair>>} owner @param {Record<string, unknown>} payload
 * @param {string} [bytes] the payload's bytes on the wire, when they are not its canonical JSON
 */
export async function forgeInvite(owner, payload, bytes = canonical(payload)) {
  const signature = await signP256(owner.privateKey, relaySigningInput('invite', payload));
  return `invite1.${Buffer.from(bytes).toString('base64url')}.${signature}`;
}

/**
 * The body of POST /v2/senders/verify: the key's proof over the registration.
 *
 * @param {{ privateKey: CryptoKey, public: string }} key
 * @param {{ app: string, challenge: string, domain?: string, invite: string, host?: string, ts?: number }} what
 */
export async function proof(key, { app, challenge, domain, invite, host = HOST, ts = Date.now() }) {
  const nonce = JSON.parse(Buffer.from(invite.split('.')[1], 'base64url').toString()).nonce;
  const text = relaySigningInput('register', { app, challenge, domain, host, invite: nonce, key: key.public, ts });
  return { challenge, ts, proof: await signP256(key.privateKey, text) };
}

/**
 * The `Authorization: Signed …` header for a request, as a sender builds it.
 *
 * @param {{ sender: string, key: { privateKey: CryptoKey } }} who
 * @param {string} method @param {string} path @param {string} bytes the body as sent
 * @param {{ ts?: number, nonce?: string, host?: string, signature?: string }} [opts]
 */
export async function signRequest(who, method, path, bytes, { ts = Date.now(), nonce = randomB64url(16), host = HOST, signature } = {}) {
  const body = await sha256Hex(new TextEncoder().encode(bytes));
  const text = relaySigningInput('request', { body, host, method, nonce, path, sender: who.sender, ts });
  return `Signed ${who.sender}.${ts}.${nonce}.${signature ?? await signP256(who.key.privateKey, text)}`;
}

/**
 * Has the stand-in host at `domain` answer the relay's check for this
 * challenge with the right document, from a public address.
 *
 * @param {any} seen @param {string} domain @param {string} challenge @param {string} key
 */
export function serveKey(seen, domain, challenge, key) {
  if (!seen.dns.has(domain)) seen.dns.set(domain, ['93.184.215.14']);
  seen.hosts.set(`${domain}/.well-known/push-apn-relay/${challenge}`, () => new Response(canonical({ challenge, key, v: 1 }), { status: 200, headers: { 'content-type': 'application/json' } }));
}

/**
 * An app put into the registry for the length of a test, checked as
 * apps.json is, and the one it replaced put back after: for the policies the
 * committed apps.json has no app of, and for a revoked key.
 *
 * @param {import('node:test').TestContext} t @param {Record<string, unknown>} entry
 */
export function withApp(t, entry) {
  const app = /** @type {any} */ (loadApps({ apps: [entry] }).get(String(entry.id)));
  const was = APPS.get(app.id);
  APPS.set(app.id, app);
  t.after(() => (was ? APPS.set(app.id, was) : APPS.delete(app.id)));
  return app;
}
