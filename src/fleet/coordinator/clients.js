// Who is asking, and how to stop them.
//
// The coordinator had one API token. Every phone shared it, which meant three
// things that only look small while there is one phone:
//
//   REVOCATION      losing a phone meant rotating the token and re-entering it
//                   on every other device, so in practice nobody would
//   ATTRIBUTION     `createdBy` on a session read "web", because there was
//                   nothing better to write. Two people, one identity
//   SCOPE           an app that can list sessions can also stop every one of
//                   them, forever, because there is only one level
//
// A client is a credential issued to one device. It can be revoked on its own,
// it names who holds it, and every intent it sends carries that name through to
// the session record.
//
// TOKENS ARE STORED HASHED. A coordinator's storage is not a place to keep
// bearer credentials in plain text: anything that can read the Durable Object
// — a bug, a backup, a support session — would otherwise walk away with every
// phone's access. The token exists in full exactly once, in the response that
// mints it.

/** `fwk_<id>_<secret>`: the id makes lookup O(1), the secret is what is proven. */
const PREFIX = 'fwk';

/**
 * A SECOND KIND OF TOKEN, in a separate store rather than a flag on this one.
 *
 * Runner tokens live in their own ClientRegistry instance with their own
 * prefix. They could have been a `kind` field here, which is less code — and
 * one forgotten check away from a token that grants nothing becoming a
 * credential that grants everything. The authenticator only ever consults the
 * device store, so a runner token is structurally incapable of authenticating
 * rather than merely refused. That difference is the whole reason for the
 * duplication.
 */
export const RUNNER_PREFIX = 'fwr';
const ID_BYTES = 6;
const SECRET_BYTES = 24;

/**
 * How long a revoked credential's row is kept, and how many live ones fit.
 *
 * EVERY ROW EVER ISSUED WAS KEPT FOREVER, because `revoke` marks rather than
 * removes — and this whole registry is serialised into ONE Durable Object
 * value, which DO storage refuses over 128KiB. Past that, `storage.put` throws
 * and keeps throwing, which takes sign-in down fleet-wide: `issueClient` mints
 * a credential and then the save that would persist it fails, so the caller
 * gets a 500 and never receives their token (#351).
 *
 * THE SWEEP IS THE PART THAT MATTERS, and it is safe here in a way evicting a
 * live row would not be: a revoked credential authenticates nothing, so
 * dropping its row removes no access. What it removes is history, and the
 * event ring already records who revoked what and when — which is where an
 * audit looks anyway, because it survives the row.
 *
 * Thirty days is long enough to investigate an incident with the rows still
 * in front of you and short enough that a fleet churning credentials does not
 * accumulate them indefinitely.
 *
 * The ceiling is a BACKSTOP, not the mechanism. It bounds the case the sweep
 * cannot: live credentials, which are only created deliberately and can only
 * be removed deliberately. It refuses rather than evicting, for the same
 * reason the device store does — silently dropping somebody's live credential
 * locks them out with nothing anywhere saying why.
 */
const REVOKED_RETENTION_MS = 30 * 24 * 3_600_000;
const MAX_LIVE = 150;
/**
 * AND HOW MANY ONE PERSON MAY HOLD. The ceiling above was the only one, so a
 * member who signed in 149 times refused every other person's next sign-in,
 * the admin's new phone included. Checked first, so reaching a limit only
 * ever refuses the person who reached it. Twenty is every phone, tablet,
 * laptop and MCP client somebody plausibly has, with room to spare.
 */
const MAX_LIVE_PER_EMAIL = 20;

/** @param {Uint8Array} bytes */
function hex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** @param {number} n */
function randomHex(n) {
  return hex(crypto.getRandomValues(new Uint8Array(n)));
}

/**
 * SHA-256 of the secret. Not a password hash, and deliberately not one: a
 * token is 24 random bytes, so there is nothing to brute-force and nothing for
 * a slow KDF to protect. Argon2 here would be cargo cult.
 *
 * @param {string} secret
 */
export async function hashSecret(secret) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret))));
}

/** @param {string} a @param {string} b */
function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * @typedef {object} Client
 * @property {string} id
 * @property {string} name        what a person calls this device
 * @property {string} secretHash
 * @property {number} createdAt
 * @property {number|null} lastSeenAt
 * @property {number|null} revokedAt
 * @property {string} [email]     the verified address this was issued to
 * @property {string} [appleSub]  the Apple user id it was signed in with,
 *                                which is all Apple names a person by when they
 *                                withdraw (identity.js appleSubOf). Not in
 *                                list(), so no device list shows it; it is in
 *                                the admin-only export (tenant-export.js), on
 *                                purpose, so a fleet restored from one still
 *                                finds a person who withdraws
 * @property {boolean} [admin]    may this credential remove machines and other
 *                                people's devices
 */

export class ClientRegistry {
  /** @param {{ now?: () => number, prefix?: string }} [opts] */
  constructor({ now = () => Date.now(), prefix = PREFIX } = {}) {
    this.prefix = prefix;
    /** @type {Map<string, Client>} */
    this.clients = new Map();
    this.now = now;
  }

  /**
   * Mint a credential for one device.
   *
   * The token is returned once and never stored, so this is the only moment it
   * exists in full. Losing it means issuing another, which is the correct cost
   * — a coordinator that can tell you an existing token is a coordinator that
   * can be made to.
   *
   * @param {string} name
   * @param {{ admin?: boolean, email?: string|null, appleSub?: string|null }} [opts]  `email`: whose it is, counted against MAX_LIVE_PER_EMAIL
   * @returns {Promise<{ ok: true, client: Client, token: string }
   *   | { ok: false, code: string, error: string }>}
   */
  async issue(name, { admin = false, email = null, appleSub = null } = {}) {
    // Swept on the way in, which is the only moment this store grows. A timer
    // would be a second thing to get wrong on two coordinators.
    this.#sweep();
    const who = email ? String(email).toLowerCase() : null;
    if (who && this.#live(who) >= MAX_LIVE_PER_EMAIL) {
      return {
        ok: false,
        code: 'person_full',
        error:
          `${who} already holds ${MAX_LIVE_PER_EMAIL} live credentials, which is as many as one person may. ` +
          'An admin can revoke the ones belonging to devices that have gone.',
      };
    }
    if (this.#live() >= MAX_LIVE) {
      return {
        ok: false,
        code: 'clients_full',
        error:
          `This fleet is holding ${MAX_LIVE} live credentials, which is as many as it can store in ` +
          'one record. An admin can revoke the ones belonging to devices that have gone; revoked ' +
          'credentials are cleared automatically thirty days later.',
      };
    }
    const id = randomHex(ID_BYTES);
    const secret = randomHex(SECRET_BYTES);
    /** @type {Client} */
    const client = {
      id,
      name: String(name || '').slice(0, 60) || 'unnamed device',
      secretHash: await hashSecret(secret),
      createdAt: this.now(),
      lastSeenAt: null,
      revokedAt: null,
      admin,
      ...(who ? { email: who } : {}),
      ...(appleSub ? { appleSub: String(appleSub) } : {}),
    };
    this.clients.set(id, client);
    return { ok: true, client, token: `${this.prefix}_${id}_${secret}` };
  }

  /** Credentials that still authenticate something, everybody's or one person's. @param {string|null} [email] */
  #live(email = null) {
    let n = 0;
    for (const c of this.clients.values()) if (!c.revokedAt && (!email || String(c.email || '').toLowerCase() === email)) n++;
    return n;
  }

  /**
   * Drop revoked rows past the retention window.
   *
   * Deliberately not a general "trim to size": a store over the ceiling because
   * of LIVE rows is a fleet that needs somebody to revoke something, and
   * quietly dropping one to make room is the failure this refuses to have.
   */
  #sweep() {
    const cutoff = this.now() - REVOKED_RETENTION_MS;
    for (const [id, c] of this.clients) {
      // ADMIN ROWS ARE NEVER SWEPT, revoked or not. everHadAdmin() and
      // emailHasAdmin() read revoked rows on purpose — the founding of a fleet
      // happens once, and a person whose every phone was revoked is still the
      // person. Both were true only for thirty days: the sweep then deleted the
      // rows they read, the next sign-in became a second founding admin, and
      // the owner coming back after a month was demoted to member. A fleet has
      // a handful of admin rows in its whole life; keeping them costs nothing
      // the 128 KiB ceiling notices.
      if (c.admin) continue;
      if (c.revokedAt && c.revokedAt < cutoff) this.clients.delete(id);
    }
  }

  /**
   * The client this token belongs to, or null.
   *
   * Returns null for a revoked client rather than throwing: from the caller's
   * side "revoked" and "never existed" should be the same answer, or the 401
   * becomes an oracle for which tokens used to be real.
   *
   * @param {string} token
   * @returns {Promise<Client|null>}
   */
  async verify(token) {
    if (typeof token !== 'string') return null;
    const parts = token.split('_');
    if (parts.length !== 3 || parts[0] !== this.prefix) return null;
    const [, id, secret] = parts;

    const client = this.clients.get(id);
    if (!client || client.revokedAt) return null;
    if (!timingSafeEqual(await hashSecret(secret), client.secretHash)) return null;

    client.lastSeenAt = this.now();
    return client;
  }

  /**
   * Revoke one credential, leaving every other device alone. That is the whole
   * point of there being more than one.
   *
   * @param {string} id
   */
  revoke(id) {
    const client = this.clients.get(id);
    if (!client || client.revokedAt) return false;
    client.revokedAt = this.now();
    return true;
  }

  /** Is anybody an admin now, on a credential that still works? */
  hasAdmin() {
    return [...this.clients.values()].some((c) => c.admin && !c.revokedAt);
  }

  /**
   * Has the admin seat EVER been assigned, on any row, revoked or not?
   *
   * This is what the founding rule must consult — not hasAdmin(). With
   * hasAdmin(), revoking the owner's lost phone reopened the founding moment:
   * the next person to sign in inherited the fleet. The founding of a fleet
   * happens once, and only for the address named as its first admin
   * (core.js issueClient); after it, that setting only recovers an admin.
   */
  everHadAdmin() {
    return [...this.clients.values()].some((c) => c.admin);
  }

  /**
   * Does this verified email hold admin anywhere — on ANY row, revoked or not?
   *
   * Revoked rows count, deliberately: revocation is for lost devices, and a
   * person whose every phone was revoked is still the person, so signing in
   * again makes them the admin again. That makes this the answer for signing
   * in and not for what an admin's machines may hold now. It said it was
   * never consulted once a person was taken off the allowlist, and the tier
   * of every box they had enrolled asked it on each connect, so a removed
   * admin's boxes stayed the operator's. That question is core.js
   * #isOperator, which also wants a credential that still works.
   *
   * @param {string} email
   */
  emailHasAdmin(email) {
    const wanted = String(email || '').toLowerCase().trim();
    if (!wanted) return false;
    return [...this.clients.values()].some((c) => c.admin && String(c.email || '').toLowerCase() === wanted);
  }

  /** Without secrets, obviously — this is what an app renders. */
  list() {
    return [...this.clients.values()]
      .map(({ secretHash, appleSub, ...rest }) => rest)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /** @param {Client[]} clients */
  restore(clients) {
    // A COORDINATOR ALREADY HOLDING TOO MUCH trims on the way in rather than on
    // its next save, which is the ordering the events ring learned: a value
    // that is already over the limit must shrink before anything tries to
    // write it back, or the first save after the fix throws exactly as the
    // saves before it did.

    for (const c of clients || []) if (c?.id) this.clients.set(c.id, c);
    this.#sweep();
  }

  /**
   * Whose credentials were bought with this Apple user id, revoked ones
   * included: the addresses to sign out when Apple says that person
   * withdrew. A revoked row is kept thirty days, so a person signed out on
   * every device is still found for that long.
   *
   * @param {string} sub @returns {string[]}
   */
  emailsForAppleSub(sub) {
    const wanted = String(sub || '');
    if (!wanted) return [];
    const out = new Set();
    for (const c of this.clients.values()) if (c.appleSub === wanted && c.email) out.add(String(c.email).toLowerCase());
    return [...out];
  }

  /** For persistence. Includes the hashes, which is what makes them worth hashing. */
  serialise() {
    return [...this.clients.values()];
  }
}
