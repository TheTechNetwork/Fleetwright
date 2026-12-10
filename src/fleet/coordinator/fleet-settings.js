// Who may sign in to a fleet, and what the fleet is called: the two settings
// that were the deployment's and are now each fleet's own (CONTRACT-T §3.3).
//
// A COORDINATOR THAT HOLDS SEVERAL FLEETS CANNOT READ THEM FROM ITS
// ENVIRONMENT. FLEETWRIGHT_AUTH_ALLOW and FLEETWRIGHT_NAME are one value for
// the deployment, so read in every fleet's object they would let Eli's
// colleagues sign in to Yumi's fleet and send Yumi's invitations in Eli's
// fleet's name. So in tenant mode each fleet keeps its own, in its own object,
// changed by its own admins; and in single mode (FLEETWRIGHT_TENANT_DOMAIN
// unset, every fork and production until it is switched) nothing changes:
// the environment is read, as it always was.
//
// THE LEGACY FLEET STARTS WITH WHAT IT HAD. The fleet that existed before
// there were several is first seen in tenant mode with its allowlist and name
// in the environment, and copies them once, the first time it is used that
// way, so switching modes changes nobody's access. From then on the
// environment is not read for it, and a change is made by its admins. A new
// fleet starts with nobody on its list but the first admin it was made with,
// who is allowed by being named (fleet-do.js #allowed), and with its slug for
// a name until an admin gives it one.
//
// PORTABLE, like the rest of the core: both coordinators construct it, and
// the Node stand-in, which has one fleet, only ever reads the environment.

import { isAllowed } from './oidc.js';

/** Entries an allowlist holds: far past a team's domains and the people outside them. */
export const MAX_ALLOW_ENTRIES = 200;

/** An address is at most 254 characters (RFC 5321), and so is an entry. */
export const MAX_ALLOW_ENTRY = 254;

/** A fleet's name, as an invitation and a page title say it. */
export const MAX_FLEET_NAME = 60;

/** What a fleet with no name is called, as it always was. */
export const UNNAMED = 'this Fleetwright fleet';

/** `@domain` or a whole address, lower case, no spaces. */
const ENTRY = /^(?:[^@\s]+)?@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

/**
 * An allowlist as a fleet keeps it, or why the one given is not one.
 *
 * @param {unknown} input
 * @returns {{ ok: true, allow: string[] } | { ok: false, text: string }}
 */
export function readAllow(input) {
  if (!Array.isArray(input)) return { ok: false, text: 'An allowlist is a list: whole addresses, or @domain for everybody at one.' };
  if (input.length > MAX_ALLOW_ENTRIES) return { ok: false, text: `An allowlist holds at most ${MAX_ALLOW_ENTRIES} entries. Invite people one by one instead.` };
  /** @type {string[]} */
  const allow = [];
  for (const raw of input) {
    const entry = String(typeof raw === 'string' ? raw : '').trim().toLowerCase();
    if (!entry || entry.length > MAX_ALLOW_ENTRY || !ENTRY.test(entry)) {
      return { ok: false, text: `"${String(raw).slice(0, 80)}" is neither a whole address nor @domain.` };
    }
    if (!allow.includes(entry)) allow.push(entry);
  }
  return { ok: true, allow };
}

/**
 * An allowlist as it was kept or as the environment gave it, entry by entry:
 * what is text is kept, lower-cased, and only what is not is dropped. Never
 * refused whole, because a list read back as nothing is a fleet nobody can
 * sign in to, over one entry an admin's edit would have refused.
 *
 * @param {unknown} list
 * @returns {string[]}
 */
function keptAllow(list) {
  if (!Array.isArray(list)) return [];
  /** @type {string[]} */
  const allow = [];
  for (const raw of list) {
    const entry = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (entry && entry.length <= MAX_ALLOW_ENTRY && entry.includes('@') && !allow.includes(entry)) allow.push(entry);
  }
  return allow.slice(0, MAX_ALLOW_ENTRIES);
}

/**
 * A fleet's name, or why the one given is not one.
 *
 * @param {unknown} input
 * @returns {{ ok: true, name: string } | { ok: false, text: string }}
 */
export function readName(input) {
  const name = typeof input === 'string' ? input.trim().replace(/\s+/g, ' ') : '';
  if (!name) return { ok: false, text: 'A fleet needs a name to be given one.' };
  if (name.length > MAX_FLEET_NAME) return { ok: false, text: `A fleet's name is at most ${MAX_FLEET_NAME} characters.` };
  if (/[\u0000-\u001f\u007f]/.test(name)) return { ok: false, text: 'A fleet’s name is one line of text.' };
  return { ok: true, name };
}

/**
 * @typedef {{ allow: string[], name: string|null, from: 'environment'|'nothing', at: number }} KeptSettings
 *   `from` is where the first copy came from: the environment for the legacy
 *   fleet, nothing for a new one. Kept so the export says which.
 */

export class FleetSettings {
  /**
   * @param {{ allow?: string[], name?: string|null }} [environment]
   *   what the deployment's settings say, which is what a fleet that keeps
   *   none of its own reads
   */
  constructor({ allow = [], name = null } = {}) {
    /** The deployment's, read in single mode. */
    this.environment = { allow: [...allow], name: name || null };
    /** @type {KeptSettings|null} the fleet's own, once it has them */
    this.kept = null;
    /**
     * Whether the fleet's own are the ones read. Only in tenant mode, once the
     * object knows which fleet it is: switching tenant mode off again reads the
     * environment again, which is what makes switching it off a rollback.
     */
    this.own = false;
    /** The slug a fleet is called by until an admin names it. */
    this.slug = /** @type {string|null} */ (null);
    this.dirty = false;
  }

  /**
   * Read the fleet's own from now on, making them on the first use: a copy of
   * the environment's for the legacy fleet, nothing for any other.
   *
   * @param {{ slug: string, legacy: boolean, now: number }} fleet
   */
  adopt({ slug, legacy, now }) {
    this.own = true;
    this.slug = slug;
    if (this.kept) return;
    this.kept = legacy
      ? { allow: keptAllow(this.environment.allow), name: this.environment.name, from: 'environment', at: now }
      : { allow: [], name: null, from: 'nothing', at: now };
    this.dirty = true;
  }

  /**
   * WHICH OF THE DEPLOYMENT'S SETTINGS THIS FLEET'S OWN COPY NO LONGER
   * MATCHES, for the fleet that copied them (the legacy one): the names of
   * the variables, empty when they agree or when this fleet never copied
   * anything.
   *
   * The two are never synced, either way. Tenant mode reads the copy, so a
   * change made to the variable after the copy is not seen; switching tenant
   * mode off reads the variable again, so a change the fleet's admins made
   * to the copy is not seen until it is switched on again, when the copy,
   * not the variable, is read once more. Syncing them would make one of two
   * people's edits vanish silently; this lets the object say, once, which
   * one it is reading (worker/src/fleet-do.js #adopt).
   *
   * @returns {Array<'FLEETWRIGHT_AUTH_ALLOW'|'FLEETWRIGHT_NAME'>}
   */
  divergence() {
    if (!this.kept || this.kept.from !== 'environment') return [];
    /** @type {Array<'FLEETWRIGHT_AUTH_ALLOW'|'FLEETWRIGHT_NAME'>} */
    const out = [];
    const env = keptAllow(this.environment.allow);
    const own = this.kept.allow;
    if (env.length !== own.length || env.some((e) => !own.includes(e))) out.push('FLEETWRIGHT_AUTH_ALLOW');
    if ((this.kept.name || null) !== (this.environment.name || null)) out.push('FLEETWRIGHT_NAME');
    return out;
  }

  /** Who may sign in, by this fleet's settings. */
  allow() {
    return this.own && this.kept ? this.kept.allow : this.environment.allow;
  }

  /** What this fleet is called, in an invitation and on a page. */
  name() {
    if (this.own && this.kept) return this.kept.name || (this.slug ? `the ${this.slug} fleet` : UNNAMED);
    return this.environment.name || UNNAMED;
  }

  /**
   * What an admin is shown, and where it comes from.
   *
   * @returns {{ allow: string[], name: string, from: 'environment'|'fleet' }}
   */
  view() {
    return { allow: [...this.allow()], name: this.name(), from: this.own && this.kept ? 'fleet' : 'environment' };
  }

  /**
   * Change one of them. Refused while the environment is what is read: there
   * the change is made where the setting is, and a copy here would be a
   * second allowlist nobody reads.
   *
   * @param {'allow'|'name'} what @param {unknown} input
   * @returns {{ ok: true } | { ok: false, code: string, text: string }}
   */
  set(what, input) {
    if (!this.own || !this.kept) {
      const setting = what === 'allow' ? 'FLEETWRIGHT_AUTH_ALLOW' : 'FLEETWRIGHT_NAME';
      return { ok: false, code: 'set_in_configuration', text: `This fleet reads ${what === 'allow' ? 'who may sign in' : 'its name'} from ${setting}, so it is changed there, by whoever deploys it.` };
    }
    if (what === 'allow') {
      const read = readAllow(input);
      if (!read.ok) return { ok: false, code: 'bad_params', text: read.text };
      this.kept = { ...this.kept, allow: read.allow };
    } else {
      const read = readName(input);
      if (!read.ok) return { ok: false, code: 'bad_params', text: read.text };
      this.kept = { ...this.kept, name: read.name };
    }
    this.dirty = true;
    return { ok: true };
  }

  /**
   * Put one address on this fleet's own list, when it is not on it already
   * and the list has room: a recovery admin who has signed in (core.js
   * issueClient), allowed until then only by being named. Nothing in single
   * mode, where the list is the environment's and is changed there.
   *
   * @param {string} email
   * @returns {boolean} whether the list changed
   */
  admit(email) {
    if (!this.own || !this.kept || isAllowed(email, this.kept.allow) || this.kept.allow.length >= MAX_ALLOW_ENTRIES) return false;
    this.kept = { ...this.kept, allow: [...this.kept.allow, String(email).toLowerCase().trim()] };
    this.dirty = true;
    return true;
  }

  /** Whether anything changed since this was last asked, and forget that it did. */
  takeChange() {
    const was = this.dirty;
    this.dirty = false;
    return was;
  }

  /** For storage, under `settings`. Null until the fleet has its own. */
  serialise() {
    return this.kept ? { ...this.kept, allow: [...this.kept.allow] } : null;
  }

  /**
   * Back from storage, checked as if a stranger wrote it, entry by entry.
   *
   * @param {unknown} saved
   */
  restore(saved) {
    const s = /** @type {any} */ (saved);
    if (!s || typeof s !== 'object') return;
    const name = typeof s.name === 'string' ? readName(s.name) : null;
    this.kept = {
      allow: keptAllow(s.allow),
      name: name && name.ok ? name.name : null,
      from: s.from === 'environment' ? 'environment' : 'nothing',
      at: typeof s.at === 'number' && Number.isFinite(s.at) ? s.at : 0,
    };
  }
}

/** The status each refusal is answered with. */
const STATUS = { set_in_configuration: 409, bad_params: 400, not_admin: 403 };

/**
 * GET /api/settings, PUT /api/settings/allow and PUT /api/settings/name, for
 * the fleet's admins, the same on both coordinators. The allowlist is a list
 * of colleagues, like the invitations, so a member reads neither.
 *
 * @param {{ settingsFor: (r: any) => any, setSetting: (r: any, what: 'allow'|'name', input: unknown) => any }} core
 * @param {string} method @param {string} pathname
 * @param {{ email: string|null, admin: boolean }|null} requester
 * @param {() => Promise<any>} readBody
 * @returns {Promise<{ status: number, body: any }|null>}
 */
export async function settingsRoute(core, method, pathname, requester, readBody) {
  if (pathname === '/api/settings') {
    if (method !== 'GET') return { status: 405, body: { ok: false, error: { code: 'method_not_allowed' } } };
    const answer = core.settingsFor(requester);
    return { status: answer.ok ? 200 : STATUS[/** @type {keyof typeof STATUS} */ (answer.error.code)] ?? 400, body: answer };
  }
  const what = pathname === '/api/settings/allow' ? 'allow' : pathname === '/api/settings/name' ? 'name' : null;
  if (!what) return null;
  if (method !== 'PUT') return { status: 405, body: { ok: false, error: { code: 'method_not_allowed' } } };
  const body = await readBody();
  const answer = core.setSetting(requester, what, body?.[what]);
  return { status: answer.ok ? 200 : STATUS[/** @type {keyof typeof STATUS} */ (answer.error.code)] ?? 400, body: answer };
}
