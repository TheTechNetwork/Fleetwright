// What the tests run the relay in: the real Worker, the real `Sender`
// entrypoint and the real `RelayState` object, over storage that lives in a
// Map, with Apple, Google and Google's token endpoint played by a stand-in
// put where `fetch` is. Nothing here reaches a network.

import worker from '../../src/worker.js';
import { RelayState } from '../../src/state.js';
import { Sender } from '../../src/sender.js';

export const ORIGIN = 'https://push.test';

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
     * @param {string} method @param {string} path @param {unknown} [body]
     * @param {{ bearer?: string, headers?: Record<string, string>, raw?: BodyInit }} [opts]
     */
    async call(method, path, body, { bearer, headers = {}, raw } = {}) {
      const res = await worker.fetch(new Request(`${ORIGIN}${path}`, {
        method,
        headers: { ...(body === undefined && raw === undefined ? {} : { 'content-type': 'application/json' }), ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...headers },
        ...(raw !== undefined ? { body: raw, ...(raw instanceof ReadableStream ? { duplex: 'half' } : {}) } : body === undefined ? {} : { body: JSON.stringify(body) }),
      }), env);
      return { status: res.status, headers: res.headers, body: /** @type {any} */ (await res.json()) };
    },
    /**
     * A sender the relay already has, made by the object every HTTPS sender
     * shares, as `POST /v1/senders` made one while Fleetwright's app took
     * them. Not through that route: it takes new senders only for an app
     * whose `senders` is `open`, and apps.json has none (README.md,
     * "Onboarding a sender"). Counted against the registrations cap as the
     * route's were.
     * @returns {Promise<{ sender: string, secret: string, bearer: string }>}
     */
    async register(app = 'fleetwright') {
      const made = /** @type {any} */ (await objectFor('relay').object.register(app));
      if (!made.ok) throw new Error(`registering failed: ${JSON.stringify(made)}`);
      return { sender: made.sender, secret: made.secret, bearer: `${made.sender}.${made.secret}` };
    },
    /** The binding entrypoint, as a Worker whose props name `sender` reaches it. @param {unknown} props */
    binding(props = { sender: 'fltwrt-central' }) {
      return new Sender(/** @type {any} */ ({ props }), env);
    },
  };
}

/**
 * Apple, Google and Google's token endpoint, standing where `fetch` is for
 * the length of `run`. Each records what it was sent; each answers 200
 * unless `answers` names the token, in which case it answers that, or drops
 * the connection for `{ drop: true }`. Google's token endpoint refuses while
 * `refuseExchange` is set.
 *
 * @template T
 * @param {(p: { apns: any[], fcm: any[], exchanges: number, refuseExchange: boolean, answers: Map<string, { status?: number, body?: unknown, drop?: boolean }> }) => Promise<T>} run
 * @returns {Promise<T>}
 */
export async function withProviders(run) {
  const seen = { apns: /** @type {any[]} */ ([]), fcm: /** @type {any[]} */ ([]), exchanges: 0, refuseExchange: false, answers: new Map() };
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
