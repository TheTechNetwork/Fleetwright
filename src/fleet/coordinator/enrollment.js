// Admitting a new host or device, once.
//
// Enrolment is the moment a machine or a phone stops being a stranger, and it
// is the only moment when something that has no credential is allowed to ask
// for one. Everything about the design follows from that:
//
//   SHORT LIVED    a code that works for an hour is a password that leaked an
//                  hour ago. Ten minutes is long enough to walk to the box.
//   SINGLE USE     redeemed once, gone. Otherwise a code in a scrollback is a
//                  second host nobody knows about.
//   SPEAKABLE      six digits in two groups. These get read down a phone or
//                  typed into a terminal by somebody holding a laptop.
//   BOUND          minted for a purpose — a host or a device — so a code meant
//                  for a Raspberry Pi cannot enrol somebody's phone.
//
// A code is not a credential. It buys exactly one exchange, in which the
// enroller presents a public key and receives an identity. After that the code
// is worthless and the key is what matters.

import { randomInt } from './random.js';

const CODE_TTL_MS = 10 * 60_000;

// Six digits is a million possibilities, which is plenty for a human and not
// much for a script: unthrottled, an attacker who can post a few hundred
// guesses a second walks the space inside a code's lifetime. So failures are
// counted, GLOBALLY rather than per-IP — an attacker picks their IP, and a
// per-source limit is no limit at all.
//
// THE FIRST VERSION SHUT THE DOOR, AND THAT WAS A DENIAL LEVER. Ten wrong
// guesses a minute is trivial to sustain, so anyone who could reach the
// endpoint could keep enrolment closed for everybody, indefinitely, without
// ever coming close to guessing a code. The throttle defended the thing it was
// built for and handed away something else.
//
// It is a DELAY now, not a refusal. Every redemption past the budget waits,
// with the wait growing as failures pile up and capped so a legitimate person
// is inconvenienced rather than stopped. The property that matters is
// preserved: an attacker's guess rate is bounded to roughly one per
// PENALTY_MAX_MS, which puts a million guesses tens of days away against a code
// that lives ten minutes. The property that was accidentally given away comes
// back: somebody holding a real code always gets in eventually.
//
// The wait applies to every redemption while the budget is spent, including
// correct ones. It has to: knowing whether a code is right is exactly what the
// delay is paying for, and waiting only on failures would time-leak the answer.
//
// A DELAY ALONE DID NOT BOUND THE RATE. Each request slept on its own, so
// requests sent together all slept the same capped five seconds and then each
// looked its code up: 3000 concurrent guesses were answered in 5.2s, and the
// one carrying the real code enrolled a permanent host (security audit of the
// Workers, run 1, against the real Durable Object). The bound above held only
// for a caller polite enough to wait for each answer.
//
// So past the budget, lookups take turns: one per penalty, in arrival order,
// whoever sends them. A request that would wait more than MAX_QUEUE_MS for its
// turn is told to come back instead of joining a queue an attacker could make
// hours long. That is the honest price of the bound: while somebody floods
// the endpoint, a person with a real pin may be asked to try again a few
// times. They are never refused for longer than the flood lasts, and the
// flood guesses at one code per penalty instead of thousands.
const MAX_FAILURES = 10;
// How many unspent pins may wait at once. See mint() for why there is a bound.
const MAX_PENDING = 200;
// And how many of them one person may hold. See mint() for why both.
const MAX_PENDING_PER_ACTOR = 20;
/** What a person is told when the fleet-wide backstop refuses their pin. */
export const PINS_FULL = 'This fleet is holding as many unspent pins as it can store. Each lasts ten minutes, so try again in a few.';
const FAILURE_WINDOW_MS = 60_000;
/** How long each failure past the budget adds. */
const PENALTY_STEP_MS = 500;
/**
 * The ceiling. Long enough to bound a script to ~1 guess every 5s — a million
 * of them is 58 days, against a code that expires in ten minutes — and short
 * enough that a person who mistyped twice does not think the fleet is down.
 * Also bounded because this runs inside a Worker request.
 */
const PENALTY_MAX_MS = 5_000;
/** The longest a redemption waits for its turn before being told to come back. */
const MAX_QUEUE_MS = 3 * PENALTY_MAX_MS;

/** @typedef {'host'|'device'} Purpose */

/**
 * The account a box runs as, named when its pin is minted.
 *
 * Add a machine can name the local account the box will run as, so a Mac
 * that several people share runs its sessions as a standard account made for
 * it rather than as whoever pasted the line. The name is kept with the pin
 * and comes back inside the install command as `FLEETWRIGHT_USER=`, which is
 * the variable the installer already reads.
 *
 * THE PATTERN IS THE SHELL'S, NOT ONLY THE SYSTEM'S. The name is pasted into
 * a root shell unquoted, so every character it allows has to mean nothing to
 * /bin/sh: letters, digits, dot, dash and underscore, and nothing else. No
 * quote, space, `$`, backtick, `;`, `|`, `=` or newline can reach the line.
 * Quoting is not attempted, because a quoting rule is one more thing to get
 * wrong in a command that runs as root. Never a leading dash, which reads as
 * an option; never a leading dot or digit, which no ordinary account has and
 * a digit could be read as a uid. 32 is what useradd takes.
 *
 * The phones copy this literal for their inline check, and a test holds the
 * copies equal. The installer checks the same rule again on the box, because
 * the coordinator is not the last word on what runs as root there.
 */
export const RUN_AS_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/;

// Names the pattern allows and a box must never run as, compared without
// case: a Mac matches account names that way, so `ROOT` is root there.
// `root` and `toor` are uid 0 under two names, toor being the BSD one. The
// sidecar's account is kept apart from sessions so they cannot read the box's
// key, and naming it here would put them back together.
const ROOT_NAMES = new Set(['root', 'toor']);
const SIDECAR_ACCOUNT = 'fleetwright-sidecar';

/** What a person is told when the account they named is refused, by why. */
export const RUN_AS_NOT_TEXT = 'An account name is text, such as fleetbox.';
export const RUN_AS_BAD = 'That is not an account name: use letters, digits, dot, dash and underscore, starting with a letter or underscore, up to 32.';
export const RUN_AS_ROOT = 'Not root: every session would run with full control of the machine. Name an ordinary account, or leave it blank.';
export const RUN_AS_SIDECAR = "fleetwright-sidecar is the account the machine's link to your fleet runs as, kept apart from sessions. Name another account, or leave it blank.";
/** A device pin is spent by a phone, which installs nothing and runs as nobody. */
export const RUN_AS_DEVICE = "An account is for a machine's pairing code. A device's takes none.";
/**
 * The account reaches the box only through the install command, so a
 * coordinator that offers none has nowhere to put it. REFUSED, NOT DROPPED:
 * a pin minted without the account the person asked for installs a box that
 * runs as somebody else, and they find out after it is running. No pin is
 * minted, and the sentence says how to name the account by hand instead.
 */
export const RUN_AS_NO_INSTALLER = 'There is no install command on this fleet to carry the account. Leave it blank, and name it after sudo when you install: FLEETWRIGHT_USER=<account>.';

/**
 * The account a mint request names, or why it cannot be one.
 *
 * Absent, null and the empty string all mean no account, which is how every
 * pin was minted before this existed: the box runs as whoever runs the line.
 * Anything else that is not a string is refused rather than coerced, because
 * `String(42)` would be an account nobody typed.
 *
 * NOT TRIMMED. The phones trim before they send. A coordinator that trimmed
 * would be keeping a name it was not sent, and the echo of `runAs` in the
 * reply is how a phone tells that what it asked for is what was kept.
 *
 * @param {unknown} value
 * @returns {{ runAs: string|null } | { status: 400, code: 'bad_params', text: string }}
 */
export function runAsRefusal(value) {
  if (value === undefined || value === null || value === '') return { runAs: null };
  if (typeof value !== 'string') return { status: 400, code: 'bad_params', text: RUN_AS_NOT_TEXT };
  if (!RUN_AS_PATTERN.test(value)) return { status: 400, code: 'bad_params', text: RUN_AS_BAD };
  const lower = value.toLowerCase();
  if (ROOT_NAMES.has(lower)) return { status: 400, code: 'bad_params', text: RUN_AS_ROOT };
  if (lower === SIDECAR_ACCOUNT) return { status: 400, code: 'bad_params', text: RUN_AS_SIDECAR };
  return { runAs: value };
}

/**
 * @typedef {object} Pending
 * @property {string} code
 * @property {string} id         names the pin in a listing, where the code is masked
 * @property {Purpose} purpose
 * @property {string} label      what this will be called once it exists
 * @property {string|null} actor who minted it
 * @property {string|null} hostId if set, the ONLY host id this pin may enrol
 * @property {boolean} readmit   may this pin bring back a revoked host
 * @property {number} expiresAt
 * @property {boolean} [ephemeral]  admits a host that is expected to vanish
 * @property {string|null} runAs the account the box is to run as, null for
 *   whoever runs the install line (RUN_AS_PATTERN). Listed with the pin, so
 *   the person who minted it can see what it will install as.
 */

export class Enrollment {
  /** @param {{ now?: () => number, ttlMs?: number, maxFailures?: number }} [opts] */
  /**
   * @param {{ now?: () => number, ttlMs?: number, maxFailures?: number,
   *   sleep?: (ms: number) => Promise<void> }} [opts]
   *   `sleep` is injected so a test can assert the delay WITHOUT waiting it —
   *   a throttle whose tests skip the throttle is a throttle nobody checks.
   */
  constructor({
    now = () => Date.now(),
    ttlMs = CODE_TTL_MS,
    maxFailures = MAX_FAILURES,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  } = {}) {
    /** @type {Map<string, Pending>} */
    this.pending = new Map();
    this.now = now;
    this.ttlMs = ttlMs;
    this.maxFailures = maxFailures;
    this.sleep = sleep;
    /** @type {number[]} timestamps of recent wrong guesses */
    this.failures = [];
    /** When the next lookup past the budget may happen (see MAX_QUEUE_MS). */
    this.nextTurn = 0;
  }

  /**
   * Mint a code.
   *
   * A pin can be BOUND to one host id, and can carry permission to readmit a
   * revoked one. Both default off, so an unbound pin still enrols a new machine
   * under whatever name it has — which is the ordinary case and stays one step.
   *
   * Binding matters because re-enrolling an existing name REPLACES its key.
   * Without it, a pin minted so somebody could add a Raspberry Pi is also a pin
   * that can take over the build server: same six digits, different hostId in
   * the request, and the fleet now routes that name to a machine of their
   * choosing.
   *
   * A host pin can also name the account the box will run as (RUN_AS_PATTERN).
   * The routes refuse a bad one with a sentence before they get here; this
   * checks again and throws, because a name that reached a pin unchecked
   * would be pasted into a root shell by the person reading it off a phone.
   *
   * @param {{ purpose: Purpose, label?: string, actor?: string|null, hostId?: string|null, readmit?: boolean, ephemeral?: boolean, runAs?: string|null }} spec
   * @returns {{ code: string, expiresAt: number, purpose: Purpose, hostId: string|null, readmit: boolean, runAs: string|null } | null}
   *   null when the fleet holds as many pins as it can, none of them this person's to give up
   */
  mint({ purpose, label = '', actor = null, hostId = null, readmit = false, ephemeral = false, runAs = null }) {
    const account = runAsRefusal(runAs);
    if (!('runAs' in account)) throw new Error(`mint: ${account.text}`);
    if (account.runAs !== null && purpose !== 'host') throw new Error(`mint: ${RUN_AS_DEVICE}`);
    this.#sweep();
    // Bounded like every other transient store here — codes, tickets, the
    // event ring. Minting needs a credential, so this is not anonymous
    // growth; it is the one place a careless or captured member credential
    // could grow a map for as long as it liked.
    //
    // PER PERSON FIRST. One fleet-wide cap with the oldest dropped meant one
    // member minting two hundred pins pushed out everybody else's, the
    // admin's included, for as long as they kept minting. Now a person's own
    // oldest pin makes room for their next, and nobody else's ever does; the
    // fleet-wide cap is the storage backstop behind that, and it refuses.
    const who = actor ?? null;
    const mine = [...this.pending.values()].filter((p) => (p.actor ?? null) === who);
    if (mine.length >= MAX_PENDING_PER_ACTOR) this.pending.delete(mine[0].code);
    else if (this.pending.size >= MAX_PENDING) return null;
    // 6 digits, shown as two groups of three. randomInt over the whole range
    // rather than the modulo of random bytes, which is not uniform. Never one
    // already waiting: setting it again would replace somebody else's pin.
    let code;
    do code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    while (this.pending.has(code));
    /** @type {Pending} */
    const entry = {
      code,
      id: pinId(),
      // EPHEMERAL: this pin enrols a host that is expected to VANISH — a CI
      // runner, a throwaway VM. The property has to be decided when the pin is
      // minted rather than claimed by the host, because a host that could
      // declare itself permanent would be a host that never gets cleaned up.
      ephemeral,
      purpose,
      label: String(label || '').slice(0, 60),
      actor,
      hostId: hostId ? String(hostId) : null,
      readmit: Boolean(readmit),
      runAs: account.runAs,
      expiresAt: this.now() + this.ttlMs,
    };
    this.pending.set(code, entry);
    // runAs is in the reply whether or not one was named, null for none: a
    // phone tells a coordinator that kept its account from an older one that
    // dropped it by this echo, so absent has to mean "older", never "none".
    return { code, expiresAt: entry.expiresAt, purpose, hostId: entry.hostId, readmit: entry.readmit, runAs: entry.runAs };
  }

  /**
   * Spend a code, or explain why it cannot be spent.
   *
   * The reason is returned because these are read by a person standing at a
   * machine: "expired" and "already used" and "wrong kind" send them to three
   * different actions, and a single "invalid" sends them to guess.
   *
   * @param {string} code
   * @param {Purpose} purpose
   * @param {string} [hostId] the name being enrolled, for a pin bound to one
   * @returns {Promise<{ ok: true, entry: Pending } | { ok: false, reason: string }>}
   */
  async redeem(code, purpose, hostId) {
    this.#sweep();
    // Waited BEFORE the lookup, so the delay cannot be timed to tell a correct
    // code from a wrong one — and applied to correct codes too, for the same
    // reason. See the note on PENALTY_MAX_MS.
    const penalty = this.#penaltyMs();
    if (penalty > 0) {
      const now = this.now();
      const turn = Math.max(now, this.nextTurn);
      if (turn - now > MAX_QUEUE_MS) {
        return { ok: false, reason: 'too many enrolment attempts right now — wait a minute and try again' };
      }
      // Claimed BEFORE the await, so requests that arrive together queue
      // behind each other instead of all reading the same empty slot.
      this.nextTurn = turn + penalty;
      await this.sleep(turn - now + penalty);
    }
    const entry = this.pending.get(String(code || '').replace(/\s+/g, ''));
    if (!entry) {
      this.failures.push(this.now());
      return { ok: false, reason: 'that code is not valid, or has already been used' };
    }
    if (entry.expiresAt <= this.now()) {
      this.pending.delete(entry.code);
      return { ok: false, reason: 'that code has expired — mint another' };
    }
    // A hit under the wrong purpose or the wrong name counts as a failure.
    // It is what a guesser sees far more often than the person the pin is for,
    // and neither should cost the guesser less than a miss.
    if (entry.purpose !== purpose) {
      this.failures.push(this.now());
      return { ok: false, reason: `that code was issued for a ${entry.purpose}, not a ${purpose}` };
    }
    // Checked HERE, beside the purpose check, and deliberately BEFORE the
    // delete below. A bound pin presented for the wrong host is a refusal, not
    // a spend — otherwise anyone who guessed a pin existed could burn it by
    // naming the wrong machine, and the person it was minted for would be left
    // asking for another.
    //
    // The reason does not say WHICH name. It used to, and to a guesser that
    // named the host whose key a bound pin can replace. The person who minted
    // the pin chose the name and can see it on their pending pins.
    if (entry.hostId && String(hostId || '') !== entry.hostId) {
      this.failures.push(this.now());
      return { ok: false, reason: 'that code was minted for a different machine name — use the name it was minted for' };
    }
    // Deleted before the caller does anything with it: a redemption that fails
    // downstream must not leave the code usable, because the safe failure is
    // "mint another" and the unsafe one is "try it again and see".
    this.pending.delete(entry.code);
    return { ok: true, entry };
  }

  /**
   * Codes survive a restart.
   *
   * They have to: a Durable Object can be evicted between minting a code and
   * somebody typing it into a terminal, and a pin that silently stops working
   * because the coordinator went to sleep is indistinguishable from a pin that
   * was typed wrong. The TTL still applies on the way back in.
   */
  serialise() {
    this.#sweep();
    return [...this.pending.values()];
  }

  /**
   * @param {Pending[]} entries
   * @returns {boolean} whether a pin saved before pins had ids was given one,
   *   for the caller to write back so it is the same id after the next restart
   */
  restore(entries) {
    let named = false;
    for (const e of entries || []) {
      if (!e?.code || !(e.expiresAt > this.now())) continue;
      if (!e.id) {
        e.id = pinId();
        named = true;
      }
      // A pin saved before pins could name an account names none, and is
      // listed with runAs null like any other, rather than with no key.
      if (e.runAs === undefined) e.runAs = null;
      this.pending.set(e.code, e);
    }
    return named;
  }

  /**
   * Withdraw a pin before it is spent, by the id a listing shows.
   *
   * Nothing could, and a pin admits a machine for ten minutes in the name of
   * whoever minted it: a person who handed one to the wrong box, or an admin
   * who had removed the person who minted it, could only wait (third Workers
   * audit). By id rather than by code, because a listing masks the code and
   * the admin cancelling it never saw it.
   *
   * @param {string} id
   * @param {(p: Pending) => boolean} [mayCancel]  whether the caller may cancel this one
   * @returns {Pending|null} the pin withdrawn
   */
  cancel(id, mayCancel = () => true) {
    this.#sweep();
    for (const [code, p] of this.pending) {
      if (p.id === id && mayCancel(p)) {
        this.pending.delete(code);
        return p;
      }
    }
    return null;
  }

  /** What is outstanding, for a person who wants to know what they left lying around. */
  outstanding() {
    this.#sweep();
    return [...this.pending.values()].map(({ code, ...rest }) => ({ ...rest, code: `${code.slice(0, 3)} ***` }));
  }

  /**
   * How long this redemption waits before it is even looked up.
   *
   * Zero until the budget is spent, then one step per failure over it, capped.
   * Everything about the shape is chosen so that being wrong is expensive and
   * being right is only slow.
   */
  #penaltyMs() {
    const cutoff = this.now() - FAILURE_WINDOW_MS;
    this.failures = this.failures.filter((t) => t > cutoff);
    const over = this.failures.length - this.maxFailures;
    if (over < 0) return 0;
    return Math.min((over + 1) * PENALTY_STEP_MS, PENALTY_MAX_MS);
  }

  #sweep() {
    const now = this.now();
    for (const [code, entry] of this.pending) if (entry.expiresAt <= now) this.pending.delete(code);
  }
}

/** An opaque name for a pin, which reveals nothing of its code. */
function pinId() {
  return [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The email inside a pin's actor, or null.
 *
 * A pin's actor is written by `mint()`'s callers as the VERIFIED EMAIL of the
 * device credential that minted it — bare, `someone@example.com` — or as
 * whatever string an admin-token caller chose, which names nobody. Elsewhere
 * the same person is written `fleet:<email>` (that is what a sidecar records as
 * `createdBy`), and this function used to accept only that form: so a runner's
 * owner, computed from a pin actor that never carried the prefix, was always
 * null, and `ephemeral-ownership` hid every pin-enrolled runner from the
 * person who minted it. Both spellings name the same person; both are read.
 *
 * Lived in server.js until the Worker needed the same answer for the same pin.
 *
 * @param {string|null|undefined} actor
 */
export function emailOf(actor) {
  const s = String(actor || '').replace(/^fleet:/, '').trim().toLowerCase();
  return s.includes('@') ? s : null;
}

/**
 * The one line that installs a box AND joins it, for a pin just minted.
 *
 *     curl -fsSL https://fleet.example/install | sudo FLEETWRIGHT_ENROL_PIN=123456 /bin/sh
 *
 * THE PIN IS IN THE COMMAND, NOT IN THE URL. The obvious form — `/install?pin=`
 * — would put a live credential in the coordinator's request path, where
 * request logging keeps it for longer than the ten minutes it is good for, and
 * would make the shim carry a secret, which test/worker-routes.test.js forbids
 * for a reason. As an environment variable on the command line it reaches the
 * installer through the shell that runs it and nothing else; the shell history
 * it lands in is the same one `fleetwright-sidecar enrol 123456` lands in.
 *
 * `/bin/sh` BY ITS PATH, NOT `sh`. sudo looks a bare name up on the
 * caller's PATH, and on a Mac that starts with /opt/homebrew/bin, which the
 * box's own account can write: a `sh` planted there by anything running as
 * that account ran as root the next time the person pasted this line, which
 * a Mac box tells them to do. /bin/sh is there on Linux and on macOS, and
 * only root can write /bin.
 *
 * Null when this coordinator publishes no installer (FLEETWRIGHT_INSTALL_URL
 * unset — its /install answers 404) or does not know its own address: a
 * command that would fail is worse than no command, and the apps fall back to
 * the two-step form. C-5.
 *
 * WITH AN ACCOUNT, it is named before the pin, in the order
 * docs/deployment.md writes the line by hand:
 *
 *     curl -fsSL https://fleet.example/install | sudo FLEETWRIGHT_USER=fleetbox FLEETWRIGHT_ENROL_PIN=123456 /bin/sh
 *
 * Unquoted, because RUN_AS_PATTERN allows nothing the shell would read. An
 * account that fails it gives no command at all rather than a line with the
 * account left out: that line would install a box running as the wrong
 * person, which is worse than the two-step form.
 *
 * @param {{ origin: string|null|undefined, installUrl: string|null|undefined, code: string, runAs?: unknown }} spec
 * @returns {string|null}
 */
export function installCommand({ origin, installUrl, code, runAs = null }) {
  const base = installBase({ origin, installUrl });
  if (!base || !/^[0-9]{6}$/.test(String(code))) return null;
  const account = runAsRefusal(runAs);
  if (!('runAs' in account)) return null;
  const user = account.runAs === null ? '' : `FLEETWRIGHT_USER=${account.runAs} `;
  return `curl -fsSL ${base}/install | sudo ${user}FLEETWRIGHT_ENROL_PIN=${code} /bin/sh`;
}

/**
 * Whether this coordinator can offer an install command at all: it publishes
 * an installer and knows an http(s) address to name it by.
 *
 * Asked on its own by the mint routes, BEFORE a pin is minted, when the
 * request names an account: the account reaches a box only inside the
 * command, so with no command the request is refused (RUN_AS_NO_INSTALLER)
 * and no pin is left lying around for it.
 *
 * @param {{ origin: string|null|undefined, installUrl: string|null|undefined }} spec
 */
export function canInstall({ origin, installUrl }) {
  return installBase({ origin, installUrl }) !== null;
}

/**
 * The origin an install command names, or null when there is none to name.
 *
 * @param {{ origin: string|null|undefined, installUrl: string|null|undefined }} spec
 * @returns {string|null}
 */
function installBase({ origin, installUrl }) {
  if (!installUrl || !origin) return null;
  try {
    const url = new URL(String(origin));
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url.origin;
  } catch {
    return null;
  }
}
