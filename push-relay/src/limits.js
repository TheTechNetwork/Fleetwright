// The caps, and the sizes a request may be. Carried from Fleetwright's
// src/fleet/relay/relay.js (`LIMITS`, `MAX_BODY`, `MAX_ITEMS`, `IDLE`), where
// the reason for each number was first written, and changed in one way: a
// fleet is now a sender, and a sender's calls can also be counted per
// `scope`, the sender's own word for whom it is sending (the central
// coordinator sends a tenant id). TERMS.md says why any of this is kept.
//
// WHY THERE ARE CAPS AT ALL. The relay sends with each app's own APNs key and
// Firebase service account, and a loop upstream is indistinguishable from
// abuse: both end with the app's key throttled by Apple or Google and every
// sender's notifications stopping. So a sender over its cap is refused, and
// nobody else is.

/** An hour, the one window every cap here counts in. */
export const WINDOW = 3600_000;

/**
 * The default caps, per window. A binding sender's own caps come from
 * apps.json (`bindingSenders`) and replace the per-sender ones; the per-scope
 * caps are these too, unless that binding sender's entry has a `scope` of
 * its own. An HTTPS sender's scope is always held to these.
 */
export const LIMITS = Object.freeze({
  /** Notifications per sender per hour. A busy fleet asks for a person a few dozen times a day; this is a loop, not a fleet. */
  push: Object.freeze({ max: 600, window: WINDOW }),
  /** Live Activity updates per sender per hour: a setup's steps, several a minute while one runs. Counted here and not under push. */
  activity: Object.freeze({ max: 1200, window: WINDOW }),
  /**
   * Senders made per hour, across everybody: spent when a registration
   * FINISHES, after its key's proof (and its domain) checked out, so only a
   * holder of an invited key can spend it. Spent any earlier and one public
   * invite, replayed, would close registering for everybody.
   */
  register: Object.freeze({ max: 100, window: WINDOW }),
  /**
   * Registrations begun per invite per hour. Beginning needs only the
   * invite, which is printed in a public Actions run, and the key, which is
   * public, so this is what anybody holding both can spend: a few pending
   * rows for that one invite, never the cap everybody shares. A coordinator
   * needs one, and two or three when its domain was not answering yet.
   */
  registerInvite: Object.freeze({ max: 3, window: WINDOW }),
});

/** A request is a page of notifications, in bytes. Anything bigger is not one. */
export const MAX_BODY = 64 * 1024;

/** Notifications in one request: a fleet has tens of phones, not thousands. */
export const MAX_ITEMS = 100;

/** A device token, in characters. Neither provider issues one near this. */
export const MAX_TOKEN = 400;

/**
 * An APNs payload, in bytes as sent. Apple's own limit for an alert,
 * background or Live Activity push; refused here, before the call is counted,
 * rather than by Apple after it.
 */
export const MAX_APNS_PAYLOAD = 4096;

/** A scope: the sender's word, used only as a counter key, so short and plain. */
export const SCOPE_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * A sender nothing has used for this long is forgotten, counters and all.
 * Registering is open and every row lives in the one object every sender
 * shares, so a row that never expires is storage any stranger can fill. A
 * sender in use is touched at most once a day (TOUCH_EVERY); one forgotten
 * registers again.
 */
export const IDLE = 180 * 24 * 3600_000;
export const TOUCH_EVERY = 24 * 3600_000;

/** Rows the sweep looks at per pass: a pass runs wherever rows are made, so it keeps pace. */
export const SWEEP_PAGE = 25;

/**
 * How often each object's alarm sweeps all of it, whether or not anybody
 * calls: what makes "forgotten after IDLE unused" true of a relay nobody uses.
 */
export const SWEEP_EVERY = 3600_000;

/**
 * Every secret sender of one app together, per hour: twenty senders' worth.
 * Registering is open and capped only across everybody, so without this one
 * actor with many registrations would hold many senders' caps and could
 * spend the app's standing with Apple and Google alone. Binding senders are
 * not counted here; their caps are apps.json's. When it is reached, every
 * HTTPS sender of the app is refused with 429 `limited` until the hour turns,
 * and the text says it is the app's ceiling, not the sender's cap.
 */
export const APP_CEILING = Object.freeze({ push: 12000, activity: 24000 });

/**
 * How far a signed request's `ts`, or a registration proof's, may be from the
 * relay's clock: five minutes, Fleetwright's skew allowance for anything it
 * signs (DELEGATION_SKEW_MS). Senders run on Workers or workerd, whose clocks
 * are synchronised. It is also how long a request's nonce is remembered: one
 * older than this is refused as stale before its nonce is looked at.
 */
export const SIGNED_SKEW = 5 * 60_000;

/**
 * Nonces remembered per sender. The caps allow a few hundred calls in five
 * minutes; a sender that makes more signed calls than this in that time is
 * told `429 limited` (cap `replay`), because a nonce the relay forgot would be
 * a request somebody could send again.
 */
export const REPLAY_MAX = 1024;

/** How long a registration waits for its proof (and its domain check) after its challenge is issued. */
export const PENDING_FOR = 10 * 60_000;
