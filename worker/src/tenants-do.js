// The directory of fleets: one Durable Object, one row a fleet.
//
// A coordinator that holds more than one fleet keeps each in its own object
// (CONTRACT-T §3.2): a fleet's hosts, people, sessions and settings are a
// separate store, not rows filtered by a key, so code that forgets which
// fleet it is in reaches an empty object rather than somebody else's. This is
// the one place that says which object a fleet is. The Worker asks it by
// slug, caches the answer for a minute, and names the object after the row's
// `doName`, never after anything in the request.
//
// THE ROW, NOT THE NAME, IS THE FLEET. A new fleet's object is named after a
// random id (`tenant:<id>`), so a rename never moves data. Eli's fleet is the
// exception that proves the rule: its object has been `fleet` since before
// there was a directory, and its row says so, so the same object serves it
// whichever address it arrives by. That name exists as data in the row and in
// FLEETWRIGHT_LEGACY_OBJECT, and as a literal only in the Worker's
// singleFleet(), which is single mode (test/tenants.test.js holds that).
//
// NO ROUTE REACHES THIS OBJECT. The Worker never forwards a request here; it
// asks over the stub, on paths that exist only between the two. Making a fleet
// is the operator's, from `ops.<domain>` (worker/src/ops.js, POST
// /ops/tenants), which asks `create` here. The operator's list of fleets
// (worker/src/ops.js) is read from here, and only from here: counts and
// times each fleet's object reports, never anything from inside a fleet.
// And the decision model's spend for every fleet together is summed here, so
// DECIDE_NEURONS_PER_DAY stays what the deployment pays for in a day.

import { tenantMode, slugRefusal, newFleetId } from '../../src/fleet/coordinator/tenants.js';
import { SpentTokens } from '../../src/fleet/coordinator/spent-tokens.js';
import { decideBudget } from '../../src/fleet/coordinator/decide.js';
import { MAX_OPERATOR_SESSIONS } from '../../src/fleet/coordinator/operator.js';

/** @typedef {import('../../src/fleet/coordinator/tenants.js').TenantRow} TenantRow */

/** One row a fleet, under its slug. A deleted fleet's row stays, so its slug is never given to anybody else. */
const ROW = 'row:';

/** What a fleet's status may be. A deleted one is a tombstone and stays one. */
const STATUSES = new Set(['active', 'suspended', 'deleted']);

/**
 * What a fleet's object last said about itself: how many machines and phones
 * it has, and when it was last asked anything. Counts and a time, never a
 * name, an address or anything a fleet holds: this is what the operator's
 * list shows (CONTRACT-T §4.1), and the operator never opens a fleet's object
 * to find it out. One row a fleet, beside its directory row, so the row that
 * says which object is a fleet's is never rewritten for a count.
 */
const SEEN = 'seen:';

/**
 * The day's spend on the decision model by every fleet together, under one
 * key: `{ day, neurons }`, a new day starting from nothing.
 */
const DECIDE = 'decide';

/**
 * The operator's ID tokens that have been used, as hashes, each until the
 * token itself would have expired (spendOperatorToken).
 */
const OPSPENT = 'opspent';
/** The Apple notifications already acted on, by the hash of their `jti` (apple-notify.js). */
const APPLESPENT = 'appleSpent';

/**
 * An operator's session on `ops.<domain>` (Eli's decision 1): one row each,
 * under the SHA-256 of the cookie that carries it, never the cookie, with the
 * operator's address and when it ends (operatorSession).
 */
const OPSESSION = 'opsession:';

/** 'YYYY-MM-DD' in UTC, the day Cloudflare's free allowance resets on. */
const utcDay = (/** @type {number} */ t) => new Date(t).toISOString().slice(0, 10);

/** A count a fleet reports, or null for anything that is not one. @param {unknown} n */
const count = (n) => (Number.isSafeInteger(n) && /** @type {number} */ (n) >= 0 ? /** @type {number} */ (n) : null);

/** The most addresses, or organizations, one fleet's report is kept with. */
const MAX_REPORTED = 64;

/** Addresses a fleet reports, lower case, at most MAX_REPORTED. @param {unknown} list */
const addresses = (list) => (Array.isArray(list) ? list : [])
  .map((e) => String(e ?? '').trim().toLowerCase())
  .filter((e) => /^[^@\s]{1,64}@[^@\s]{1,255}$/.test(e))
  .slice(0, MAX_REPORTED);

/**
 * What a fleet says of its standing, for the operator's list (CONTRACT-T
 * §4.1, decisions 3 and 4): a deletion scheduled and the admins who confirmed
 * it, an admin asking for one, and the GitHub organizations it mints into.
 * Each checked as if a stranger wrote it; anything else is dropped.
 *
 * @param {any} seen
 */
function standing(seen) {
  const purgeAt = count(seen?.deleting?.purgeAt);
  const asked = count(seen?.deletionRequested?.at);
  const until = count(seen?.access?.until);
  const level = seen?.access?.level;
  return {
    // Operator access while it is on: the level and until when, and nothing
    // of who turned it on, which is the fleet's own record's to say. Off is
    // `{ on: false }`, said by the fleet; null is a fleet that has not said,
    // which the list shows as not known rather than as off.
    access: until && (level === 'look' || level === 'fix') ? { on: true, level, until } : seen?.access?.on === false ? { on: false } : null,
    deleting: purgeAt ? { purgeAt, confirmedBy: addresses(seen.deleting.confirmedBy) } : null,
    deletionRequested: asked ? { at: asked } : null,
    // A DELETED FLEET THE MINTER HAS NOT FORGOTTEN: how many times it
    // refused, since when, and when it is asked again (fleet-do.js
    // #finishPurge). `false` once its tombstone said the minter confirmed;
    // null where nothing was said, which is every other fleet and a deleted
    // one whose tombstone has not reported yet: not known, never "done".
    minterOwed: seen?.minterOwed === false ? false
      : count(seen?.minterOwed?.since) ? { tries: count(seen.minterOwed.tries) ?? 0, since: count(seen.minterOwed.since), next: count(seen.minterOwed.next) } : null,
    owners: Array.isArray(seen?.owners)
      ? seen.owners.map(String).filter((/** @type {string} */ o) => /^[a-z0-9](?:-?[a-z0-9]){0,38}$/.test(o)).slice(0, MAX_REPORTED)
      : null,
  };
}

export class Tenants {
  /**
   * @param {DurableObjectState} state
   * @param {Record<string, any>} env
   */
  constructor(state, env) {
    this.state = state;
    this.env = env;
    // The legacy fleet's row before anything is asked: every deploy rebuilds
    // this object, so a deployment that has just been given its legacy host
    // has the row by the time the first request for it arrives.
    state.blockConcurrencyWhile(() => this.#seed());
  }

  /**
   * THE LEGACY FLEET'S ROW, made once. Idempotent: an existing row is the
   * authority and is never rewritten, so its id (which the fleet's object has
   * stored as its own) cannot change under it, whatever the settings later say.
   */
  async #seed() {
    const legacy = tenantMode(this.env)?.legacy;
    if (!legacy) return;
    if (await this.state.storage.get(ROW + legacy.slug)) return;
    /** @type {TenantRow} */
    const row = {
      slug: legacy.slug,
      id: newFleetId(),
      doName: legacy.object,
      status: 'active',
      createdAt: Date.now(),
      canonicalOrigin: `https://${legacy.host}`,
      legacyHosts: [legacy.host],
    };
    await this.state.storage.put(ROW + legacy.slug, row);
  }

  /**
   * @param {string} slug
   * @returns {Promise<TenantRow|null>}
   */
  async get(slug) {
    return (await this.state.storage.get(ROW + String(slug))) ?? null;
  }

  /**
   * A new fleet, and who its first admin is. Only that address's verified
   * sign-in is made admin there, and it is allowed to sign in by being named
   * (CONTRACT-T §3.9, §6).
   *
   * @param {string} slug @param {string} firstAdmin
   * @returns {Promise<{ ok: true, row: TenantRow, again?: boolean } | { ok: false, code: string, text: string }>}
   */
  async create(slug, firstAdmin) {
    const mode = tenantMode(this.env);
    if (!mode) return { ok: false, code: 'not_tenant_mode', text: 'This deployment holds one fleet. Set FLEETWRIGHT_TENANT_DOMAIN to hold more.' };
    const why = slugRefusal(slug);
    if (why) return { ok: false, code: 'bad_slug', text: why };
    const admin = String(firstAdmin ?? '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+$/.test(admin)) return { ok: false, code: 'bad_admin', text: 'Name the first admin by the address they will sign in with.' };
    // A slug once used is never reused, deleted or not: a box or a phone
    // that still knows the old fleet's address must not reach a new one.
    // EXCEPT BY ASKING AGAIN FOR THE SAME FLEET: the same name, the same
    // first admin, still active. That is the operator finishing a fleet whose
    // making left a step undone (fleet-do.js #opsInit), and it changes no row.
    const had = /** @type {TenantRow|null} */ (await this.get(slug));
    if (had) {
      if (had.status === 'active' && had.firstAdmin === admin) return { ok: true, row: had, again: true };
      // THE SAME FLEET, SUSPENDED: not somebody else's name, but this one,
      // which is finished once it is resumed.
      if (had.status === 'suspended' && had.firstAdmin === admin) {
        return { ok: false, code: 'suspended', text: `"${slug}" is this fleet, and it is suspended. Lift the suspension first, then make it again to finish it.` };
      }
      return { ok: false, code: 'taken', text: `"${slug}" is taken.` };
    }
    const id = newFleetId();
    /** @type {TenantRow} */
    const row = {
      slug,
      id,
      doName: `tenant:${id}`,
      status: 'active',
      createdAt: Date.now(),
      canonicalOrigin: `https://${slug}.${mode.domain}`,
      legacyHosts: [],
      firstAdmin: admin,
    };
    await this.state.storage.put(ROW + slug, row);
    return { ok: true, row };
  }

  /**
   * @param {string} slug @param {string} status
   * @returns {Promise<{ ok: true, row: TenantRow } | { ok: false, code: string, text: string }>}
   */
  async setStatus(slug, status) {
    if (!STATUSES.has(status)) return { ok: false, code: 'bad_status', text: 'A fleet is active, suspended or deleted.' };
    const row = await this.get(slug);
    if (!row) return { ok: false, code: 'unknown', text: `There is no fleet "${slug}".` };
    if (row.status === 'deleted') return { ok: false, code: 'deleted', text: `"${slug}" was deleted, and stays deleted.` };
    const next = { ...row, status: /** @type {TenantRow['status']} */ (status) };
    await this.state.storage.put(ROW + slug, next);
    return { ok: true, row: next };
  }

  /**
   * Every fleet, as the operator may see it (CONTRACT-T §4.1): its slug, its
   * status, when it was made, when it was last asked anything and how many
   * machines and phones it has. Nothing else in the row (its id, its object,
   * its first admin) and nothing from inside the fleet: what is not here is
   * what the operator may not know without the fleet's say.
   *
   * And what each fleet said of its standing (`standing`): a deletion
   * scheduled and who confirmed it, an admin asking for one, and the GitHub
   * organizations it mints into, which the operator may see and not set.
   * Null for each until the fleet has said, which is unknown and never none.
   *
   * @returns {Promise<Array<{ slug: string, status: string, createdAt: number, lastActivity: number|null, hosts: number|null, devices: number|null,
   *   legacy: boolean, access: { on: true, level: string, until: number }|{ on: false }|null, deleting: { purgeAt: number, confirmedBy: string[] }|null, deletionRequested: { at: number }|null, owners: string[]|null }>>}
   */
  async list() {
    const rows = /** @type {Map<string, TenantRow>} */ (await this.state.storage.list({ prefix: ROW }));
    const seen = /** @type {Map<string, any>} */ (await this.state.storage.list({ prefix: SEEN }));
    const out = [];
    // THE LEGACY FLEET, said as such, so the operator's page offers it
    // nothing that is refused for it (a deletion, its organizations).
    const legacySlug = tenantMode(this.env)?.legacy?.slug ?? null;
    for (const [key, row] of rows) {
      if (!key.startsWith(ROW)) continue;
      const s = seen.get(SEEN + row.slug);
      out.push({
        slug: row.slug,
        status: row.status,
        legacy: row.slug === legacySlug,
        createdAt: row.createdAt,
        // Null is cannot tell (a fleet that has not reported since this was
        // built), never none.
        lastActivity: count(s?.at),
        hosts: count(s?.hosts),
        devices: count(s?.devices),
        ...standing(s),
      });
    }
    return out.sort((a, b) => a.slug.localeCompare(b.slug));
  }

  /**
   * A fleet's object saying how many machines and phones it has, and its
   * standing (`standing`). Only those are kept, whatever else arrives; a slug
   * with no row is nobody's.
   *
   * @param {string} slug @param {{ hosts?: unknown, devices?: unknown }} seen
   */
  async seen(slug, seen) {
    if (!(await this.get(slug))) return { ok: false, code: 'unknown', text: `There is no fleet "${slug}".` };
    // A TOMBSTONE'S REPORT is not activity: the time it was last heard from
    // stays the time it last answered anybody.
    const at = /** @type {any} */ (seen)?.tomb === true ? count((/** @type {any} */ (await this.state.storage.get(SEEN + slug)))?.at) : Date.now();
    await this.state.storage.put(SEEN + slug, { at, hosts: count(seen?.hosts), devices: count(seen?.devices), ...standing(seen) });
    return { ok: true };
  }

  /**
   * Spend `neurons` of the day's decision-model budget for every fleet
   * together, when it fits under DECIDE_NEURONS_PER_DAY (src/fleet/coordinator/
   * decide.js, Ceiling). Read here, from the deployment's own settings, never
   * from the fleet that asks. A negative amount is a call that cost less than
   * it was charged, given back.
   *
   * ON THE DAY IT IS FOR. `day` is the UTC day the fleet charged the call
   * on; a correction that arrives once that day is over is about money
   * already spent and changes nothing, rather than coming out of the new
   * day's sum: a refund that crossed midnight used to be taken off the new
   * day, giving it room it never had, and a late correction upward spent
   * today's allowance on yesterday's call. Without a day, today.
   *
   * @param {unknown} neurons @param {unknown} [forDay]
   * @returns {Promise<{ ok: true, admitted: boolean, spent: number, ceiling: number } | { ok: false, code: string, text: string }>}
   */
  async decide(neurons, forDay) {
    if (typeof neurons !== 'number' || !Number.isFinite(neurons)) return { ok: false, code: 'bad_params', text: 'Neurons are a number.' };
    const ceiling = decideBudget(this.env.DECIDE_NEURONS_PER_DAY);
    const day = utcDay(Date.now());
    /** @type {{ day: string, neurons: number }|undefined} */
    const kept = await this.state.storage.get(DECIDE);
    const spent = kept?.day === day && Number.isFinite(kept.neurons) ? kept.neurons : 0;
    if (forDay !== undefined && forDay !== day) return { ok: true, admitted: neurons <= 0, spent, ceiling };
    if (neurons > 0 && spent + neurons > ceiling) return { ok: true, admitted: false, spent, ceiling };
    const now = Math.max(0, spent + neurons);
    await this.state.storage.put(DECIDE, { day, neurons: now });
    return { ok: true, admitted: true, spent: now, ceiling };
  }

  /**
   * AN OPERATOR'S SIGN-IN IS GOOD FOR ONE REQUEST. The control plane issues
   * nothing for it (ops.js): the ID token from Apple or Google is presented
   * with each request, and until this was kept, one captured anywhere along
   * the way was the operator for the rest of its hour, able to name a
   * recovery admin for any fleet. Each one is spent here, by its hash, until
   * it would have expired, as a fleet's own sign-in spends the token that
   * buys a credential (spent-tokens.js); the next request needs a new one.
   *
   * Read, spent and written with nothing awaited between but storage, which
   * the object's input gate holds other requests out of, so two requests
   * carrying the same token cannot both be first.
   *
   * @param {unknown} hash tokenDigest of the token @param {unknown} expiresAt
   * @returns {Promise<{ ok: true, first: boolean } | { ok: false, code: string, text: string }>}
   */
  async spendOperatorToken(hash, expiresAt) {
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return { ok: false, code: 'bad_params', text: 'A token is spent by its hash.' };
    const table = new SpentTokens();
    table.restore(/** @type {any} */ (await this.state.storage.get(OPSPENT)) ?? []);
    const first = table.spendDigest(hash, Number(expiresAt));
    if (first) await this.state.storage.put(OPSPENT, table.serialise());
    return { ok: true, first };
  }

  /**
   * AN OPERATOR'S SESSION (Eli's decision 1), kept here by the hash of the
   * cookie that carries it: made when an operator signs in on `ops.`, read on
   * each request, ended by logging out or by its time. Making one sweeps the
   * ones that ended, and keeps at most MAX_OPERATOR_SESSIONS, the oldest out
   * first. Whether the address is still an operator is not this object's to
   * say: the Worker asks FLEETWRIGHT_OPERATORS on every request (ops.js).
   *
   * @param {'make'|'read'|'end'} op @param {unknown} hash @param {{ email?: unknown, expiresAt?: unknown }} [row]
   */
  async operatorSession(op, hash, row = {}) {
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return { ok: false, code: 'bad_params', text: 'A session is kept by its hash.' };
    const key = OPSESSION + hash;
    if (op === 'end') {
      await this.state.storage.delete(key);
      return { ok: true };
    }
    if (op === 'read') {
      /** @type {any} */
      const kept = await this.state.storage.get(key);
      if (!kept || !(Number(kept.expiresAt) > Date.now())) return { ok: true, session: null };
      return { ok: true, session: { email: String(kept.email), expiresAt: Number(kept.expiresAt) } };
    }
    const email = String(row.email ?? '').trim().toLowerCase();
    const expiresAt = Number(row.expiresAt);
    if (!/^[^@\s]+@[^@\s]+$/.test(email) || !Number.isSafeInteger(expiresAt)) return { ok: false, code: 'bad_params', text: 'A session names its operator and when it ends.' };
    const now = Date.now();
    const live = [...(/** @type {Map<string, any>} */ (await this.state.storage.list({ prefix: OPSESSION })))];
    for (const [k, v] of live) if (!(Number(v?.expiresAt) > now)) await this.state.storage.delete(k);
    const kept = live.filter(([, v]) => Number(v?.expiresAt) > now).sort(([, a], [, b]) => Number(a.at) - Number(b.at));
    for (const [k] of kept.slice(0, Math.max(0, kept.length - MAX_OPERATOR_SESSIONS + 1))) await this.state.storage.delete(k);
    await this.state.storage.put(key, { email, expiresAt, at: now });
    return { ok: true };
  }

  /**
   * AN APPLE NOTIFICATION ONCE (apple-notify.js): whether its `jti` was acted
   * on already, and, with `spend`, written down as acted on until it is too
   * old to verify. Spent only once every fleet took it, so a notification a
   * fleet did not take can be acted on when it comes again. Bounded as the
   * operator's spent tokens are (spent-tokens.js): at most 5,000 hashes, each
   * 64 hex characters and a time, about 450 KB in one value. This object is
   * SQLite-backed (`new_sqlite_classes = ["Tenants"]` in both Wrangler
   * files), where a key and its value may together reach 2 MB; on the
   * key-value backend, 128 KiB, it would not fit.
   *
   * @param {unknown} hash @param {unknown} expiresAt @param {unknown} spend
   * @returns {Promise<{ ok: true, seen: boolean } | { ok: false, code: string, text: string }>}
   */
  async appleNotice(hash, expiresAt, spend) {
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return { ok: false, code: 'bad_params', text: 'A notification is spent by its hash.' };
    const table = new SpentTokens();
    table.restore(/** @type {any} */ (await this.state.storage.get(APPLESPENT)) ?? []);
    if (spend !== true) return { ok: true, seen: table.has(hash) };
    const first = table.spendDigest(hash, Number(expiresAt));
    if (first) await this.state.storage.put(APPLESPENT, table.serialise());
    return { ok: true, seen: !first };
  }

  /**
   * The calls, over the stub. Never reached from outside: no route in the
   * Worker forwards here.
   *
   * @param {Request} request
   */
  async fetch(request) {
    const { pathname } = new URL(request.url);
    /** @type {any} */
    const ask = request.method === 'POST' ? await request.json().catch(() => ({})) : {};
    const answer =
      pathname === '/get' ? { ok: true, row: await this.get(String(ask.slug)) }
        : pathname === '/create' ? await this.create(ask.slug, ask.firstAdmin)
          : pathname === '/status' ? await this.setStatus(String(ask.slug), String(ask.status))
            : pathname === '/list' ? { ok: true, tenants: await this.list() }
              : pathname === '/seen' ? await this.seen(String(ask.slug), ask)
                : pathname === '/decide' ? await this.decide(ask.neurons, ask.day)
                  : pathname === '/spend' ? await this.spendOperatorToken(ask.hash, ask.expiresAt)
                    : pathname === '/opsession' ? await this.operatorSession(ask.op, ask.hash, ask)
                      : pathname === '/apple' ? await this.appleNotice(ask.hash, ask.expiresAt, ask.spend)
                        : null;
    if (!answer) return new Response('{"ok":false}', { status: 404, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify(answer), { headers: { 'content-type': 'application/json' } });
  }
}

/**
 * The directory object. One for the deployment, by name.
 *
 * @param {{ TENANTS: DurableObjectNamespace }} env
 */
export function directory(env) {
  return env.TENANTS.get(env.TENANTS.idFromName('directory'));
}

/**
 * Ask the directory something, over its stub.
 *
 * @param {any} env @param {'get'|'create'|'status'|'list'|'seen'|'decide'|'spend'|'opsession'|'apple'} what @param {Record<string, unknown>} ask
 */
export async function askDirectory(env, what, ask) {
  const res = await directory(env).fetch(`https://directory.internal/${what}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(ask),
  });
  return /** @type {any} */ (await res.json());
}

/**
 * The object that holds the fleet a row describes.
 *
 * THROWS WITHOUT A ROW, and that is the point of it. A lookup that found
 * nothing falling back to some default object is how one fleet's request is
 * served from another's; a throw is a 500 that is reported, which is loud and
 * leaks nothing.
 *
 * @param {{ FLEET: DurableObjectNamespace }} env @param {TenantRow|null|undefined} row
 */
export function objectOf(env, row) {
  if (!row || typeof row.doName !== 'string' || !row.doName) {
    throw new Error('a fleet’s object was asked for with no directory row, which would be somebody else’s');
  }
  return env.FLEET.get(env.FLEET.idFromName(row.doName));
}

/** How long an isolate keeps a row, or the knowledge that there is none (CONTRACT-T §3.2). */
export const ROW_CACHE_MS = 60_000;

/** The most rows, and separately the most absences, one isolate keeps before it starts that list again. */
const ROW_CACHE_MAX = 1_000;

/**
 * What rowFor answers when the directory was not asked because the address
 * had spent its lookups (limit-key.js, mayLookUp): not a row, and not "no
 * such fleet" either, because nobody knows which it would have been.
 */
export const NOT_ASKED = Symbol('the directory was not asked');

/**
 * One cache per directory binding, so two deployments in one process (the
 * tests) never read each other's rows.
 *
 * ROWS AND ABSENCES ARE KEPT APART. They were one map, cleared whole when it
 * reached a thousand entries, so a thousand made-up names from anybody
 * emptied it and every real fleet's row with it: the flood both cost the
 * directory a thousand lookups and made the next request to each real fleet
 * cost another. A made-up name can only ever add an absence, so absences now
 * fill and clear a map of their own, and the rows of fleets that exist are
 * cleared only by more fleets than that existing.
 *
 * @type {WeakMap<object, { rows: Map<string, { row: TenantRow, at: number }>, absent: Map<string, number> }>}
 */
const caches = new WeakMap();

/**
 * The row for `slug`, from this isolate's minute-old copy when it has one.
 * Absent rows are kept too, so the same made-up name asked for again does not
 * reach the directory again.
 *
 * ASKING COSTS THE ASKER FIRST. A name this isolate holds nothing about is
 * looked up only once `mayLookUp` says this request may spend a lookup
 * (limit-key.js), so an address sending new made-up names is refused by its
 * own allowance before the one directory object is asked about each of them.
 * The answer then is NOT_ASKED, never null: the name may well be a fleet.
 *
 * @param {any} env @param {string} slug @param {number} [now]
 * @param {() => Promise<boolean>} [mayLookUp]
 * @returns {Promise<TenantRow|null|typeof NOT_ASKED>}
 */
export async function rowFor(env, slug, now = Date.now(), mayLookUp = async () => true) {
  let cache = caches.get(env.TENANTS);
  if (!cache) caches.set(env.TENANTS, (cache = { rows: new Map(), absent: new Map() }));
  const kept = cache.rows.get(slug);
  if (kept && now - kept.at < ROW_CACHE_MS) return kept.row;
  const missed = cache.absent.get(slug);
  if (missed !== undefined && now - missed < ROW_CACHE_MS) return null;
  if (!(await mayLookUp())) return NOT_ASKED;
  const { row } = await askDirectory(env, 'get', { slug });
  if (row) {
    cache.absent.delete(slug);
    if (cache.rows.size >= ROW_CACHE_MAX) cache.rows.clear();
    cache.rows.set(slug, { row, at: now });
    return row;
  }
  cache.rows.delete(slug);
  if (cache.absent.size >= ROW_CACHE_MAX) cache.absent.clear();
  cache.absent.set(slug, now);
  return null;
}
