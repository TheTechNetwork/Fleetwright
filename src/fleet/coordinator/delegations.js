// What people signed on their phones to let the fleet act in their name while
// they are not there to sign (docs/signed-intents.md, "Delegations").
//
// WHY THE COORDINATOR KEEPS THEM. A box that takes only what a person signed
// refuses anything the coordinator sends on its own: a machine kept ready, a
// sign-in finished after the phone handed over, an MCP client's call, a start
// held until a runner joins. Each of those has a person behind it who said yes
// earlier, and a delegation is that yes, signed. The coordinator keeps it and
// carries it with the intents it covers; the box checks it exactly as it checks
// a signature, against the minter's key list, so keeping one here gives the
// coordinator nothing the person did not sign.
//
// WHAT IS NOT CHECKED HERE is the signature: this side has no key list it could
// trust, and a delegation that does not hold is refused by the box anyway.
// What is checked is the shape, and that it is the asking person's own: one
// member cannot file a delegation in another's name, which matters to an honest
// coordinator because it would carry it.
//
// BOUNDED as every Durable Object value here is (test/do-key-bounds.test.js):
// MAX_DELEGATIONS_PER_PERSON live ones a person, MAX_DELEGATION_STORE_BYTES
// in all, refused past either rather than dropping a live one to make room, and
// a delegation that has run out is swept on every change. Those are rules for
// taking one in (`put`). What was taken comes back from storage whole
// (`restore`): put through `put` again, a grant renewed after its pair had
// been counted could find the allowance full and be dropped with nobody told.
//
// ONE GRANT MADE BOTH WAYS IS ONE DELEGATION (protocol 27, `twins`). A
// phone that cannot tell that every box speaks 27 signs a grant twice, once
// for the fleet and once without it, and sends both. The two are counted as
// one of the eight, revoked together by a phone that asks for them as one
// (`rowsFor`, `remove`), and never parted to make room: counted apart, a
// person with an MCP client and machines kept ready had six of eight gone,
// and a request the fleet placed could push out the other form of its own
// grant. Nor parted by renewing one form of them (`put`): a renewal made
// for the fleet takes the other form with it, and one made without leaves
// the form made for the fleet where it is.
//
// A SESSION'S GRANT TO START SESSIONS (`spawn`, protocol 26) is kept here
// too, under rules of its own: an allowance of MAX_SPAWN_GRANTS_PER_PERSON
// beside the other eight, never given way to make room, seven days at most,
// and carried only with a request the fleet makes for that tree (`cover`,
// below). Each is the person's word for one session they started, so two of
// them are never the same cover however alike they look.

import { actorEmail, delegationGap, delegationShape } from '../protocol/intent-signature.js';
import { MAX_SPAWN_GRANTS_PER_PERSON, SPAWN_GRANT_MAX_MS } from '../protocol/spawn.js';

/** Live delegations one person may keep here. */
export const MAX_DELEGATIONS_PER_PERSON = 8;
/** The whole store, serialised, stays under one Durable Object value. */
export const MAX_DELEGATION_STORE_BYTES = 100_000;
/** One that runs this long or less was signed for a moment, and gives way when a person's allowance is full. */
export const SHORT_DELEGATION_MS = 60 * 60_000;
/**
 * How far apart the two forms of one grant may have been signed (`twins`).
 * Each is signed in its own moment, and the form a placed request does not
 * carry is kept a round trip ahead of the one it does.
 */
export const TWIN_SIGNED_WITHIN_MS = 60_000;

/**
 * Do two grants cover the same thing: the same verbs, boxes and parameters,
 * and both with a list of members or both with none?
 *
 * WHETHER IT NAMES MEMBERS IS PART OF IT. That was left out, so the grant a
 * person made after picking a member took the place of the one that named
 * none, and the one that named none was the only one a box from before the
 * field could read (`cover`, below): every call to such a box then went with
 * a grant it called badly signed. A grant with no list and one with an empty
 * list are different grants too, because the list is in the bytes that were
 * signed.
 *
 * WHETHER IT WAS MADE FOR THE FLEET IS PART OF IT TOO (protocol 27), for
 * the same reason: a box from before 27 can read only the one made without.
 *
 * WHICH MEMBERS IT NAMES IS NOT. For a while it was, and allowing again with
 * fewer members stopped narrowing anything: a person who allowed Debbie and
 * Loose, turned Loose off and allowed again kept both grants, and a start
 * as Loose was still carried under the first. Every different selection was
 * also one more of the eight a person may keep, so the ninth was refused. A
 * newer list is the person saying who it is now, and takes the older one's
 * place, as it did before the field was compared at all.
 *
 * @param {import('../protocol/intent-signature.js').Grant} a @param {import('../protocol/intent-signature.js').Grant} b
 */
function sameCover(a, b) {
  // A SPAWN GRANT IS FOR ONE TREE, the session its person started with it,
  // and a second session's grant looks exactly like the first's but for that.
  // Renewed only by one for the same tree.
  const key = (/** @type {import('../protocol/intent-signature.js').Grant} */ g) => JSON.stringify([
    [...g.verbs].sort(), [...g.hosts].sort(), Object.entries(g.match).sort(([x], [y]) => (x < y ? -1 : 1)),
    g.members !== undefined, g.spawn?.tree ?? null, g.fleet !== undefined,
  ]);
  return key(a) === key(b);
}

/**
 * Are these the two forms of one grant: one made for the fleet and one made
 * without it (protocol 27), and otherwise the same permission? The same
 * verbs, boxes and parameters, the same members or none, as long a life,
 * and signed within TWIN_SIGNED_WITHIN_MS of each other. Never a spawn grant,
 * which a phone makes one way only, for one tree. The person is the same
 * because both are in that person's list.
 *
 * NOT `sameCover` WITHOUT THE FLEET. That keeps a renewal from piling up
 * beside what it renews; this is narrower on purpose, because two of these
 * are revoked as one: a month's grant made a week apart from another, one
 * of them with the fleet, is two delegations, each revoked by itself.
 *
 * @param {import('../protocol/intent-signature.js').Grant} a @param {import('../protocol/intent-signature.js').Grant} b
 */
function twins(a, b) {
  if (a.spawn || b.spawn || (a.fleet === undefined) === (b.fleet === undefined)) return false;
  const key = (/** @type {import('../protocol/intent-signature.js').Grant} */ g) => JSON.stringify([
    [...g.verbs].sort(), [...g.hosts].sort(), Object.entries(g.match).sort(([x], [y]) => (x < y ? -1 : 1)),
    g.members === undefined ? null : [...g.members].sort(), g.expires - g.issuedAt,
  ]);
  return key(a) === key(b) && Math.abs(a.issuedAt - b.issuedAt) <= TWIN_SIGNED_WITHIN_MS;
}

/**
 * @typedef {{ grant: import('../protocol/intent-signature.js').Grant, sig: string, kid: string }} Delegation
 */

/**
 * The other form of `d` among `list`, or null (`twins`). There is at most
 * one: two forms alike enough to be twins of `d` would be the same cover,
 * and the newer takes the older's place (`put`).
 *
 * @param {Delegation[]} list @param {Delegation} d
 */
function twinIn(list, d) {
  return list.find((x) => x !== d && twins(x.grant, d.grant)) ?? null;
}

/**
 * How many of a person's eight these take: each grant but a spawn grant,
 * the two forms of one grant once.
 *
 * @param {Delegation[]} list
 */
function counted(list) {
  const plain = list.filter((x) => !x.grant.spawn);
  return plain.length - plain.filter((x) => x.grant.fleet !== undefined && twinIn(plain, x)).length;
}

export class Delegations {
  /** @param {{ now?: () => number, log?: { error: Function } }} [opts] */
  constructor({ now = () => Date.now(), log = console } = {}) {
    this.now = now;
    this.log = log;
    /** @type {Map<string, Delegation[]>} email → that person's, soonest to run out first */
    this.byPerson = new Map();
  }

  #sweep() {
    const t = this.now();
    for (const [email, list] of this.byPerson) {
      const live = list.filter((d) => d.grant.expires >= t);
      if (live.length) this.byPerson.set(email, live);
      else this.byPerson.delete(email);
    }
  }

  /**
   * Keep one a person sent. Replaces one with the same id.
   *
   * @param {string} email  who is asking, as their credential says
   * @param {unknown} raw
   * @returns {{ ok: true, id: string, twin?: true } | { ok: false, error: { code: string }, text: string }}
   *   `twin` when it is the other form of a grant kept already (`twins`)
   */
  put(email, raw) {
    const who = actorEmail(email);
    const d = delegationShape(raw);
    if (!who || !d) return { ok: false, error: { code: 'bad_params' }, text: 'That is not a delegation in the shape a box takes.' };
    if (actorEmail(d.grant.actor) !== who) {
      return { ok: false, error: { code: 'not_yours' }, text: `That delegation is ${d.grant.actor}’s, and you are signed in as ${who}.` };
    }
    this.#sweep();
    if (d.grant.expires < this.now()) return { ok: false, error: { code: 'stale' }, text: 'That delegation has already run out.' };
    // A SESSION'S GRANT RUNS A WEEK AT MOST (C14). The box refuses a longer
    // one too (delegationGap); kept here, it would be carried and refused at
    // every child, so it is refused once, now.
    if (d.grant.spawn && d.grant.expires - d.grant.issuedAt > SPAWN_GRANT_MAX_MS) {
      return { ok: false, error: { code: 'bad_params' }, text: 'A grant to start sessions lasts seven days at most.' };
    }
    // A RENEWAL REPLACES WHAT IT RENEWS: one covering exactly the same verbs,
    // boxes and parameters as one kept already is the same permission for
    // longer, and keeping both would only fill the person's allowance. So
    // does one that names other members than the one it follows (sameCover).
    const kept = this.byPerson.get(who) ?? [];
    const replaced = kept.filter((x) => x.grant.id === d.grant.id || sameCover(x.grant, d.grant));
    // AND THE OTHER FORM OF WHAT IT RENEWS GOES WITH IT, when that was kept
    // both ways (`twins`). Left, it was no longer the other form of
    // anything, an hour on, and counted one more: a person at eight had
    // nine, every pair could be parted the same way, and the ninth was the
    // one a restart dropped. The phone renews both ways, so the other
    // renewal follows as the other form of this one, and needs no room. One
    // that is the other form of this renewal too is kept: the same pair,
    // sent again.
    //
    // BUT A RENEWAL MADE WITHOUT THE FLEET NEVER TAKES THE FORM MADE FOR IT.
    // A second device on an app from before 27 renews only the form without,
    // and taking the fleet form with that left only the grant for every box,
    // which a box pinned to its fleet refuses (intent-signature.js,
    // `fleet-required`): whether such a box took what the person allowed
    // then turned on which device had renewed last. The fleet form stays.
    // Where the renewal is its other form too, they are one pair still; where
    // it is not, the two count apart (`apart`).
    /** @type {Delegation[]} */
    const parted = [];
    let apart = false;
    for (const x of replaced) {
      const its = twinIn(kept, x);
      if (!its || replaced.includes(its) || twins(its.grant, d.grant)) continue;
      if (its.grant.fleet !== undefined && d.grant.fleet === undefined) apart = true;
      else parted.push(its);
    }
    let others = kept.filter((x) => !replaced.includes(x) && !parted.includes(x));
    // SO IT NEEDS NO ROOM: it takes the place of what it renews. Refused
    // room, the daily renewal of machines kept ready failed at a full
    // allowance. Except one that leaves a fleet form apart: that counts one
    // more than the pair it renewed, and needs room as a new grant does,
    // refused at a full allowance with the pair left as it was.
    const renews = replaced.length > 0 && !apart;
    // ITS OWN ALLOWANCE, AND IT NEVER GIVES WAY (C15): a spawn grant is what
    // a running session may start children under, and dropping one to make
    // room would strand that session's work mid-tree.
    if (d.grant.spawn) {
      if (others.filter((x) => x.grant.spawn).length >= MAX_SPAWN_GRANTS_PER_PERSON) {
        return { ok: false, error: { code: 'too_many' }, text: `You have ${MAX_SPAWN_GRANTS_PER_PERSON} sessions that may start others already. Revoke one under You › Delegations first.` };
      }
    } else if (!renews && !twinIn(others, d) && counted(others) >= MAX_DELEGATIONS_PER_PERSON) {
      // A SHORT ONE GIVES WAY: a phone signs one for each request the fleet
      // places, for ten minutes, and the one nearest its end costs at worst a
      // request sent again. A standing one is never dropped to make room.
      // Both forms of it go, which is what makes the room; and the other
      // form of the one being kept is never among them, because one whose
      // other form is kept already needs no room at all.
      const short = others.filter((x) => !x.grant.spawn && x.grant.expires - x.grant.issuedAt <= SHORT_DELEGATION_MS);
      if (!short.length) {
        return { ok: false, error: { code: 'too_many' }, text: `You keep ${MAX_DELEGATIONS_PER_PERSON} delegations already. Revoke one you no longer need first.` };
      }
      const nearest = short.reduce((a, b) => (a.grant.expires <= b.grant.expires ? a : b));
      const its = twinIn(others, nearest);
      others = others.filter((x) => x !== nearest && x !== its);
    }
    const next = [...others, d].sort((a, b) => a.grant.expires - b.grant.expires);
    const prior = this.byPerson.get(who);
    this.byPerson.set(who, next);
    if (JSON.stringify(this.serialise()).length > MAX_DELEGATION_STORE_BYTES) {
      if (prior) this.byPerson.set(who, prior);
      else this.byPerson.delete(who);
      return { ok: false, error: { code: 'full' }, text: 'The fleet keeps as many delegations as it has room for. Ask whoever runs it, or revoke one first.' };
    }
    return { ok: true, id: d.grant.id, ...(twinIn(next, d) ? { twin: true } : {}) };
  }

  /**
   * Stop carrying one. With `pairs`, from a phone that lists a grant made
   * both ways as one (`rowsFor`), the other form goes too (`twins`): the
   * person revoked a delegation, and it is one. Without, only the one named:
   * an app from before pairs lists each form as a row and revokes each at
   * the minter by itself, so taking both here on the first would stop this
   * side carrying a form the minter was never asked to revoke. The box stops
   * taking either only when the minter lists it as revoked, which the phone
   * asks for itself: this is the honest half.
   *
   * @param {string} email @param {string} id @param {{ pairs?: boolean }} [opts]
   */
  remove(email, id, { pairs = false } = {}) {
    const who = actorEmail(email);
    const list = who ? this.byPerson.get(who) : undefined;
    if (!who || !list) return false;
    const named = list.find((d) => d.grant.id === id);
    if (!named) return false;
    const its = pairs ? twinIn(list, named) : null;
    const left = list.filter((d) => d !== named && d !== its);
    if (left.length) this.byPerson.set(who, left);
    else this.byPerson.delete(who);
    return true;
  }

  /** @param {string} email */
  forget(email) {
    const who = actorEmail(email);
    return who ? this.byPerson.delete(who) : false;
  }

  /**
   * Every grant a person keeps, each form of one made both ways by itself:
   * what the coordinator looks a grant up in by its id.
   *
   * @param {string} email
   */
  listFor(email) {
    this.#sweep();
    const who = actorEmail(email);
    return who ? (this.byPerson.get(who) ?? []).map((d) => ({ ...d.grant })) : [];
  }

  /**
   * A person's delegations, for their app to list.
   *
   * WITH `pairs`, asked for by a phone that revokes both forms of a grant
   * made both ways: one row each, the form made for the fleet standing for
   * the pair (`twins`), with `twin`, unsigned, beside it: the other form's id
   * and when it runs out, for the phone to revoke at the minter too.
   *
   * WITHOUT, each form a row of its own, as before pairs. An app from before
   * them reads no `twin`: listed one row for two, it revoked one id at the
   * minter, the fleet stopped carrying both, and the other stayed good at
   * every box for as long as it was signed for. Listed both, it revokes both,
   * each by itself (`remove`). Counted as one of the eight either way.
   *
   * @param {string} email @param {{ pairs?: boolean }} [opts]
   * @returns {Array<import('../protocol/intent-signature.js').Grant & { twin?: { id: string, expires: number } }>}
   */
  rowsFor(email, { pairs = false } = {}) {
    this.#sweep();
    const who = actorEmail(email);
    const list = who ? this.byPerson.get(who) ?? [] : [];
    if (!pairs) return list.map((d) => ({ ...d.grant }));
    return list.flatMap((d) => {
      const its = twinIn(list, d);
      if (!its) return [{ ...d.grant }];
      return d.grant.fleet === undefined ? [] : [{ ...d.grant, twin: { id: its.grant.id, expires: its.grant.expires } }];
    });
  }

  /**
   * Every live spawn grant, for the spawn record to keep its counts and roots
   * to (org-spawning.js): what it holds of a grant that went goes with it.
   *
   * @returns {Array<{ person: string, id: string, tree: string }>}
   */
  liveSpawns() {
    this.#sweep();
    return [...this.byPerson].flatMap(([person, list]) => list.flatMap((d) => (d.grant.spawn ? [{ person, id: d.grant.id, tree: d.grant.spawn.tree }] : [])));
  }

  /**
   * This person's live grant for this tree, or null: what a session in the
   * tree asks under (core.js, a session's ask).
   *
   * @param {string} email @param {string} tree
   * @returns {Delegation|null}
   */
  spawnFor(email, tree) {
    this.#sweep();
    const who = actorEmail(email);
    if (!who) return null;
    return (this.byPerson.get(who) ?? []).find((d) => d.grant.spawn?.tree === tree) ?? null;
  }

  /**
   * The delegation to carry with this intent to this box, or null. The one that
   * runs out soonest, which is the narrowest a phone made for the moment
   * before a standing one.
   *
   * NEVER ONE THAT NAMES MEMBERS, TO A BOX FROM BEFORE THE FIELD
   * (`readsMembers` false). `members` is in the bytes a phone signs, and a
   * box that has never heard of it rebuilds those bytes without it: it finds
   * the signature does not hold, for every verb, and says the request "was
   * changed after it was signed", which nobody did. Such a box is carried a
   * grant with no list or none at all, and the caller says why when the only
   * grant that covers is one it cannot read (core.js, `send`).
   *
   * NOR ONE MADE FOR THE FLEET (`fleet` on the grant, protocol 27), TO A BOX
   * THAT CANNOT CHECK IT (`readsFleet` false: from before 27, or not told
   * this fleet, or pinned to another), for the same reason: the fleet is in
   * the bytes. And to one that can, that one before any made without.
   *
   * NOR, WITH `anyHost` false, ONE FOR EVERY BOX (`hosts: ['*']`): what a
   * box pinned to a fleet takes made without it is a grant that names it
   * (host/intent-keys.js), and the caller asks this of a box that may be
   * pinned and has not yet been told this fleet (core.js, `send`).
   *
   * AND FIRST ONE THAT NAMES THE MEMBER A SESSION RUNS AS (`asMember`), when
   * the intent is about such a session: a box that takes only signed requests
   * refuses a grant that does not name it (docs/members.md), and a person may
   * hold one of each.
   *
   * A SPAWN GRANT ONLY FOR ITS OWN TREE, AND THEN NOTHING ELSE (`tree`): it
   * is a candidate only when the fleet is making a request for that tree's
   * session, and then it is the only one. Chosen for anything else, a
   * person's own MCP `stop` could go under it and be refused by the box as
   * outside the tree; and a request for the tree must never go under an MCP
   * grant, which would let it past the limits the tree is held to.
   *
   * @param {{ actor?: string, verb: string, params?: Record<string, unknown> }} intent
   * @param {string} host
   * @param {{ readsMembers?: boolean, readsFleet?: boolean, anyHost?: boolean, asMember?: string|null, tree?: string|null }} [box]
   * @returns {Delegation|null}
   */
  cover(intent, host, { readsMembers = true, readsFleet = true, anyHost = true, asMember = null, tree = null } = {}) {
    const who = actorEmail(intent.actor);
    if (!who) return null;
    const t = this.now();
    const covering = (this.byPerson.get(who) ?? []).filter((d) => (tree ? d.grant.spawn?.tree === tree : !d.grant.spawn)
      && delegationGap(d.grant, intent, host, t) === null && (readsMembers || d.grant.members === undefined) && (readsFleet || d.grant.fleet === undefined)
      && (anyHost || !d.grant.hosts.includes('*')));
    // THE ONE MADE FOR THE FLEET FIRST, to a box that can check it. A phone
    // that still sees a box below 27 sends a grant both ways (with the fleet
    // and without), and the coordinator keeps both (sameCover); the one
    // without is for those boxes, and is what a box pinned to a fleet may
    // refuse (host/intent-keys.js). Order otherwise as kept.
    const ordered = readsFleet ? [...covering.filter((d) => d.grant.fleet !== undefined), ...covering.filter((d) => d.grant.fleet === undefined)] : covering;
    return (asMember ? ordered.find((d) => (d.grant.members ?? []).includes(asMember)) : null) ?? ordered[0] ?? null;
  }

  serialise() {
    return [...this.byPerson.entries()];
  }

  /**
   * What `serialise` wrote, back as it was taken.
   *
   * NOT THROUGH `put`. Everything here was admitted once, under the rules
   * for taking one in; applied again, they are a second judgement on the
   * same grants with the allowance already full of them. A fleet form
   * renewed beside a pair was the ninth, refused `too_many` with nobody
   * told, and what was left was the form a box pinned to its fleet refuses.
   * So nothing is refused here but what is not a delegation of the person
   * it is filed under, and what has run out is swept as it always is.
   *
   * THE BYTE BOUND HOLDS STILL, being what keeps the store one Durable
   * Object value, and `put` never wrote past it. Should a store come back
   * wider (a bound lowered since it was written), the ones nearest their
   * end go until it fits, each logged as an error, because a box would then
   * refuse what the person allowed and somebody has to be able to say why.
   *
   * @param {unknown} rows
   */
  restore(rows) {
    this.byPerson.clear();
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!Array.isArray(row) || typeof row[0] !== 'string' || !Array.isArray(row[1])) continue;
      const who = actorEmail(row[0]);
      /** @type {Delegation[]} */
      const kept = [];
      for (const raw of row[1]) {
        const d = delegationShape(raw);
        if (who && d && actorEmail(d.grant.actor) === who) kept.push(d);
        else this.log.error(`delegations: dropped one filed under ${row[0]} on restore: it is not a delegation of that person in the shape a box takes`);
      }
      if (who && kept.length) this.byPerson.set(who, [...(this.byPerson.get(who) ?? []), ...kept].sort((a, b) => a.grant.expires - b.grant.expires));
    }
    this.#sweep();
    while (this.byPerson.size && JSON.stringify(this.serialise()).length > MAX_DELEGATION_STORE_BYTES) {
      const [email, list] = [...this.byPerson].reduce((a, b) => (a[1][0].grant.expires <= b[1][0].grant.expires ? a : b));
      const [gone, ...left] = list;
      if (left.length) this.byPerson.set(email, left);
      else this.byPerson.delete(email);
      this.log.error(`delegations: dropped ${email}'s ${gone.grant.id} on restore: the store came back wider than ${MAX_DELEGATION_STORE_BYTES} bytes, and it ran out soonest. The fleet no longer carries it, so a box that takes only signed requests refuses what it covered until it is allowed again`);
    }
  }
}
