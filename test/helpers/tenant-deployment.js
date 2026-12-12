// One coordinator in tenant mode, in-process: the Worker's own front door,
// the directory, a real object per fleet made on first use by its directory
// name, and the email and push bindings keeping what they are handed. People
// sign in with ID tokens from a stub issuer on loopback (stub-issuer.js), as
// they would through the Worker, and the operator does the same on `ops.`.
//
// Fleet `bbb` is the legacy one, as Eli's is: it existed before there were
// several, and is reached by the address it always had. Fleet `yumi` is made
// by the directory, as the operator makes one.
//
// Used by test/tenant-settings.test.js, test/lifecycle.test.js and
// test/operator-access.test.js.

import worker from '../../worker/src/worker.js';
import { Fleet } from '../../worker/src/fleet-do.js';
import { Tenants } from '../../worker/src/tenants-do.js';

export const AUDIENCE = 'tenant-settings-test';
export const LEGACY = 'fleet.legacy.test';
export const DOMAIN = 'fltwrt.test';
export const OPS = `ops.${DOMAIN}`;
export const TENANT_MODE = {
  FLEETWRIGHT_TENANT_DOMAIN: DOMAIN,
  FLEETWRIGHT_LEGACY_HOST: LEGACY,
  FLEETWRIGHT_LEGACY_TENANT: 'bbb',
  FLEETWRIGHT_LEGACY_OBJECT: 'fleet',
};

/**
 * The parts of DurableObjectState these objects use, over one map that lists
 * in key order as a real one does, with an alarm that can be read and
 * deleted, and the sockets a test hands it.
 */
export function state() {
  /** @type {Map<string, any>} */
  const rows = new Map();
  /** @type {any[]} */
  const sockets = [];
  /** @type {{ at: number|null }} */
  const alarm = { at: null };
  return {
    rows,
    sockets,
    alarm,
    storage: {
      get: async (/** @type {string} */ k) => rows.get(k),
      put: async (/** @type {string} */ k, /** @type {any} */ v) => void rows.set(k, structuredClone(v)),
      // One key, or a list of them, as Durable Object storage takes both.
      delete: async (/** @type {string|string[]} */ k) => (Array.isArray(k) ? k.filter((one) => rows.delete(one)).length : rows.delete(k)),
      deleteAll: async () => rows.clear(),
      // As Durable Object storage lists: by key, `start` inclusive and `end`
      // exclusive, newest first with `reverse`, at most `limit`.
      list: async (/** @type {{ prefix?: string, start?: string, end?: string, reverse?: boolean, limit?: number }} */ { prefix = '', start, end, reverse = false, limit } = {}) => {
        const keys = [...rows].filter(([k]) => k.startsWith(prefix) && (start === undefined || k >= start) && (end === undefined || k < end)).sort(([a], [b]) => (a < b ? -1 : 1));
        if (reverse) keys.reverse();
        return new Map(limit === undefined ? keys : keys.slice(0, limit));
      },
      getAlarm: async () => alarm.at,
      setAlarm: async (/** @type {number} */ at) => void (alarm.at = at),
      deleteAlarm: async () => void (alarm.at = null),
    },
    blockConcurrencyWhile: (/** @type {() => Promise<any>} */ fn) => fn(),
    getWebSockets: () => sockets,
    setAlarm: () => {},
    waitUntil: () => {},
  };
}

export const settle = () => new Promise((r) => setImmediate(r));

/**
 * @param {{ url: string, token: (email: string, audience: string) => Promise<string> }} issuer
 * @param {Record<string, unknown>} [more]  more settings and bindings
 */
export async function deployment(issuer, more = {}) {
  /** @type {any[]} */
  const mail = [];
  /** @type {any[]} */
  const pushed = [];
  /** @type {Map<string, { f: Fleet, s: ReturnType<typeof state> }>} */
  const objects = new Map();
  /** @type {any} */
  const env = {
    FLEETWRIGHT_AUTH_ISSUERS: issuer.url,
    FLEETWRIGHT_AUTH_AUDIENCES: AUDIENCE,
    FLEETWRIGHT_AUTH_ALLOW: '@env.test',
    FLEETWRIGHT_FIRST_ADMIN: 'eli@a.test',
    FLEETWRIGHT_NAME: 'the deployment’s fleet',
    FLEETWRIGHT_OPERATORS: 'op@ops.test, @everyone.test',
    FLEETWRIGHT_INVITE_FROM: 'invites@example.test',
    FLEETWRIGHT_PUSH: '1',
    EMAIL: { send: async (/** @type {any} */ m) => void mail.push(m) },
    PUSH: { push: async (/** @type {any} */ body) => (pushed.push(body), { ok: true, sent: body.items.length, dead: [] }) },
    ...TENANT_MODE,
    ...more,
  };
  const directory = new Tenants(/** @type {any} */ (state()), env);
  await settle();
  env.TENANTS = {
    idFromName: (/** @type {string} */ n) => n,
    get: () => ({ fetch: (/** @type {string} */ url, /** @type {RequestInit} */ init) => directory.fetch(new Request(url, init)) }),
  };
  /** The object of the fleet whose directory name is `name`, made now if it is not yet. @param {string} name */
  const object = async (name) => {
    if (!objects.has(name)) {
      const s = state();
      const f = new Fleet(/** @type {any} */ (s), env);
      await settle();
      objects.set(name, { f, s });
    }
    return /** @type {{ f: Fleet, s: ReturnType<typeof state> }} */ (objects.get(name));
  };
  env.FLEET = {
    idFromName: (/** @type {string} */ n) => n,
    get: (/** @type {string} */ name) => ({ fetch: async (/** @type {Request} */ req) => (await object(name)).f.fetch(req) }),
  };
  const yumi = /** @type {any} */ (await directory.create('yumi', 'yumi@b.test')).row;

  /**
   * @param {string} host @param {string} path
   * @param {{ method?: string, body?: unknown, token?: string, headers?: Record<string, string> }} [o]
   */
  const call = async (host, path, { method = 'GET', body, token, headers = {} } = {}) => {
    const res = await worker.fetch(new Request(`https://${host}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), env);
    return { status: res.status, headers: res.headers, body: /** @type {any} */ (await res.json().catch(() => null)) };
  };
  /** Sign `email` in at `host` as a phone does, and the credential it gets. @param {string} host @param {string} email */
  const signIn = async (host, email) => {
    const r = await call(host, '/api/session', { method: 'POST', body: { idToken: await issuer.token(email, AUDIENCE) } });
    return { ...r, token: r.body?.token ?? '' };
  };
  /**
   * An operator signed in on `ops.`, as the operator's page signs in: one ID
   * token for a session cookie (ops.js). The headers that carry it.
   *
   * @param {string} [email]
   */
  const asOperator = async (email = 'op@ops.test') => {
    const r = await call(OPS, '/ops/session', { method: 'POST', body: { idToken: await issuer.token(email, AUDIENCE) } });
    const set = String(r.headers.get('set-cookie') ?? '');
    // AND THE PAGE IT CAME FROM, as a browser names it on anything but a GET
    // (ops.js, fromElsewhere).
    if (r.status !== 200 || !set) return { cookie: '', origin: `https://${OPS}` };
    return { cookie: set.split(';')[0], origin: `https://${OPS}` };
  };
  return { env, directory, objects, object, yumi, mail, pushed, call, signIn, asOperator, YUMI: `yumi.${DOMAIN}` };
}
