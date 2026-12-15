// Which machines are in this fleet, and how each one proves it.
//
// Separate from registry.js on purpose, and the distinction is the oldest rule
// in this project: registry.js is a CACHE of what hosts report and is never the
// authority. This file is the opposite — it is the authority on which hosts
// exist at all, it is written only by enrolment and revocation, and nothing a
// host says can change it.
//
// Before this, every host presented the same FLEETWRIGHT_HOST_TOKEN. That one
// string meant the fleet could not tell two machines apart, could not remove
// one without re-keying all of them, and had nothing to encrypt a secret to.
// Three separate problems with one cause: hosts had no identity.
//
// A host now has a keypair. It keeps the private half in a file only it can
// read; the coordinator keeps the public half and a name. Connecting means
// signing a challenge, so nothing reusable crosses the wire — a captured
// connection yields a signature over a nonce that will never be accepted again.

import { fingerprint, verify, signingInput } from '../crypto.js';
import { randomInt } from './random.js';
import { emailOf } from './enrollment.js';
import { madeOnShape } from '../protocol/lasting.js';

/** How long a challenge is worth answering. Generous for a slow link, far
 *  short of anything worth replaying. */
const CHALLENGE_TTL_MS = 120_000;

/**
 * How long a revoked host's row is kept, and how many live ones fit.
 *
 * THIS IS THE STORE THAT GROWS ON ITS OWN. `revoke` marks rather than removes,
 * and `ephemeralHostRetired` revokes every temporary machine as it goes — so a
 * fleet using the runner work leaves one permanent row per machine it has ever
 * borrowed, without anybody doing anything. Every row is serialised into a
 * single Durable Object value, and DO storage refuses one over 128KiB; past
 * that, `storage.put` throws and keeps throwing (#351).
 *
 * A row is not small either: `publicJwk` is a P-256 key, so this is hundreds of
 * bytes per machine rather than tens.
 *
 * Dropping a revoked host's row removes no access — the key it holds is already
 * refused — and `list()` filters revoked rows out, so nothing on a screen loses
 * an entry. What it removes is the record that the machine was ever here, which
 * the event ring keeps.
 *
 * READMISSION IS THE ONE THING THIS MUST NOT BREAK. A swept host is no longer
 * "revoked", it is unknown, so re-enrolling it becomes an ordinary enrolment
 * with an unbound pin rather than a readmission needing a pin minted for that
 * name. Thirty days is chosen so that a machine somebody deliberately removed
 * stays deliberately removed for far longer than anyone would take to notice.
 */
const REVOKED_RETENTION_MS = 30 * 24 * 3_600_000;
const MAX_LIVE_HOSTS = 200;
/**
 * AND HOW MANY OF THEM ONE PERSON MAY ADD. The ceiling above was the only one,
 * and a member can mint as many pins as they like one after another, so one
 * member enrolled 200 permanent hosts and every other enrolment in the fleet,
 * runners and VMs included, was refused until an admin revoked them one at a
 * time (third Workers audit). Checked first, so reaching a limit only ever
 * refuses the person who reached it, as the credential store's does.
 *
 * Twenty-five: the twenty machines one person's tickets can have on their way
 * at once (runner-tickets.js) with room for a few boxes of their own, and
 * eight people at their share before the fleet is full. An operator's boxes
 * are the fleet's rather than anybody's share of it (actsFor), so they are
 * not counted.
 */
const MAX_LIVE_HOSTS_PER_PERSON = 25;

// NONCES ARE NOT STORED. They are minted, and the coordinator recognises its own.
//
// They were stored, in a ring of eight per host, and that was wrong in a way
// that took a reproduction to see. The challenge endpoint cannot be
// authenticated — asking for a nonce is what an unauthenticated party does in
// order to authenticate — so anybody could ask for one, and every ask pushed
// an entry into the ring of whichever host id they named. Nine asks evicted the
// nonce an honest host was in the middle of signing. The machine then failed
// its handshake, retried, and was evicted again, for as long as the flood
// lasted; and because the eviction is indistinguishable from a bad answer, it
// was told "the signature does not match the enrolled key" — which sends an
// operator to re-key a machine whose key is perfectly good.
//
// A ring made that cost nine requests instead of one. It did not make it
// impossible, and the comment claiming it did was wrong.
//
// So: a nonce carries its own proof that we issued it. `<issuedAt>.<random>.<mac>`,
// where the mac is HMAC-SHA-256 over the first two parts and the host id, under
// a secret this coordinator generates and keeps. Verifying is recomputing it.
// There is no per-host state, so there is nothing to evict, nothing to grow,
// and no index into an array to go stale across an await.
//
// Replay still has to be stopped, and that DOES need memory — but only of
// nonces that were actually SPENT, which requires the private key. An attacker
// cannot make that set grow; only real hosts connecting can, and they connect
// on the order of once a minute.
const NONCE_SECRET_BYTES = 32;

/**
 * @typedef {object} EnrolledHost
 * @property {string} hostId
 * @property {any} publicJwk
 * @property {string} fingerprint    short, for humans reading a list
 * @property {string|null} enrolledBy
 * @property {string|null} [owner]  the person an EPHEMERAL host belongs to
 * @property {number} enrolledAt
 * @property {number|null} lastSeenAt
 * @property {number|null} revokedAt
 * @property {boolean} [ephemeral]  expected to vanish; see docs/ephemeral-hosts.md
 * @property {number|boolean} [handBackPending]  left the operator's tier while away,
 *   and is asked for back what it held then on its next report (core.js #forgetPerson):
 *   when it left, so it is asked for the people in the fleet then and nobody
 *   since (core.js #handBack), or `true` from before that was kept
 * @property {number} [forgetFrom]  one of the fleet's own boxes that has not yet
 *   said it forgot somebody removed since this moment (core.js #forgetOnBoxes),
 *   asked on its next report and cleared by its own yes
 * @property {'ticket'|'runner-token'} [admittedBy]  for a RUNNER, which claim said
 *   whose it is: a ticket the fleet minted for one dispatch, or a reusable runner
 *   token whoever presses Run workflow spends
 * @property {string} [actorId]  for a RUNNER, the GitHub account id that started its job
 * @property {string} [runId]  for a RUNNER, the Actions run it is, from GitHub's own job
 *   token: what `endrunner` cancels (core.js #runnerToEnd)
 * @property {{ kind: 'proxmox'|'xo', address: string }} [madeOn]  a LASTING MACHINE
 *   (protocol 32): the hypervisor the fleet made it on, from the join token it
 *   spent (join-tokens.js), which is what its page and its Remove read
 */

/**
 * WHO A HOST MAY ACT FOR, read from how it was admitted and from nothing it
 * says about itself.
 *
 * Null is a box the fleet's operator runs, which may hold anybody's
 * credentials and do anybody's errands: one enrolled with the admin token (no
 * actor, or one that names nobody) or by a person who is an admin. Otherwise
 * it is the one person the host acts for — the owner of a temporary host, the
 * member who enrolled a permanent box with a pin they minted, or the person
 * who let a pool's own machine in (`holder:<email>`).
 *
 * "Permanent" never meant "the operator's". Any member can mint a host pin
 * (POST /api/enroll asks for no admin), so a box another member enrolled was
 * sent a member's pasted GitHub token, the fleet's OAuth client secrets, the
 * admin's sealed hypervisor sign-in and another member's VM ticket, because
 * every one of those paths asked only whether the box was ephemeral. SEC-HOST-1
 * in docs/security.md: a host holds credentials for nobody but the people who
 * chose it.
 *
 * Decided when a host connects, from the enrolment and the client store, and
 * carried on its registry entry as `actsFor` (core.js hostConnected), because
 * placement can see the registry and not the enrolment.
 *
 * @param {EnrolledHost|null} enrolled
 * @param {(email: string) => boolean} isAdmin
 * @returns {string|null}
 */
export function actsFor(enrolled, isAdmin) {
  if (!enrolled) return null;
  // Its owner alone, admin or not: a runner is placed only for the person who
  // asked for it. A temporary host with no owner came from an admin-token pin,
  // which is the operator's.
  if (enrolled.ephemeral) return emailOf(enrolled.owner);
  const person = personOf(enrolled);
  return person && !isAdmin(person) ? person : null;
}

/**
 * The person whose machine this is: the owner of a temporary host, otherwise
 * whoever's pin or phone let it in. Null when that names nobody, the admin
 * token or a repository's runner.
 *
 * @param {{ ephemeral?: boolean, owner?: string|null, enrolledBy?: string|null }} enrolled
 */
function personOf(enrolled) {
  if (enrolled.ephemeral) return emailOf(enrolled.owner);
  const by = String(enrolled.enrolledBy || '');
  return emailOf(by.startsWith('holder:') ? by.slice('holder:'.length) : by);
}

/**
 * May this host hold what belongs to `email`, or be asked to act with it? An
 * operator's box may for anyone, any other host only for its one person, and
 * a caller who names nobody (the break-glass token) reaches the operator's
 * boxes alone. A registry entry with no `actsFor` is one connected without an
 * enrolment, which only tests do.
 *
 * @param {{ actsFor?: string|null }|null|undefined} host
 * @param {string|null|undefined} email
 */
export function mayActFor(host, email) {
  const person = host?.actsFor ?? null;
  if (person === null) return true;
  return emailOf(email) === person;
}

/**
 * May this person administer this box: change its release channel, image or
 * labels, update, upgrade or reboot it, or read its service journal? Each
 * reaches everybody's work on the box, so the admin and the break-glass token
 * (no requester) may on any box, and a member only on one that acts for them
 * alone, which holds nobody's work but theirs. An operator's box acts for
 * anyone, so it is not one of those.
 *
 * One rule in one place, because two places ask it: placement (scheduler.js),
 * which refuses or leaves a box out, and the snapshot (core.js), which tells a
 * phone where those controls do something so it draws them only there.
 *
 * @param {{ actsFor?: string|null }|null|undefined} host  a registry entry, which carries actsFor
 * @param {{ email?: string|null, admin?: boolean }|null|undefined} requester
 */
export function administers(host, requester) {
  if (!requester || requester.admin) return true;
  return Boolean(host?.actsFor) && mayActFor(host, requester.email);
}

/**
 * May this box run this person's session: start one, or resume one? On a box
 * whose sessions are sandboxed, anyone it acts for (mayActFor, asked
 * separately). On a box that runs them directly, only someone who administers
 * it, because there a session is a tmux pane under the service user, which
 * owns the loopback token, the hub, the tmux server and every person's
 * credentials on the box. A member who could start one there would hold all of
 * that, as any actor, without escaping anything (docs/security.md G8).
 *
 * THE BOX'S OWN WORD, `health.sandboxed`, and only `true` counts. A box too old
 * to send it has not said, which is cannot tell (C-5) and never "sandboxed":
 * the `sandbox` field beside it does not answer the question, because a
 * sidecar from before #681 sent a variant and an image whether or not the box
 * used them. So an older box takes members' work again when it is updated and
 * says so, and until then only from those who administer it.
 *
 * One rule in one place, for the reason administers is: placement refuses or
 * leaves a box out by it (scheduler.js), and the snapshot (core.js) tells a
 * phone where a start would land by it.
 *
 * @param {{ actsFor?: string|null, health?: { sandboxed?: unknown }|null }|null|undefined} host  a registry entry
 * @param {{ email?: string|null, admin?: boolean }|null|undefined} requester
 */
export function runsSessionsFor(host, requester) {
  return administers(host, requester) || host?.health?.sandboxed === true;
}

/**
 * Whose a session is, as far as the fleet believes the box that reported it.
 *
 * `createdBy` arrives in a health frame or a reply, so it is the box's own
 * word, and a box a member enrolled with a pin they minted could name another
 * member as the creator of a session of its own. Believed as said, that
 * session was listed as the other member's, took their writefile and readfile,
 * and made their stop on a real session elsewhere ambiguous. A box speaks only
 * for the people it may act for (mayActFor); a creator it may not speak for is
 * filed under the one person it does act for, who controls it and wrote it.
 * No creator stays nobody's, which everywhere means the fleet's.
 *
 * Applied once, where a report enters the registry (registry.js) and where a
 * fan-out reply is merged (core.js), so every reader gets the same answer.
 *
 * @param {{ actsFor?: string|null }|null|undefined} host
 * @param {unknown} createdBy
 * @returns {string|null}
 */
export function believedCreator(host, createdBy) {
  if (createdBy === null || createdBy === undefined) return null;
  const said = String(createdBy);
  if (mayActFor(host, said)) return said;
  return host?.actsFor ? `fleet:${host.actsFor}` : null;
}

export class HostIdentities {
  /**
   * @param {{ now?: () => number, isAdmin?: (email: string) => boolean }} [opts]
   *   `isAdmin`: whose machines are the operator's, as actsFor asks it
   */
  constructor({ now = () => Date.now(), isAdmin = () => false } = {}) {
    /** @type {Map<string, EnrolledHost>} */
    this.hosts = new Map();
    /** Nonces that have been SPENT, and when. Bounded by real connections,
     *  because getting into it requires a valid signature. */
    /** @type {Map<string, number>} */
    this.spent = new Map();
    /** The key this coordinator recognises its own nonces by, as a promise so
     *  it is made once. Regenerated if lost, which invalidates outstanding
     *  challenges — harmless, because a host asks for a new one on its next
     *  dial. */
    /** @type {Promise<CryptoKey>|null} */
    this.nonceSecret = null;
    this.now = now;
    this.isAdmin = isAdmin;
  }

  /**
   * Admit a machine.
   *
   * The host chooses its own id, which is its hostname — a name a person
   * already uses for that box beats one the coordinator invents, and this is
   * the identifier that appears in every log line and every session record.
   * Enrolling a name that exists REPLACES the key, which is what re-enrolling a
   * rebuilt machine should do; the alternative is a fleet slowly filling with
   * dead entries nobody dares delete.
   *
   * @param {{ hostId: string, publicJwk: any, enrolledBy?: string|null, owner?: string|null, readmit?: boolean, boundToThisHost?: boolean, ephemeral?: boolean,
   *   admittedBy?: 'ticket'|'runner-token'|null, actorId?: string|null, runId?: string|null, madeOn?: { kind: 'proxmox'|'xo', address: string }|null }} spec
   */
  async enrol({ hostId, publicJwk, enrolledBy = null, owner = null, readmit = false, boundToThisHost = false, ephemeral = false, admittedBy = null, actorId = null, runId = null, madeOn = null }) {
    const id = String(hostId || '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) {
      return { ok: false, error: 'a host id is letters, digits, dot, dash and underscore' };
    }
    if (!publicJwk || publicJwk.kty !== 'EC' || publicJwk.crv !== 'P-256' || !publicJwk.x || !publicJwk.y) {
      return { ok: false, error: 'expected a P-256 public key' };
    }
    // A private key arriving here is a mistake somewhere upstream, and storing
    // it would turn the coordinator into the thing it must never be.
    if (publicJwk.d) return { ok: false, error: 'that is a private key — send only the public half' };

    // Swept where the store grows, which is here and on restore. Sweeping
    // before the ceiling is checked matters: a fleet whose old machines have
    // aged out should be able to add one, not be told it is full by rows that
    // no longer needed keeping.
    this.#sweepRevoked();

    const previous = this.hosts.get(id);
    // REVOKED MEANS REVOKED. This wrote a fresh record with revokedAt: null
    // over the top, so any pin undid any revocation — and reported it as a
    // brand-new enrolment rather than a readmission, so nothing in the event
    // stream said the machine somebody removed was back.
    //
    // Readmission is deliberate now: it takes a pin minted for it.
    // An unbound pin ADDS a machine. It does not take one over.
    //
    // Binding was added so a pin minted for a Raspberry Pi could not be spent on
    // the build server — but every path that actually mints one mints it
    // unbound, so in practice nothing was bound and the hole stayed open. The
    // rule that closes it without making the ordinary case worse: replacing the
    // key of a host that already exists requires a pin minted for THAT NAME.
    // Adding a new machine, which is what almost every pin is for, still takes
    // an unbound pin and one step.
    if (previous && !previous.revokedAt && !boundToThisHost) {
      return {
        ok: false,
        error:
          `${id} is already enrolled. Replacing the key of a machine that exists takes a pin minted ` +
          'for that name, so that a pin handed out to add a box cannot be spent taking over another one.',
      };
    }

    if (previous?.revokedAt && !readmit) {
      return {
        ok: false,
        error:
          `${id} was revoked. Readmitting it takes a pin minted for that, ` +
          'so that bringing a removed machine back is a decision somebody makes rather than a side effect.',
      };
    }

    // THE CEILING, and the person's share of it, wherever a live machine is
    // added: a new row, and a revoked row made live again. Replacing the key
    // of a live machine adds none, so a full fleet cannot lock that out. What
    // is refused is one more live machine on a fleet with no room, which is a
    // thing an operator has to be told rather than a thing to absorb.
    //
    // BOTH WERE CHECKED ONLY FOR A NEW ROW, on the argument that a reused row
    // does not grow storage. True of storage and not of who holds what: a
    // readmission comes back under whoever's pin it was, and any member can
    // mint a readmit pin and make revoked rows of their own (a temporary host
    // that retires leaves one for thirty days). One member readmitted 200
    // rows, held 225 live hosts against a share of 25, and closed enrolment
    // for everyone else (fourth Workers audit). So the share counts a
    // readmission, and a re-key that hands a live row to another person,
    // which adds one to theirs; a re-key of a person's own box adds nothing.
    const who = personOf({ ephemeral, owner, enrolledBy });
    const live = previous && !previous.revokedAt ? previous : null;
    if (who && !this.isAdmin(who) && (!live || personOf(live) !== who)) {
      let theirs = 0;
      for (const h of this.hosts.values()) if (!h.revokedAt && personOf(h) === who) theirs++;
      if (theirs >= MAX_LIVE_HOSTS_PER_PERSON) {
        return {
          ok: false,
          code: 'person_full',
          error:
            `${who} already has ${MAX_LIVE_HOSTS_PER_PERSON} machines in this fleet, which is as many as one ` +
            'person may add. An admin can remove the ones that have gone, and a temporary machine goes when its job ends.',
        };
      }
    }
    if (!live && this.#liveHosts() >= MAX_LIVE_HOSTS) {
      return {
        ok: false,
        code: 'hosts_full',
        error:
          `This fleet is holding ${MAX_LIVE_HOSTS} machines, which is as many as it can store in one ` +
          'record. Remove the ones that have gone; a revoked machine\u2019s row is cleared automatically ' +
          'thirty days later.',
      };
    }

    /** @type {EnrolledHost} */
    const host = {
      hostId: id,
      publicJwk: { kty: publicJwk.kty, crv: publicJwk.crv, x: publicJwk.x, y: publicJwk.y },
      fingerprint: await fingerprint(publicJwk),
      enrolledBy,
      // WHOSE IT IS. Only meaningful for an ephemeral host: a permanent box is
      // the fleet's, and one person owning it would mean nobody else could
      // work. A runner is different — it exists because one person asked for
      // it, for one job, and it costs them money while it lives.
      //
      // "Since they are ephemeral they belong to the user whose token started
      // em" — so it is derived from whatever admitted the host, never claimed:
      // the pin carries the person who minted it, and an Actions token carries
      // the account that triggered the run.
      ...(owner ? { owner } : {}),
      enrolledAt: this.now(),
      lastSeenAt: null,
      revokedAt: null,
      // Expected to vanish. Everything downstream reads this: placement skips
      // it unless asked for by name, and disconnection retires it instead of
      // leaving a corpse in the list. See docs/ephemeral-hosts.md.
      ephemeral: Boolean(ephemeral),
      // AND WHAT IT STILL OWES, which a new key does not settle: the machine
      // re-keyed or readmitted is the one that held other people's sign-ins
      // as the fleet's, and nothing else remembers to ask it for them back.
      ...(previous?.handBackPending ? { handBackPending: previous.handBackPending } : {}),
      ...(typeof previous?.forgetFrom === 'number' ? { forgetFrom: previous.forgetFrom } : {}),
      // HOW A RUNNER WAS ADMITTED, AND WHO STARTED ITS JOB, which are two facts
      // and not one. A reusable runner token says whose runner it is and
      // nothing about who pressed Run workflow; the minting Worker mints for
      // whoever did. So a repository token is asked of it only for a runner
      // the fleet dispatched for its owner, whose job token still names the
      // account recorded here (CoordinatorCore#onRunnerMint).
      ...(ephemeral && (admittedBy === 'ticket' || admittedBy === 'runner-token') ? { admittedBy } : {}),
      ...(ephemeral && actorId ? { actorId: String(actorId) } : {}),
      // WHICH ACTIONS RUN IT IS, kept rather than read back out of its name
      // when somebody ends it early (`endrunner`): the name is a display
      // string built from the run id, and a repository whose name ends in
      // digits and a hyphen would make reading it back a guess. Digits only,
      // because it becomes part of a URL on GitHub's API.
      ...(ephemeral && typeof runId === 'string' && /^\d{1,20}$/.test(runId) ? { runId } : {}),
      // WHERE A LASTING MACHINE WAS MADE, from the token it joined with and
      // only for a permanent one: a temporary machine is never lasting.
      ...(!ephemeral && madeOnShape(madeOn) ? { madeOn: /** @type {{ kind: 'proxmox'|'xo', address: string }} */ (madeOnShape(madeOn)) } : {}),
    };
    this.hosts.set(id, host);
    return {
      ok: true,
      host,
      replaced: Boolean(previous && !previous.revokedAt),
      readmitted: Boolean(previous?.revokedAt),
    };
  }

  /**
   * A nonce for a host to sign.
   *
   * Issued per connection attempt and spent on use. The point is that nothing
   * a host sends can be replayed: a signature is over a value this coordinator
   * chose, moments ago, once.
   *
   * @param {string} hostId
   */
  async challenge(hostId) {
    this.#sweep();
    const id = String(hostId || '');
    const issuedAt = this.now();
    const random = `${randomInt(0, 2 ** 32).toString(36)}${randomInt(0, 2 ** 32).toString(36)}`;
    // Issued to ANYONE, for any name, and it costs this coordinator nothing to
    // do so: there is no entry to make. A nonce for a host that does not exist
    // is useless, because nothing can produce a signature over it that will
    // verify — and refusing one would answer "does this host exist" to whoever
    // asked.
    return `${issuedAt.toString(36)}.${random}.${await this.#mac(issuedAt, random, id)}`;
  }

  /** The signing key, made once and kept. @returns {Promise<CryptoKey>} */
  async #secret() {
    if (!this.nonceSecret) {
      this.nonceSecret = crypto.subtle.importKey(
        'raw',
        crypto.getRandomValues(new Uint8Array(NONCE_SECRET_BYTES)),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
      );
    }
    return this.nonceSecret;
  }

  /** @param {number} issuedAt @param {string} random @param {string} hostId */
  async #mac(issuedAt, random, hostId) {
    return hmac(await this.#secret(), `${issuedAt.toString(36)}.${random}.${hostId}`);
  }

  /**
   * Pull a nonce apart, and insist on its CANONICAL spelling.
   *
   * The stamp is read with parseInt(base 36), which is generous in ways that
   * matter here: it skips leading whitespace, accepts a leading `+`, and stops
   * at the first character it does not like. So ` abc.r.m`, `+abc.r.m` and
   * `abc!.r.m` all parse to the same instant, recompute to the same MAC, and
   * pass — while being three different strings.
   *
   * That is harmless on its own, because the literal nonce is inside what gets
   * signed, so each spelling needs its own signature from the enrolled key. It
   * is NOT harmless for the replay bookkeeping below, which has to key on the
   * identity of a challenge rather than on however it happened to be typed —
   * otherwise "spent" can be dodged by adding a space.
   *
   * @param {string} nonce
   * @returns {{ issuedAt: number, random: string, mac: string, key: string }|null}
   */
  #parseNonce(nonce) {
    const parts = String(nonce || '').split('.');
    if (parts.length !== 3) return null;
    const [stamp, random, mac] = parts;
    const issuedAt = parseInt(stamp, 36);
    if (!Number.isFinite(issuedAt) || issuedAt <= 0) return null;
    // The one spelling we issue is the only one we accept.
    if (issuedAt.toString(36) !== stamp) return null;
    if (!/^[0-9a-z]{1,32}$/.test(random) || !/^[0-9a-f]{64}$/.test(mac)) return null;
    return { issuedAt, random, mac, key: `${stamp}.${random}` };
  }

  /**
   * Does this signature prove the host it claims to be?
   *
   * @param {string} hostId
   * @param {string} signature
   * @param {string} presentedNonce the challenge this signature answers
   * @returns {Promise<{ ok: true, host: EnrolledHost } | { ok: false, reason: string }>}
   */
  async prove(hostId, signature, presentedNonce) {
    this.#sweep();
    const host = this.hosts.get(String(hostId || ''));
    if (!host) return { ok: false, reason: 'that host is not enrolled' };
    if (host.revokedAt) return { ok: false, reason: 'that host has been revoked' };

    // The nonce comes back WITH the proof now, rather than being looked up.
    // The host has it — it was just handed to them — and carrying it means the
    // coordinator holds no per-host state that a stranger can churn.
    const parsed = this.#parseNonce(String(presentedNonce || ''));
    if (!parsed) {
      return { ok: false, reason: 'that challenge was not issued by this coordinator — ask for one first' };
    }
    const expected = await this.#mac(parsed.issuedAt, parsed.random, host.hostId);
    if (!equalStrings(parsed.mac, expected)) {
      return { ok: false, reason: 'that challenge was not issued by this coordinator — ask for one first' };
    }
    if (this.now() - parsed.issuedAt > CHALLENGE_TTL_MS) {
      return { ok: false, reason: 'that challenge has expired — ask for another' };
    }

    // RESERVED BEFORE THE SIGNATURE IS CHECKED, and there is deliberately no
    // await between the has() and the set().
    //
    // It used to be spent AFTER verify(), two awaits downstream of the check
    // that read it — so five copies of one captured handshake submitted in
    // parallel all read an empty set, all verified, and all succeeded. Measured:
    // five parallel calls returned ok five times with one nonce remembered.
    // "A captured proof cannot open a second connection" was true only for
    // strictly sequential callers, which an attacker has no reason to be.
    if (this.spent.has(parsed.key)) return { ok: false, reason: 'that challenge has already been used' };
    this.spent.set(parsed.key, this.now());

    const ok = await verify(
      host.publicJwk,
      signature,
      signingInput('host-connect', { hostId: host.hostId, nonce: String(presentedNonce) }),
    );
    if (!ok) {
      // RELEASED on a bad signature, which is what keeps the reservation from
      // becoming the denial of service the ring was: anyone who saw a nonce
      // could otherwise burn it by answering with rubbish.
      this.spent.delete(parsed.key);
      return { ok: false, reason: 'the signature does not match the enrolled key' };
    }

    host.lastSeenAt = this.now();
    return { ok: true, host };
  }

  /**
   * Remove a machine from the fleet.
   *
   * Marked rather than deleted: a revoked host that reconnects should be told
   * it was revoked, and an entry that simply vanishes reads as "never enrolled",
   * which sends somebody to re-enrol the machine they just removed.
   *
   * @param {string} hostId
   */
  revoke(hostId) {
    const host = this.hosts.get(String(hostId || ''));
    if (!host || host.revokedAt) return false;
    host.revokedAt = this.now();
    return true;
  }

  /**
   * Without keys, and WITHOUT the revoked — this is what a person reads.
   *
   * Revoked entries are kept in the map so a reconnecting host is told "you
   * were revoked" rather than "never enrolled" (see prove()). But keeping them
   * is storage, not display: the app renders this list under "Hosts", and a
   * revoked host that stays in it looks exactly like the removal not working.
   * Which is how it was reported — "removing a host in the app, it comes right
   * back". It never came back; it never left this list.
   */
  /**
   * One enrolled host, revoked or not.
   *
   * Added because `hostConnected` needs to know whether the machine dialling in
   * is a runner, and the only record of that is here.
   *
   * @param {string} hostId
   */
  get(hostId) {
    return this.hosts.get(hostId) ?? null;
  }

  list() {
    // THE PUBLIC KEY, reduced to the four fields that make it, and nothing
    // that could be private. A phone needs it to approve a box for its
    // person's vault: it works out the fingerprint from this key itself, for
    // the person to compare with what the box prints, so a list that showed
    // only a fingerprint would be asking the phone to trust this coordinator's
    // word for which key that is (docs/vault.md).
    return [...this.hosts.values()]
      .filter((h) => !h.revokedAt)
      .map(({ publicJwk, ...rest }) => ({
        ...rest,
        publicJwk: publicJwk?.kty === 'EC' && publicJwk.x && publicJwk.y
          ? { kty: 'EC', crv: String(publicJwk.crv), x: String(publicJwk.x), y: String(publicJwk.y) }
          : null,
      }))
      .sort((a, b) => b.enrolledAt - a.enrolledAt);
  }

  /** @param {EnrolledHost[]} hosts */
  restore(hosts) {
    for (const h of hosts || []) if (h?.hostId) this.hosts.set(h.hostId, h);
    // A coordinator already holding an oversized value trims on the way in,
    // so the first save after this shipped is the one that fits rather than
    // the one that throws exactly as its predecessors did.
    this.#sweepRevoked();
  }

  serialise() {
    return [...this.hosts.values()];
  }

  /** Live hosts — the ones whose key still proves anything. */
  #liveHosts() {
    let n = 0;
    for (const h of this.hosts.values()) if (!h.revokedAt) n++;
    return n;
  }

  /**
   * Drop revoked hosts past the retention window.
   *
   * Named apart from `#sweep` deliberately: that one forgets spent NONCES, and
   * a reader who conflated the two would think revoked machines were being
   * cleared every two minutes.
   */
  #sweepRevoked() {
    const cutoff = this.now() - REVOKED_RETENTION_MS;
    for (const [id, h] of this.hosts) {
      if (h.revokedAt && h.revokedAt < cutoff) this.hosts.delete(id);
    }
  }

  #sweep() {
    // A spent nonce only has to be remembered until it would expire anyway.
    const cutoff = this.now() - CHALLENGE_TTL_MS;
    for (const [nonce, at] of this.spent) if (at < cutoff) this.spent.delete(nonce);
  }
}

/**
 * HMAC-SHA-256, hex, through WebCrypto.
 *
 * NOT node:crypto's createHmac, which would have been synchronous and simpler
 * and would also have broken the Worker — this file is shared verbatim with it,
 * and the rule that the coordinator core imports nothing from `node:` is the
 * only reason there is one implementation rather than two.
 *
 * @param {CryptoKey} key @param {string} message
 */
async function hmac(key, message) {
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Length-safe comparison that does not stop at the first difference.
 *  @param {string} a @param {string} b */
function equalStrings(a, b) {
  const as = String(a);
  const bs = String(b);
  if (as.length !== bs.length) return false;
  let diff = 0;
  for (let i = 0; i < as.length; i++) diff |= as.charCodeAt(i) ^ bs.charCodeAt(i);
  return diff === 0;
}
