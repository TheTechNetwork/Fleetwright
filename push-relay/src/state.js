// Everything the relay keeps, and the one place it is kept: a Durable Object
// class, `RelayState`, so senders and counters have one reader and one
// writer and a cap is exact. One instance, named `relay`, is shared by every
// HTTPS sender; each binding sender has one of its own, `binding:<sender>`
// (sender.js), holding only its counters, so nothing a stranger sends can
// make the central coordinator wait.
//
// WHAT IS KEPT, which is the whole design (TERMS.md):
//
//   s:<sender>     a registered sender: the app it sends for, when it was made
//                  and the day it was last used, and how it is proved. A v2
//                  sender (`v: 2`) is its PUBLIC key and nothing secret; a v1
//                  sender is a SHA-256 of its secret, until its app's v1Until.
//                  No person, no email, no address, no domain: nothing here is
//                  linked to anybody. Forgotten after IDLE unused.
//   p:<challenge>  a registration waiting for its proof: the app, the key, the
//                  domain the invite named, the invite's nonce and expiry.
//                  Once it finishes, also the sender it made (`done`), so a
//                  sender whose 201 was lost can ask again and get the same
//                  answer. PENDING_FOR from the challenge, either way, then
//                  swept. The only place a domain is held.
//   i:<nonce>      an invite that has been used, until it would have expired,
//                  so it is used once.
//   r:<sender>     the nonces of a v2 sender's signed requests of the last
//                  SIGNED_SKEW, and their times. Overwritten, never appended.
//   stats, v1used  how many v1 and v2 senders the last sweep counted, and the
//                  last UTC day any v1 call was admitted: GET /v2/status, so
//                  the owner can tell when v1 can close. Overwritten.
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
import { APPS, v1Retired } from './apps.js';
import { APP_CEILING, IDLE, LIMITS, PENDING_FOR, REPLAY_MAX, SIGNED_SKEW, SWEEP_EVERY, SWEEP_PAGE, TOUCH_EVERY, WINDOW } from './limits.js';
import { randomB64url, verifyP256 } from './signing.js';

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
 * Who is asking to spend. `secret` is a v1 sender over HTTPS, proved here
 * against its hash; `signed` is a v2 sender over HTTPS, proved here by its
 * signature over `text`, which the Worker built from the request
 * (worker.js, `signedCaller`); `binding` is a sender the Worker already
 * identified from the binding's props and found in apps.json, with the caps
 * listed there: its own, and its per-scope ones when it has them.
 *
 * @typedef {{ kind: 'signed', sender: string, ts: number, nonce: string, signature: string, text: string }} Signed
 * @typedef {{ kind: 'secret', sender: string, secret: string }
 *   | Signed
 *   | { kind: 'binding', sender: string, caps: import('./apps.js').BindingCaps }} Auth
 */

/**
 * `unknown_sender` is a signed request naming a sender this object has no row
 * for: forgotten, or never made. It is told apart from `unauthorised` (a row,
 * but not its signature) because a sender is right to forget its id on the
 * first and wrong to on the second, which anybody can provoke.
 *
 * @typedef {{ ok: true }
 *   | { ok: false, code: 'unauthorised'|'unknown_sender'|'app_mismatch'|'stale'|'revoked'|'replayed' }
 *   | { ok: false, code: 'limited', kind: 'push'|'activity'|'register', cap: 'sender'|'scope'|'app'|'everybody'|'invite'|'replay', limit: number, resetAt: number }} Verdict
 */

/**
 * A registration waiting for its proof, or (`done`) finished, with the
 * sender it made.
 *
 * @typedef {{ app: string, key: string, domain?: string, invite: string, inviteExpires: number, expires: number, done?: string }} Pending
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
    return forget(storeOf(this.ctx.storage), sender, secret, Date.now());
  }

  /** @param {Signed} auth */
  async forgetSigned(auth) {
    await this.#scheduled();
    return forgetSigned(storeOf(this.ctx.storage), auth, Date.now());
  }

  /** @param {Omit<Pending, 'expires'>} row */
  async begin(row) {
    await this.#scheduled();
    return begin(storeOf(this.ctx.storage), row, Date.now());
  }

  /** @param {string} challenge */
  async pending(challenge) {
    await this.#scheduled();
    return pending(storeOf(this.ctx.storage), challenge, Date.now());
  }

  /** @param {string} challenge */
  async enrol(challenge) {
    await this.#scheduled();
    return enrol(storeOf(this.ctx.storage), challenge, Date.now());
  }

  /** What GET /v2/status shows: the last sweep's counts and the last day v1 was used. */
  async status() {
    await this.#scheduled();
    const store = storeOf(this.ctx.storage);
    return { stats: (await store.get('stats')) ?? null, v1used: (await store.get('v1used')) ?? null };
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
  /** @type {{ push: number, activity: number }} */
  let scopeCaps = caps;
  if (auth.kind === 'secret') {
    const record = await proven(store, auth.sender, auth.secret);
    if (!record) return { ok: false, code: 'unauthorised' };
    // A SENDER IS BOUND TO ONE APP. A secret for app X naming app Y would be
    // a stranger's backend sending with Y's credentials to whatever tokens it
    // holds; Apple refuses the topic too, but FCM has no such check.
    if (record.app !== app) return { ok: false, code: 'app_mismatch' };
    await touch(store, auth.sender, record, now);
  } else if (auth.kind === 'signed') {
    const record = await store.get(`s:${auth.sender}`);
    if (!record) return { ok: false, code: 'unknown_sender' };
    if (record.v !== 2) return { ok: false, code: 'unauthorised' };
    if (record.app !== app) return { ok: false, code: 'app_mismatch' };
    const refused = await signedRefusal(record, auth, now);
    if (refused) return refused;
    // FROM HERE TO THE LAST WRITE, NOTHING BUT STORAGE IS AWAITED (above,
    // "Why a count is exact"): the nonce and the caps are one step, so ten
    // copies of one request admit exactly one.
    const replay = await remember(store, auth, now);
    if (replay) return replay;
    await touch(store, auth.sender, record, now);
  } else {
    caps = auth.caps;
    if (auth.caps.scope) scopeCaps = auth.caps.scope;
  }
  /** @type {Spend[]} */
  const spends = [];
  for (const [kind, n] of /** @type {const} */ ([['push', push], ['activity', activity]])) {
    if (!n) continue;
    spends.push({ key: `n:${kind}:${auth.sender}`, kind, cap: 'sender', max: caps[kind], n });
    // PER SCOPE, so one tenant of a shared sender cannot spend the others'
    // allowance. The scope's cap is LIMITS', today's per-fleet one, unless
    // the sender is a binding sender whose apps.json entry gives it a
    // `scope` of its own (apps.js, `BindingCaps`): counted in this same
    // step, beside the sender's own cap, which still holds across scopes.
    if (scope) spends.push({ key: `n:${kind}:${auth.sender}:${scope}`, kind, cap: 'scope', max: scopeCaps[kind], n });
    // AND PER APP, for the senders anybody can register: all of them
    // together, counted in the same step, so many registrations are not many
    // caps. `app` cannot be a sender here: a registered sender's id is 22
    // characters, and binding senders count in objects of their own.
    if (auth.kind !== 'binding') spends.push({ key: `n:${kind}:app:${app}`, kind, cap: 'app', max: APP_CEILING[kind], n });
  }
  const over = await spend(store, spends, now);
  // Only an admitted call sweeps: a refused one writes nothing, so a sender
  // looping over its cap costs the shared object reads and no writes (a
  // signed one has written its nonce, which is the point of it).
  if (over) return over;
  // THE LAST DAY v1 WAS USED, for the owner deciding when v1 can close
  // (GET /v2/status). A day, overwritten at most once a day.
  if (auth.kind === 'secret') {
    const day = new Date(now).toISOString().slice(0, 10);
    if ((await store.get('v1used')) !== day) await store.put('v1used', day);
  }
  await sweepCounters(store, now);
  return { ok: true };
}

/**
 * Why a v2 sender's signed request is refused before anything is counted, or
 * null: too far from now, a key the app has revoked, or a signature that does
 * not verify. The verify awaits WebCrypto, so another call may run while it
 * does; that is harmless, as hashing a secret is in `proven`, because nothing
 * has been counted or remembered yet. A request refused here records nothing,
 * so a forger cannot use up a genuine sender's nonces.
 *
 * @param {any} record the sender's row, `v: 2` @param {Signed} auth @param {number} now
 * @returns {Promise<Verdict|null>}
 */
async function signedRefusal(record, auth, now) {
  if (!Number.isSafeInteger(auth.ts) || Math.abs(now - auth.ts) > SIGNED_SKEW) return { ok: false, code: 'stale' };
  if (APPS.get(record.app)?.revokedKeys.includes(record.key)) return { ok: false, code: 'revoked' };
  if (!(await verifyP256(record.key, auth.signature, auth.text))) return { ok: false, code: 'unauthorised' };
  return null;
}

/**
 * The request's nonce, remembered, or why it cannot be: it was seen already
 * (`replayed`), or the sender has more nonces in the window than are kept.
 * Remembered BEFORE the caps are asked, so a request a cap refuses cannot be
 * sent again once the hour turns. Entries older than SIGNED_SKEW are dropped
 * on the way: a request that old is refused as stale before this is reached.
 *
 * @param {Store} store @param {Signed} auth @param {number} now
 * @returns {Promise<Verdict|null>}
 */
async function remember(store, auth, now) {
  const key = `r:${auth.sender}`;
  /** @type {Record<string, number>} */
  const was = (await store.get(key)) ?? {};
  if (Object.hasOwn(was, auth.nonce)) return { ok: false, code: 'replayed' };
  /** @type {Record<string, number>} */
  const kept = {};
  for (const [nonce, ts] of Object.entries(was)) if (Number(ts) + SIGNED_SKEW >= now) kept[nonce] = Number(ts);
  if (Object.keys(kept).length >= REPLAY_MAX) {
    const resetAt = Math.min(...Object.values(kept)) + SIGNED_SKEW;
    return { ok: false, code: 'limited', kind: 'push', cap: 'replay', limit: REPLAY_MAX, resetAt };
  }
  kept[auth.nonce] = auth.ts;
  await store.put(key, kept);
  return null;
}

/**
 * A v2 sender and every counter it has, gone, when its signed request
 * proves it. The request's nonce is checked like any other, so a captured
 * DELETE cannot be replayed against a sender registered again later.
 *
 * @param {Store} store @param {Signed} auth @param {number} now
 * @returns {Promise<Verdict>}
 */
export async function forgetSigned(store, auth, now) {
  const record = await store.get(`s:${auth.sender}`);
  if (!record) return { ok: false, code: 'unknown_sender' };
  if (record.v !== 2) return { ok: false, code: 'unauthorised' };
  const refused = await signedRefusal(record, auth, now);
  if (refused) return refused;
  const replay = await remember(store, auth, now);
  if (replay) return replay;
  await remove(store, auth.sender);
  return { ok: true };
}

/**
 * A registration started: the owner's invite has been checked by the Worker
 * (relay.js, `beginSender`), and here it is checked unused, the invite's own
 * cap is spent, and a challenge is issued that the sender's proof (and, for an
 * `invite+domain` app, the domain's answer) must cover. The invite is NOT
 * marked used yet: that is `enrol`, so a failed domain check does not burn it.
 *
 * PER INVITE, NOT ACROSS EVERYBODY. Nothing here proves possession of the key:
 * the invite is printed in a public Actions run and the key is public, so
 * anybody can replay this. What a replay may spend is therefore that one
 * invite's few registrations an hour, which also bounds the pending rows one
 * invite can make. The cap across everybody is spent in `enrol`, which only
 * the key's holder reaches.
 *
 * @param {Store} store @param {Omit<Pending, 'expires'>} row @param {number} now
 * @returns {Promise<{ ok: true, challenge: string, expiresAt: number } | { ok: false, code: 'invite_used' } | Verdict>}
 */
export async function begin(store, row, now) {
  if (await store.get(`i:${row.invite}`)) return { ok: false, code: 'invite_used' };
  const over = await spend(store, [{ key: `n:register:invite:${row.invite}`, kind: 'register', cap: 'invite', max: LIMITS.registerInvite.max, n: 1 }], now);
  if (over) return over;
  await sweepSenders(store, now);
  await sweepCounters(store, now);
  const challenge = randomB64url(32);
  const expires = now + PENDING_FOR;
  /** @type {Pending} */
  const kept = { app: row.app, key: row.key, ...(row.domain === undefined ? {} : { domain: row.domain }), invite: row.invite, inviteExpires: row.inviteExpires, expires };
  await store.put(`p:${challenge}`, kept);
  return { ok: true, challenge, expiresAt: expires };
}

/**
 * The registration waiting on this challenge, or null when there is none or
 * it has expired.
 *
 * @param {Store} store @param {string} challenge @param {number} now
 * @returns {Promise<Pending|null>}
 */
export async function pending(store, challenge, now) {
  const row = await store.get(`p:${challenge}`);
  return row && now < row.expires ? row : null;
}

/**
 * The registration finished, IN ONE STORAGE-ONLY STEP: the challenge still
 * pending, the invite still current and unused, the cap across everybody
 * spent, then the invite marked used, the sender written and the challenge
 * marked done with it. Two proofs racing for one invite (two challenges begun
 * from it) make one sender. The Worker has already checked the proof and the
 * domain; this only commits.
 *
 * THE SAME ANSWER TWICE. A sender whose 201 was lost on the way asks again
 * with the same challenge and a fresh proof, and gets the sender it already
 * has: nothing is spent or written again. Without this it would be stranded,
 * its challenge gone and its invite used. The marked row is kept only until
 * the challenge would have expired, and a sender forgotten since is not
 * answered for.
 *
 * @param {Store} store @param {string} challenge @param {number} now
 * @returns {Promise<{ ok: true, sender: string } | { ok: false, code: 'challenge_unknown'|'invite_used'|'invite_expired' } | Verdict>}
 */
export async function enrol(store, challenge, now) {
  const row = await pending(store, challenge, now);
  if (!row) return { ok: false, code: 'challenge_unknown' };
  if (row.done) return (await store.get(`s:${row.done}`)) ? { ok: true, sender: row.done } : { ok: false, code: 'challenge_unknown' };
  // The invite was current when the registration began; it may have expired
  // in the ten minutes since, and an expired invite registers nobody.
  if (!(now < row.inviteExpires)) return { ok: false, code: 'invite_expired' };
  if (await store.get(`i:${row.invite}`)) return { ok: false, code: 'invite_used' };
  const over = await spend(store, [{ key: 'n:register:all', kind: 'register', cap: 'everybody', max: LIMITS.register.max, n: 1 }], now);
  if (over) return over;
  await store.put(`i:${row.invite}`, { expires: row.inviteExpires });
  const sender = randomB64url(16);
  await store.put(`s:${sender}`, { v: 2, app: row.app, key: row.key, made: now, used: now });
  await store.put(`p:${challenge}`, { ...row, done: sender });
  return { ok: true, sender };
}

/**
 * A v1 sender and every counter it has, gone, when its secret is proved.
 * After its app's v1Until it is `retired` instead, and the sweep deletes it.
 *
 * @param {Store} store @param {string} sender @param {string} secret @param {number} now
 * @returns {Promise<'forgotten'|'unauthorised'|'retired'>}
 */
export async function forget(store, sender, secret, now) {
  const record = await proven(store, sender, secret);
  if (!record) return 'unauthorised';
  const app = APPS.get(record.app);
  if (app && v1Retired(app, now)) return 'retired';
  await remove(store, sender);
  return 'forgotten';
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
  await store.delete(`r:${sender}`);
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
 * @typedef {{ key: string, kind: 'push'|'activity'|'register', cap: 'sender'|'scope'|'app'|'everybody'|'invite', max: number, n: number }} Spend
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
    if (senderGone(row, now)) await remove(store, key.slice(2));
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
 * Whether a sender row is to be forgotten: unused for IDLE, or a v1 sender
 * whose app's v1 is retired, which takes its secret's hash with it.
 *
 * @param {any} row @param {number} now
 */
function senderGone(row, now) {
  if (now - (row?.used ?? row?.made ?? 0) > IDLE) return true;
  const app = row?.v === 2 ? undefined : APPS.get(row?.app);
  return app !== undefined && v1Retired(app, now);
}

/**
 * Every row of the object whose time is up, a page at a time: the alarm's
 * sweep. Idle and retired senders, counters whose window has passed, used
 * invites past their expiry, registrations past theirs, and nonces older than
 * SIGNED_SKEW. Then the senders left are counted, v1 and v2, for
 * GET /v2/status: two numbers and a time, overwritten.
 *
 * @param {Store} store @param {number} now
 */
async function sweepAll(store, now) {
  const counted = { v1: 0, v2: 0 };
  for (const prefix of ['s:', 'n:', 'i:', 'p:', 'r:']) {
    /** @type {string|undefined} */
    let after;
    for (;;) {
      const page = await store.list({ prefix, ...(after ? { startAfter: after } : {}), limit: 128 });
      for (const [key, row] of page) {
        if (prefix === 's:') {
          if (senderGone(row, now)) await remove(store, key.slice(2));
          else counted[row?.v === 2 ? 'v2' : 'v1']++;
        }
        if (prefix === 'n:' && !(now < (Number(row?.window) || 0) + WINDOW)) await store.delete(key);
        if ((prefix === 'i:' || prefix === 'p:') && !(now < Number(row?.expires))) await store.delete(key);
        if (prefix === 'r:' && !Object.values(row ?? {}).some((ts) => Number(ts) + SIGNED_SKEW >= now)) await store.delete(key);
      }
      if (page.size < 128) break;
      after = [...page.keys()].at(-1);
    }
  }
  await store.put('stats', { ...counted, at: now });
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
