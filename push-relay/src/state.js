// Everything the relay keeps, and the one place it is kept: a Durable Object
// class, `RelayState`, so senders and counters have one reader and one
// writer and a cap is exact. One instance, named `relay`, is shared by every
// HTTPS sender; each binding sender has one of its own, `binding:<sender>`
// (sender.js), holding only its counters, so nothing a stranger sends can
// make the central coordinator wait.
//
// WHAT IS KEPT, which is the whole design (TERMS.md):
//
//   s:<sender>     a registered sender: the app it sends for, a SHA-256 of its
//                  secret, when it was made and the day it was last used. No
//                  person, no email, no address: nothing here is linked to
//                  anybody. Forgotten after IDLE unused.
//   n:<kind>:<sender>[:<scope>], n:<kind>:app:<app>
//                  a counter for the current window, per sender, per scope,
//                  and for all of an app's HTTPS senders together. Overwritten
//                  when the window turns and deleted once it has. Never
//                  appended to, so it is not a log of when anybody was
//                  notified.
//   sweep          where the two sweeps below stopped.
//
// WHAT IS NEVER KEPT: a notification, a device token, a payload, a provider's
// answer. Delivery does not happen in here at all; the Worker in front
// (relay.js) asks this object one question per call, "may this sender spend
// this many, now", and delivers outside it.
//
// WHY A COUNT IS EXACT. Not every method here awaits only storage: proving a
// secret awaits crypto.subtle.digest, and another call may run in between,
// which is harmless, since nothing is counted yet. What has to be one step is
// `spend`, from reading a counter to writing it, and that stretch awaits
// nothing but this object's own storage. A Durable Object's input gate
// delivers no other call while a storage operation is in flight, and the
// continuation after each one runs before the next call is delivered, so no
// other call can read a counter between this one's read and its write, and
// two calls cannot both spend the last notification in a window.
// test/workerd.test.js races ten calls at a cap in workerd itself, and fails
// when anything but storage is awaited inside `spend`.
//
// Adapted from Fleetwright's src/fleet/relay/relay.js (`register`,
// `authorise`, `touch`, `forget`, `sweep`, `count`).

import { DurableObject } from 'cloudflare:workers';
import { APP_CEILING, IDLE, LIMITS, SWEEP_EVERY, SWEEP_PAGE, TOUCH_EVERY, WINDOW } from './limits.js';

/**
 * Durable Object storage, as far as this uses it.
 *
 * @typedef {object} Store
 * @property {(key: string) => Promise<any>} get
 * @property {(key: string, value: any) => Promise<void>} put
 * @property {(key: string) => Promise<unknown>} delete
 * @property {(options: { prefix: string, startAfter?: string, limit: number }) => Promise<Map<string, any>>} list  in key order
 */

/**
 * Who is asking to spend. `secret` is a registered sender over HTTPS, proved
 * here against its hash; `binding` is a sender the Worker already identified
 * from the binding's props and found in apps.json, with the caps listed there.
 *
 * @typedef {{ kind: 'secret', sender: string, secret: string }
 *   | { kind: 'binding', sender: string, caps: { push: number, activity: number } }} Auth
 */

/**
 * @typedef {{ ok: true }
 *   | { ok: false, code: 'unauthorised'|'app_mismatch' }
 *   | { ok: false, code: 'limited', kind: 'push'|'activity'|'register', cap: 'sender'|'scope'|'app'|'everybody', limit: number, resetAt: number }} Verdict
 */

/** What a sender id and its secret look like: 16 and 32 random bytes, base64url. Fleetwright's fleets have the same shape, so they import as they are. */
export const SENDER_RE = /^[A-Za-z0-9_-]{22}$/;
export const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;
export const HASH_RE = /^[0-9a-f]{64}$/;

export class RelayState extends DurableObject {
  /** @param {string} app @returns {Promise<{ ok: true, sender: string, secret: string }|Verdict>} */
  async register(app) {
    await this.#scheduled();
    return register(storeOf(this.ctx.storage), app, Date.now());
  }

  /** @param {{ auth: Auth, app: string, scope: string|null, push: number, activity: number }} ask */
  async admit(ask) {
    await this.#scheduled();
    return admit(storeOf(this.ctx.storage), ask, Date.now());
  }

  /** @param {string} sender @param {string} secret */
  async forget(sender, secret) {
    await this.#scheduled();
    return forget(storeOf(this.ctx.storage), sender, secret);
  }

  /** @param {string} app @param {Array<{ id: string, secret: string, made?: number, used?: number }>} rows */
  async importSenders(app, rows) {
    await this.#scheduled();
    return importSenders(storeOf(this.ctx.storage), app, rows, Date.now());
  }

  /**
   * THE SWEEP THAT NEEDS NOBODY. The sweeps in register and admit move a page
   * at a time and only when somebody calls, so a relay nobody used would keep
   * an idle sender for ever, and TERMS.md says it is forgotten after 180 days
   * unused without a condition. This runs every SWEEP_EVERY whether anybody
   * calls or not, sweeps the whole object, and schedules the next.
   */
  async alarm() {
    const now = Date.now();
    await sweepAll(storeOf(this.ctx.storage), now);
    await this.ctx.storage.setAlarm(now + SWEEP_EVERY);
  }

  /** Whether the alarm is known to be set, so it is asked once per object's life, not once a call. */
  #alarmSet = false;

  /** The alarm, set if it is not: the first call to a new object starts its sweeps. */
  async #scheduled() {
    if (this.#alarmSet) return;
    const storage = this.ctx.storage;
    if ((await storage.getAlarm()) === null) await storage.setAlarm(Date.now() + SWEEP_EVERY);
    this.#alarmSet = true;
  }
}

/** @param {any} storage @returns {Store} */
function storeOf(storage) {
  return {
    get: (k) => storage.get(k),
    put: (k, v) => storage.put(k, v),
    delete: (k) => storage.delete(k),
    list: (o) => storage.list(o),
  };
}

/**
 * A new sender for an app. Open to anybody for an app that allows it,
 * because there is nothing to sign in to and nobody to vouch for a stranger's
 * backend, so the cap is across everybody. The secret is returned once and
 * kept only as a hash.
 *
 * @param {Store} store @param {string} app @param {number} now
 */
export async function register(store, app, now) {
  const over = await spend(store, [{ key: 'n:register:all', kind: 'register', cap: 'everybody', max: LIMITS.register.max, n: 1 }], now);
  if (over) return over;
  await sweepSenders(store, now);
  await sweepCounters(store, now);
  const sender = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const secret = b64url(crypto.getRandomValues(new Uint8Array(32)));
  await store.put(`s:${sender}`, { app, secret: await sha256(secret), made: now, used: now });
  return /** @type {const} */ ({ ok: true, sender, secret });
}

/**
 * May this sender spend this many notifications and Live Activity updates
 * now? Proves a secret sender, holds it to its app, and counts against every
 * cap that applies: the sender's, and the scope's when one is named. Over
 * any of them and the whole call is refused and nothing is counted, so a
 * refused call costs the sender nothing.
 *
 * @param {Store} store
 * @param {{ auth: Auth, app: string, scope: string|null, push: number, activity: number }} ask
 * @param {number} now
 * @returns {Promise<Verdict>}
 */
export async function admit(store, { auth, app, scope, push, activity }, now) {
  /** @type {{ push: number, activity: number }} */
  let caps = { push: LIMITS.push.max, activity: LIMITS.activity.max };
  if (auth.kind === 'secret') {
    const record = await proven(store, auth.sender, auth.secret);
    if (!record) return { ok: false, code: 'unauthorised' };
    // A SENDER IS BOUND TO ONE APP. A secret for app X naming app Y would be
    // a stranger's backend sending with Y's credentials to whatever tokens it
    // holds; Apple refuses the topic too, but FCM has no such check.
    if (record.app !== app) return { ok: false, code: 'app_mismatch' };
    await touch(store, auth.sender, record, now);
  } else {
    caps = auth.caps;
  }
  /** @type {Spend[]} */
  const spends = [];
  for (const [kind, n] of /** @type {const} */ ([['push', push], ['activity', activity]])) {
    if (!n) continue;
    spends.push({ key: `n:${kind}:${auth.sender}`, kind, cap: 'sender', max: caps[kind], n });
    // PER SCOPE, so one tenant of a shared sender cannot spend the others'
    // allowance. The scope's cap is today's per-fleet one whoever sends.
    if (scope) spends.push({ key: `n:${kind}:${auth.sender}:${scope}`, kind, cap: 'scope', max: LIMITS[kind].max, n });
    // AND PER APP, for the senders anybody can register: all of them
    // together, counted in the same step, so many registrations are not many
    // caps. `app` cannot be a sender here: a registered sender's id is 22
    // characters, and binding senders count in objects of their own.
    if (auth.kind === 'secret') spends.push({ key: `n:${kind}:app:${app}`, kind, cap: 'app', max: APP_CEILING[kind], n });
  }
  const over = await spend(store, spends, now);
  // Only an admitted call sweeps: a refused one writes nothing, so a sender
  // looping over its cap costs the shared object reads and no writes.
  if (over) return over;
  await sweepCounters(store, now);
  return { ok: true };
}

/**
 * A sender and every counter it has, gone, when its secret is proved.
 *
 * @param {Store} store @param {string} sender @param {string} secret
 */
export async function forget(store, sender, secret) {
  if (!(await proven(store, sender, secret))) return false;
  await remove(store, sender);
  return true;
}

/**
 * The one-time import of Fleetwright's registrations (README.md, "The
 * import"): each fleet becomes a sender of the app named, under the same id
 * and the same hash, so a self-hosted coordinator keeps its secret and only
 * changes the URL. Only hashes and timestamps arrive; a sender already here
 * is left as it is.
 *
 * @param {Store} store @param {string} app
 * @param {Array<{ id: string, secret: string, made?: number, used?: number }>} rows
 * @param {number} now
 */
export async function importSenders(store, app, rows, now) {
  let imported = 0;
  let kept = 0;
  for (const row of rows) {
    if (await store.get(`s:${row.id}`)) {
      kept++;
      continue;
    }
    const made = Number.isSafeInteger(row.made) ? Number(row.made) : now;
    const used = Number.isSafeInteger(row.used) ? Number(row.used) : made;
    await store.put(`s:${row.id}`, { app, secret: row.secret, made, used });
    imported++;
  }
  return { imported, kept };
}

/**
 * The sender's record when the secret is its own, or null. Compared as
 * hashes, so the comparison takes the same time however much of a guess was
 * right.
 *
 * @param {Store} store @param {string} sender @param {string} secret
 */
async function proven(store, sender, secret) {
  if (!SENDER_RE.test(sender) || !SECRET_RE.test(secret)) return null;
  const record = await store.get(`s:${sender}`);
  if (!record?.secret) return null;
  return (await sha256(secret)) === record.secret ? record : null;
}

/**
 * Marked used today, so the sweep leaves it alone. At most one write a day,
 * not one a request.
 *
 * @param {Store} store @param {string} sender @param {any} record @param {number} now
 */
async function touch(store, sender, record, now) {
  if (now - (record.used ?? record.made ?? 0) < TOUCH_EVERY) return;
  await store.put(`s:${sender}`, { ...record, used: now });
}

/** @param {Store} store @param {string} sender */
async function remove(store, sender) {
  await store.delete(`s:${sender}`);
  for (const kind of ['push', 'activity']) {
    await store.delete(`n:${kind}:${sender}`);
    // Its scopes' counters too: listed until none are left, a page at a time.
    for (;;) {
      const page = await store.list({ prefix: `n:${kind}:${sender}:`, limit: 128 });
      for (const key of page.keys()) await store.delete(key);
      if (page.size < 128) break;
    }
  }
}

/**
 * @typedef {{ key: string, kind: 'push'|'activity'|'register', cap: 'sender'|'scope'|'app'|'everybody', max: number, n: number }} Spend
 */

/**
 * Every spend counted, or none and the first that does not fit. A counter
 * is `{ window, used }`, overwritten when the window turns, never appended.
 *
 * @param {Store} store @param {Spend[]} spends @param {number} now
 * @returns {Promise<Verdict|null>}
 */
async function spend(store, spends, now) {
  const window = now - (now % WINDOW);
  const resetAt = window + WINDOW;
  /** @type {number[]} */
  const used = [];
  for (const s of spends) {
    const was = await store.get(s.key);
    const u = was?.window === window ? Number(was.used) || 0 : 0;
    if (u + s.n > s.max) return { ok: false, code: 'limited', kind: s.kind, cap: s.cap, limit: s.max, resetAt };
    used.push(u);
  }
  for (let i = 0; i < spends.length; i++) await store.put(spends[i].key, { window, used: used[i] + spends[i].n });
  return null;
}

/**
 * The next few senders, and any unused for IDLE forgotten with their
 * counters. Run where a sender row is made, and resumed from where the last
 * pass stopped, so the senders kept never outgrow what a sweep at that pace
 * keeps up with and no request lists the whole store.
 *
 * @param {Store} store @param {number} now
 */
async function sweepSenders(store, now) {
  const cursor = (await store.get('sweep')) ?? {};
  const page = await store.list({ prefix: 's:', ...(cursor.s ? { startAfter: cursor.s } : {}), limit: SWEEP_PAGE });
  for (const [key, row] of page) {
    if (now - (row?.used ?? row?.made ?? 0) > IDLE) await remove(store, key.slice(2));
  }
  // A short page is the end of the senders: the next pass starts again.
  await moveCursor(store, 's', page.size < SWEEP_PAGE ? undefined : [...page.keys()].at(-1));
}

/**
 * The next few counters, and any whose window has passed deleted. A scope is
 * the sender's word and a new one makes a new row, so without this a sender
 * could fill storage one invented scope at a time; with it, a counter lives
 * at most a window and a sweep's lap. Run on every call that counts.
 *
 * @param {Store} store @param {number} now
 */
async function sweepCounters(store, now) {
  const cursor = (await store.get('sweep')) ?? {};
  const page = await store.list({ prefix: 'n:', ...(cursor.n ? { startAfter: cursor.n } : {}), limit: SWEEP_PAGE });
  for (const [key, row] of page) {
    if (!(now < (Number(row?.window) || 0) + WINDOW)) await store.delete(key);
  }
  await moveCursor(store, 'n', page.size < SWEEP_PAGE ? undefined : [...page.keys()].at(-1));
}

/**
 * Every idle sender and every counter whose window has passed, all of the
 * object, a page at a time: the alarm's sweep.
 *
 * @param {Store} store @param {number} now
 */
async function sweepAll(store, now) {
  for (const prefix of ['s:', 'n:']) {
    /** @type {string|undefined} */
    let after;
    for (;;) {
      const page = await store.list({ prefix, ...(after ? { startAfter: after } : {}), limit: 128 });
      for (const [key, row] of page) {
        if (prefix === 's:' && now - (row?.used ?? row?.made ?? 0) > IDLE) await remove(store, key.slice(2));
        if (prefix === 'n:' && !(now < (Number(row?.window) || 0) + WINDOW)) await store.delete(key);
      }
      if (page.size < 128) break;
      after = [...page.keys()].at(-1);
    }
  }
}

/** @param {Store} store @param {'s'|'n'} which @param {string|undefined} at */
async function moveCursor(store, which, at) {
  const cursor = { ...((await store.get('sweep')) ?? {}) };
  if (cursor[which] === at) return;
  if (at === undefined) delete cursor[which];
  else cursor[which] = at;
  if (Object.keys(cursor).length) await store.put('sweep', cursor);
  else await store.delete('sweep');
}

/** @param {string} value */
export async function sha256(value) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** @param {Uint8Array} bytes */
function b64url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
