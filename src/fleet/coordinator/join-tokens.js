// A pin with entropy in place of a short life: one machine, one name, joining
// with nobody there (#357, option 2).
//
// A six-digit pin lives ten minutes because six digits can be guessed, and a
// person has to mint it within those minutes of the machine coming up. That is
// right for a box somebody is standing at and wrong for one that cloud-init,
// a deb preseed or Ansible brings up later. A join token is the same promise
// as the pin, held for longer because it cannot be guessed:
//
//   ONE MACHINE    single use. Spent once, gone; a second spend is not a typo
//                  and is treated as what it is (below)
//   ONE NAME       bound, when it is minted, to a host id that does not exist
//                  yet. It never names a machine already in the fleet, so it
//                  cannot re-key one, readmit one or take one over: that is
//                  still a pin bound to the name, minted by a person looking
//   PERMANENT      the host it admits is the fleet's, as a pin's is. A
//                  temporary machine has its own ways in, each of which says
//                  whose it is
//   BOUNDED LIFE   an hour, a day or a week, chosen at mint. Never longer
//   A PERSON'S     minted by whoever may mint a host pin, recorded under them,
//                  listed for them and cancellable by them or an admin, and
//                  gone with them when they are removed (core.js #forgetPerson)
//
// WHAT IT IS NOT, which is the whole of #357's argument: a reusable, fleet-wide
// enrolment secret in a config repository. That shape is AGENT_FLEET_HOST_TOKEN
// again, and it was removed for being indistinguishable, unrevocable and
// replayable. Every token here is one name and one spend, and for Ansible the
// answer is N named tokens, never one for N machines.
//
// WHAT A LEAKED ONE COSTS, precisely. Whoever reads it before the machine does
// can add ONE machine, under the ONE name it was minted for, until it is spent
// or expires. They cannot choose another name, replace an existing host, or
// use it twice. And because the real machine always presents it too, a second
// presentation is SEEN: the copy is refused, the event is recorded for the
// person who minted it and the fleet's admins, and the host the first spend
// admitted is taken out, because nothing here can tell whether the first was
// the machine or the copy. The same key presented again is the same machine,
// whose answer was lost on the way back, and is answered as it was the first
// time (the machine-ticket rule, core.js #vmTicketSpentTwice).
//
// NOT STORED IN FULL. The id names it in a listing; the secret is held only as
// its SHA-256, which is enough to recognise the one value that matters and
// gives nothing back to whoever can read the store. 24 random bytes leave
// nothing for a slow hash to protect (runner-tickets.js, hashSecret).

import { randomHex, hashSecret, constantTimeEqual } from './runner-tickets.js';
import { runAsRefusal, canInstall, RUN_AS_PATTERN } from './enrollment.js';
import { madeOnShape } from '../protocol/lasting.js';

export const JOIN_TOKEN_PREFIX = 'fwj';
/** The whole shape: `fwj_<12 hex id>_<48 hex secret>`. The phones copy this. */
export const JOIN_TOKEN_PATTERN = /^fwj_[0-9a-f]{12}_[0-9a-f]{48}$/;
/** A host id, as hosts.js enrol takes one: every character of it inert in a shell. */
const HOST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const ID_BYTES = 6;
const SECRET_BYTES = 24;
const HOUR_MS = 60 * 60_000;
/** A day, when a mint names no life: long enough for tonight's image build. */
export const DEFAULT_TTL_HOURS = 24;
/** A week, and never more: past it the token is a standing credential. */
export const MAX_TTL_HOURS = 7 * 24;
/** The lives the phones offer. The API takes any whole number of hours up to the week. */
export const OFFERED_TTL_HOURS = Object.freeze([1, 24, MAX_TTL_HOURS]);
const MAX_TTL_MS = MAX_TTL_HOURS * HOUR_MS;
/** How many may wait at once in a fleet: the storage backstop behind the per-person cap. */
const MAX_PENDING = 200;
/** And per person, so one person's tokens are only ever paid for by their own. */
const MAX_PENDING_PER_ACTOR = 20;
/**
 * Spent ones remembered, each until it would have expired, so a second
 * presentation is recognised for what it is. The oldest goes first past the
 * cap, as a runner ticket's memory does: a forgotten spending makes a late
 * copy read as an unknown token, refused all the same, only not reported.
 */
const MAX_SPENT = 100;

/** What a person is told when the fleet-wide backstop refuses their token. */
export const JOIN_TOKENS_FULL = 'This fleet is holding as many join tokens as it can store. Cancel ones you no longer need, or wait for some to be used.';
/** And when they hold their share of it: unlike a pin, none of theirs is dropped to make room. */
export const JOIN_TOKENS_MINE_FULL = `You have ${MAX_PENDING_PER_ACTOR} join tokens waiting, which is as many as one person may. Cancel one you no longer need.`;
export const JOIN_NAME_REQUIRED = 'Name the machine: a join token adds one machine, under the name you give it here.';
export const JOIN_NAME_BAD = 'A machine name is letters, digits, dot, dash and underscore, starting with a letter or digit, up to 64.';
export const JOIN_NAME_TAKEN = 'A machine by that name is already in this fleet, or was. A join token only adds a new one: pick another name, or use a pin for that machine.';
export const JOIN_NAME_WAITING = 'A join token for that name is already waiting. Cancel it first, or pick another name.';
export const JOIN_TTL_BAD = `A join token lasts a whole number of hours, from 1 up to ${MAX_TTL_HOURS}.`;

/**
 * @typedef {object} JoinToken
 * @property {string} id
 * @property {string} secretHash
 * @property {string} hostId      the only name it may add
 * @property {string|null} actor  who minted it, as a pin's actor is written
 * @property {string|null} runAs  the account the line installs the box as
 * @property {number} mintedAt
 * @property {number} expiresAt
 * @property {{ kind: 'proxmox'|'xo', address: string }} [madeOn]  a LASTING MACHINE's
 *   (protocol 32, core.js #lasting): the hypervisor the fleet made it on,
 *   carried to the host it admits (hosts.js enrol) and never from the machine
 */


/**
 * @typedef {{ id: string, secretHash: string, hostId: string, actor: string|null, spentAt: number, expiresAt: number,
 *   key?: { x: string, y: string }, contested?: boolean }} SpentJoin
 *   `key` and `contested` live in memory only, for the moment between a spend
 *   and the host it admits being written: the key it was spent with, and
 *   whether another presentation arrived in that moment. Neither is stored,
 *   since nothing is in that moment across an eviction.
 */

export class JoinTokens {
  /** @param {{ now?: () => number }} [opts] */
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    /** Waiting, by id. @type {Map<string, JoinToken>} */
    this.tokens = new Map();
    /** Spent, by id, until each would have expired. @type {Map<string, SpentJoin>} */
    this.spent = new Map();
  }

  /** Does this value even claim to be one? @param {unknown} token */
  static looksLikeToken(token) {
    return typeof token === 'string' && token.startsWith(`${JOIN_TOKEN_PREFIX}_`);
  }

  /**
   * Why a mint request cannot be one, or what it asks for.
   *
   * `isTaken` answers whether a host by that name exists in the fleet at all,
   * revoked rows included: a join token adds a machine, and a name with a
   * history is a pin's business.
   *
   * @param {{ hostId?: unknown, hours?: unknown, runAs?: unknown }} body
   * @param {(hostId: string) => boolean} isTaken
   * @returns {{ ok: true, hostId: string, hours: number, runAs: string|null } | { ok: false, status: number, code: string, text: string }}
   */
  check(body, isTaken) {
    const raw = body?.hostId;
    if (raw === undefined || raw === null || raw === '') return { ok: false, status: 400, code: 'bad_params', text: JOIN_NAME_REQUIRED };
    if (typeof raw !== 'string' || !HOST_ID_PATTERN.test(raw)) return { ok: false, status: 400, code: 'bad_params', text: JOIN_NAME_BAD };
    const hours = body?.hours === undefined || body?.hours === null ? DEFAULT_TTL_HOURS : body.hours;
    if (typeof hours !== 'number' || !Number.isInteger(hours) || hours < 1 || hours > MAX_TTL_HOURS) {
      return { ok: false, status: 400, code: 'bad_params', text: JOIN_TTL_BAD };
    }
    const account = runAsRefusal(body?.runAs);
    if (!('runAs' in account)) return { ok: false, status: account.status, code: account.code, text: account.text };
    if (isTaken(raw)) return { ok: false, status: 409, code: 'name_taken', text: JOIN_NAME_TAKEN };
    this.#sweep();
    if ([...this.tokens.values()].some((t) => t.hostId === raw)) return { ok: false, status: 409, code: 'name_waiting', text: JOIN_NAME_WAITING };
    return { ok: true, hostId: raw, hours, runAs: account.runAs };
  }

  /**
   * Mint one, for a request `check` has passed.
   *
   * REFUSED, NEVER EVICTED, at either cap. A pin drops its minter's oldest to
   * make room, because a pin lives ten minutes and the oldest is nearly gone;
   * a join token may be the one baked into tonight's image, and dropping it
   * would fail a machine at first boot with nobody there to read why.
   *
   * @param {{ hostId: string, actor?: string|null, hours: number, runAs?: string|null, madeOn?: { kind: 'proxmox'|'xo', address: string }|null }} spec
   * @returns {Promise<{ ok: true, id: string, token: string, hostId: string, runAs: string|null, expiresAt: number } | { ok: false, status: 507, code: string, text: string }>}
   */
  async mint({ hostId, actor = null, hours, runAs = null, madeOn = null }) {
    this.#sweep();
    const who = actor ?? null;
    const mine = [...this.tokens.values()].filter((t) => t.actor === who).length;
    if (mine >= MAX_PENDING_PER_ACTOR) return { ok: false, status: 507, code: 'person_full', text: JOIN_TOKENS_MINE_FULL };
    if (this.tokens.size >= MAX_PENDING) return { ok: false, status: 507, code: 'join_tokens_full', text: JOIN_TOKENS_FULL };
    let id;
    do id = randomHex(ID_BYTES);
    while (this.tokens.has(id) || this.spent.has(id));
    const secret = randomHex(SECRET_BYTES);
    const ttl = Math.min(Math.max(1, Math.trunc(hours)) * HOUR_MS, MAX_TTL_MS);
    const on = madeOnShape(madeOn);
    /** @type {JoinToken} */
    const entry = { id, secretHash: await hashSecret(secret), hostId, actor: who, runAs, mintedAt: this.now(), expiresAt: this.now() + ttl, ...(on ? { madeOn: on } : {}) };
    this.tokens.set(id, entry);
    return { ok: true, id, token: `${JOIN_TOKEN_PREFIX}_${id}_${secret}`, hostId, runAs, expiresAt: entry.expiresAt };
  }

  /**
   * The waiting token this value is, without spending it. Null for unknown,
   * expired, malformed or a wrong secret, which a caller does not tell apart.
   *
   * @param {unknown} token
   * @returns {Promise<JoinToken|null>}
   */
  async peek(token) {
    this.#sweep();
    const parts = this.#parts(token);
    if (!parts) return null;
    const found = this.tokens.get(parts.id);
    if (!found || !constantTimeEqual(found.secretHash, await hashSecret(parts.secret))) return null;
    return found;
  }

  /**
   * Spend one, and remember the spending until it would have expired.
   *
   * Deleted before the caller does anything with it: a spend that fails
   * downstream must not leave the token spendable, because the safe failure
   * is "make another" and the unsafe one is "try it again".
   *
   * ONE SPEND EVEN WHEN TWO ARRIVE TOGETHER. peek reads the waiting token
   * and then awaits the hash, and a Durable Object takes the next request
   * across that await: two presentations of one token both read it, both
   * compared true, and both were handed it, so one token admitted two keys.
   * Whether it is still waiting is asked again after the await, with none
   * before the delete, and the call that lost finds it spent (spentFor).
   *
   * @param {unknown} token
   * @param {{ key?: { x: string, y: string } }} [opts]  the key it is spent with
   * @returns {Promise<JoinToken|null>}
   */
  async redeem(token, { key } = {}) {
    const found = await this.peek(token);
    if (!found || this.tokens.get(found.id) !== found) return null;
    this.tokens.delete(found.id);
    while (this.spent.size >= MAX_SPENT) {
      const oldest = this.spent.keys().next().value;
      if (oldest === undefined) break;
      this.spent.delete(oldest);
    }
    const { id, secretHash, hostId, actor, expiresAt } = found;
    this.spent.set(id, { id, secretHash, hostId, actor, spentAt: this.now(), expiresAt, ...(key ? { key: { x: key.x, y: key.y } } : {}) });
    return found;
  }

  /**
   * Forget that one was spent, when the spend admitted nothing (a full fleet):
   * presenting it again is then an unknown token, not a copy.
   * @param {string} id
   */
  unspend(id) {
    this.spent.delete(id);
  }

  /**
   * A spent token presented again, whole: whoever holds it read it where it
   * travelled. Null for anything else, including the id with a wrong secret,
   * because the id is listed and is not a secret.
   *
   * @param {unknown} token
   * @returns {Promise<SpentJoin|null>}
   */
  async spentFor(token) {
    this.#sweep();
    const parts = this.#parts(token);
    if (!parts) return null;
    const found = this.spent.get(parts.id);
    if (!found || !constantTimeEqual(found.secretHash, await hashSecret(parts.secret))) return null;
    return found;
  }

  /**
   * Withdraw a waiting one, by the id a listing shows.
   * @param {string} id
   * @param {(t: JoinToken) => boolean} [mayCancel]
   * @returns {JoinToken|null}
   */
  cancel(id, mayCancel = () => true) {
    this.#sweep();
    const found = this.tokens.get(String(id || ''));
    if (!found || !mayCancel(found)) return null;
    this.tokens.delete(found.id);
    return found;
  }

  /** The waiting ones, with nothing of the secret: a listing names, never hands back. */
  outstanding() {
    this.#sweep();
    return [...this.tokens.values()].map(({ id, hostId, actor, runAs, mintedAt, expiresAt }) => ({ id, hostId, actor, runAs, mintedAt, expiresAt }));
  }

  /**
   * Waiting and spent, the spent ones marked, under one storage key. A
   * spending forgotten by an eviction would make the copy's presentation an
   * unknown token again, and the copy's machine would never be noticed.
   */
  serialise() {
    this.#sweep();
    return [...this.tokens.values(), ...[...this.spent.values()].map(({ key, contested, ...t }) => ({ ...t, spent: true }))];
  }

  /** @param {unknown} entries */
  restore(entries) {
    if (!Array.isArray(entries)) return;
    for (const t of entries) {
      if (!(t && typeof t.id === 'string' && typeof t.secretHash === 'string' && typeof t.hostId === 'string' && t.expiresAt > this.now())) continue;
      if (t.spent === true) {
        const { id, secretHash, hostId, actor = null, spentAt, expiresAt } = t;
        this.spent.set(id, { id, secretHash, hostId, actor, spentAt, expiresAt });
      } else {
        const { id, secretHash, hostId, actor = null, runAs = null, mintedAt, expiresAt } = t;
        const on = madeOnShape(t.madeOn);
        this.tokens.set(id, { id, secretHash, hostId, actor, runAs, mintedAt, expiresAt, ...(on ? { madeOn: on } : {}) });
      }
    }
  }

  /** @param {unknown} token */
  #parts(token) {
    const raw = typeof token === 'string' ? token.trim() : '';
    if (!JOIN_TOKEN_PATTERN.test(raw)) return null;
    const [, id, secret] = raw.split('_');
    return { id, secret };
  }

  #sweep() {
    const now = this.now();
    for (const [id, t] of this.tokens) if (t.expiresAt <= now) this.tokens.delete(id);
    for (const [id, t] of this.spent) if (t.expiresAt <= now) this.spent.delete(id);
  }
}

/**
 * The one line that installs a box and joins it with a join token.
 *
 *     curl -fsSL https://fleet.example/install | sudo FLEETWRIGHT_HOST_ID=build-3 FLEETWRIGHT_JOIN_TOKEN=fwj_… /bin/sh
 *
 * THE TOKEN IS IN THE ENVIRONMENT, NEVER THE URL, for the pin's reason
 * (enrollment.js installCommand): a query string lands in the coordinator's
 * request log and would make the shim carry a secret. `/bin/sh` by its path,
 * for the same reason the pin's line names it.
 *
 * THE NAME RIDES WITH IT, so the box dials as the machine it is about to be
 * from its first start, even when the fleet cannot be reached yet and the
 * sidecar is still trying its token (src/fleet/host/vm-join.js). The
 * coordinator holds the token to that name whatever the line says. Unquoted,
 * like the account: the host-id and account patterns allow nothing a shell
 * reads, and a value outside either gives no line at all.
 *
 * Null when this coordinator publishes no installer, or does not know its
 * own address (C-5: a line that would fail is worse than none).
 *
 * @param {{ origin: string|null|undefined, installUrl: string|null|undefined, token: string, hostId: string, runAs?: string|null }} spec
 * @returns {string|null}
 */
export function joinInstallCommand({ origin, installUrl, token, hostId, runAs = null }) {
  const env = lineEnv({ origin, installUrl, token, hostId, runAs });
  return env && `curl -fsSL ${env.base}/install | sudo ${env.vars} /bin/sh`;
}

/**
 * The same line as a cloud-init user-data document, for a machine that should
 * join at its first boot. runcmd runs as root, so no sudo; it runs after the
 * network is up, and if the fleet cannot be reached even so, the sidecar keeps
 * the token and tries again until it is answered.
 *
 * Single-quoted in the YAML, which nothing in the line can close: every value
 * in it is hex, a URL origin, or matches a pattern with no quote in it.
 *
 * @param {{ origin: string|null|undefined, installUrl: string|null|undefined, token: string, hostId: string, runAs?: string|null }} spec
 * @returns {string|null}
 */
export function joinCloudConfig({ origin, installUrl, token, hostId, runAs = null }) {
  const env = lineEnv({ origin, installUrl, token, hostId, runAs });
  if (!env || env.base.includes("'")) return null;
  return `#cloud-config\nruncmd:\n  - 'curl -fsSL ${env.base}/install | ${env.vars} /bin/sh'\n`;
}

/** @param {{ origin: string|null|undefined, installUrl: string|null|undefined, token: string, hostId: string, runAs?: string|null }} spec */
function lineEnv({ origin, installUrl, token, hostId, runAs }) {
  if (!canInstall({ origin, installUrl })) return null;
  if (!JOIN_TOKEN_PATTERN.test(String(token)) || !HOST_ID_PATTERN.test(String(hostId))) return null;
  if (runAs !== null && runAs !== undefined && !RUN_AS_PATTERN.test(String(runAs))) return null;
  const base = new URL(String(origin)).origin;
  const user = runAs ? `FLEETWRIGHT_USER=${runAs} ` : '';
  return { base, vars: `${user}FLEETWRIGHT_HOST_ID=${hostId} FLEETWRIGHT_JOIN_TOKEN=${token}` };
}
