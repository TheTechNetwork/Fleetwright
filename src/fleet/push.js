// Push notifications: waking a phone when a session needs a person.
//
// design.md §3 lists three meanings of "wake", and this is the third — the one
// that makes the app worth having, because the other two are things you already
// know you want. A session that has hit a prompt at 3am is not something anyone
// is watching for.
//
// PORTABLE ON PURPOSE. Nothing here imports from `node:`; it uses `fetch`,
// `crypto.subtle` and `atob`/`btoa`, all of which exist in both Node 18+ and
// Cloudflare Workers. The coordinator runs in both, so a sender that only works
// in one is a sender that only works half the time.
//
// FCM covers Android directly and iOS through its APNs bridge, which is why it
// is the one implemented first: one integration, both platforms, and no Apple
// signing key needed before the Android app can be tested. A direct APNs sender
// slots in beside it as another object with the same `send` shape — see
// docs/push.md.

/**
 * @typedef {object} PushMessage
 * @property {string} title
 * @property {string} body
 * @property {string} [clearBody]  what a phone with no push key is told
 *   instead of `body`, when `body` names something only a sealed message may
 *   carry: a site a session was refused (protocol 31), which can carry a
 *   secret it leaked. Without it a keyless phone is told `body`.
 * @property {Record<string, string>} [data]
 * @property {string} [category]  this notification can be answered, and this
 *   names which two answers. See the category comment in the APNs payload.
 * @property {boolean} [drawnByApp]  the app draws this itself — hypervisor
 *   setup progress, which Android keeps as one ongoing notification with a
 *   progress bar. FCM then sends it data-only, as it does an answerable one,
 *   so the tray never draws a notification per step over the app's own.
 * @property {boolean} [wake]  the app has something to do with this before
 *   anybody reads it, and iOS is asked to run it in the background for a few
 *   seconds (`content-available`): a pool's own machine asking to join, which
 *   the phone that made it lets in by itself. Alongside the alert, never
 *   instead of it, so a phone iOS does not wake still shows the ask. Android
 *   needs nothing: a data-only message already runs the app.
 */

import { sealTo } from './push-crypto.js';
import { PUSH_RELAY_V1_UNTIL, pushBody, pushRelayFromEnv } from './relay/client.js';

/**
 * @typedef {object} Pusher
 * @property {(devices: Array<{token: string, platform: string, pushKey?: string, wire?: Wire}>, message: PushMessage) => Promise<Sent>} send
 *   A device that arrives with its `wire` already made is sent exactly that:
 *   the old push relay's case (src/fleet/relay/relay.js), where the
 *   coordinator that owns the phone sealed it, and the relay must not see
 *   what it sealed. Kept until the old relay forwards to push-apn-relay.
 * @property {(tokens: string[], update: ActivityUpdate) => Promise<Sent>} [activity]
 *   A Live Activity update, iOS only. Optional: a sender without it simply has
 *   no Live Activities, and the notification at the end still arrives.
 */

/**
 * What a sender did. `refused` is set only by push-apn-relay's sender
 * (relayPusher), when the relay turned some of it away and nothing else sent
 * it: its code (`limited`, `unauthorised`, `app_has_no_apns`, … or
 * `unreachable`), so whoever asked can be told the relay refused rather than
 * that nothing is configured.
 *
 * @typedef {{ sent: number, dead: string[], refused?: string }} Sent
 */

/**
 * What goes on the wire for one device: envelopeFor's answer.
 *
 * @typedef {{ encrypted: boolean, title: string, body: string, data: Record<string, string> }} Wire
 */

/**
 * One Live Activity update.
 *
 * NOT ENCRYPTED, AND IT CANNOT BE. An ordinary notification is sealed to the
 * phone and opened by its extension; a Live Activity's `content-state` is
 * handed straight to the widget by the system, and ActivityKit has no hook
 * that runs first. So what goes here is chosen to be worth nothing to anybody
 * who reads it on the way: step numbers and a key out of a fixed list. Never
 * an address, a machine's name or a person's — the app already knows which job
 * the activity is about, because it started it.
 *
 * @typedef {object} ActivityUpdate
 * @property {'update'|'end'} event
 * @property {Record<string, string|number>} state  the `content-state`, exactly
 *   as the widget's ContentState decodes it
 * @property {number} [dismissAt]  ms epoch: when an ended activity leaves the
 *   Lock Screen
 * @property {5|10} [priority]  10, the default, for news; 5 for the bar moving
 */

/**
 * The prefix both apps register their answer categories under. The kind is
 * appended, because the words on the buttons differ by kind and a category is
 * where iOS keeps them. core.js names its categories with it; here it is how a
 * sender knows a category is one whose buttons answer (clearCategory).
 */
export const PROMPT_CATEGORY = 'fleet.prompt';

/**
 * The fields of a notification that a button acts on: which question, what
 * kind, and the digit each button types. Sealed, or not sent (envelopeFor).
 */
const ANSWER_FIELDS = Object.freeze(['promptId', 'promptKind', 'answers']);

/**
 * The fields of a notification that name a site a session was refused
 * (`session.egress-blocked`, protocol 31): a hostname is what somebody's
 * session asked for, and can carry a secret it leaked in a subdomain; and
 * why (`siteWhy: lan`, protocol 33), which says where that name led. Sealed,
 * or not sent, like the answer fields; the body that names it is swapped for
 * `clearBody` beside them (envelopeFor).
 */
const SITE_FIELDS = Object.freeze(['site', 'siteKind', 'siteWhy', 'more']);

/**
 * The category a notification names beside its envelope, or nothing.
 *
 * AN ANSWER CATEGORY ONLY BESIDE A SEAL. The category is what makes iOS draw
 * the buttons, and a phone with no key is sent nothing a button could act on
 * (envelopeFor), so the buttons would answer nothing. The other categories
 * stay: a pool's Reconnect and a holder's Let it in open the app, and Android
 * reads a holder's category to know it has one to draw.
 *
 * @param {Wire} wire
 * @param {PushMessage} message
 * @returns {{ category?: string }}
 */
function clearCategory(wire, message) {
  if (!message.category) return {};
  if (!wire.encrypted && message.category.startsWith(`${PROMPT_CATEGORY}.`)) return {};
  return { category: message.category };
}

/**
 * How long a provider may hold a notification before dropping it, in seconds.
 * An hour: long enough for a phone in a pocket on a train, short enough that a
 * question answered from a lock screen next morning is not one the host asked
 * yesterday.
 */
export const PUSH_TTL_S = 3600;

/**
 * What actually goes on the wire for one device.
 *
 * THE FALLBACK IS THE INTERESTING HALF. A device that registered a public key
 * gets an envelope and a deliberately empty-of-detail alert; one that did not —
 * an app installed before encryption existed, an Android 11 phone, an iPhone
 * whose keychain refused it — gets the plain title and body, and no buttons:
 * nothing a button acts on goes out unsealed (below). Refusing to send to it
 * would be choosing "no notification" over "a notification Apple can read",
 * which is the wrong trade for somebody waiting on a session.
 *
 * THE FALLBACK TEXT IS SHOWN WHEN DECRYPTION FAILS, so it has to be a sentence
 * rather than a placeholder. An extension that times out, a phone restored from
 * a backup with a key it no longer has, a version skew — all of them end here,
 * and "New notification" in that moment is the contentless wake this design
 * rejected. It says what is true without saying what about: something in the
 * fleet needs a person, open the app.
 *
 * @param {{ pushKey?: string }} device
 * @param {{ title: string, body: string, clearBody?: string, data?: Record<string, string>, category?: string }} message
 * @returns {Promise<{ encrypted: boolean, title: string, body: string, data: Record<string, string> }>}
 */
export async function envelopeFor(device, message, { now = () => Date.now() } = {}) {
  // WHEN IT WAS SENT, inside the envelope. AES-GCM proves the bytes are ours;
  // nothing proved they are current, and a captured `session.awaiting-input`
  // replayed a day later invites somebody to answer a question that is no
  // longer live (#351). The app can refuse an old one; the providers' own
  // expiry below stops a late one being delivered at all. A string, because
  // FCM data values must be.
  /** @type {Record<string, string>} */
  const data = { ...(message.data || {}), sentAt: String(now()) };
  // A PHONE WITH NO KEY GETS NOTHING A BUTTON COULD ACT ON. What it is sent
  // crosses Apple or Google, and a relay when there is one, in the clear, and
  // an admin's phone is sent every session's: so a keyless phone was how a
  // relay learned a live prompt id and its digits, and could then forge a
  // push with buttons to a phone that has a key (docs/security.md, G15). The
  // prompt id is a fingerprint of the screen, not a secret (prompt.js), so it
  // proves nothing once it has been read on the way. Without them the
  // notification still says what is being asked, and a tap opens the app,
  // where the question is answered against what the session shows now. The
  // answer category goes the same way, in the senders (clearCategory).
  if (!device.pushKey) {
    for (const field of ANSWER_FIELDS) delete data[field];
    // NOR A SITE A SESSION WAS REFUSED, which is somebody's metadata and can
    // carry a secret (SITE_FIELDS): the phone is told that one was, and the
    // app, which asks the fleet over its own connection, says which.
    for (const field of SITE_FIELDS) delete data[field];
    return { encrypted: false, title: message.title, body: message.clearBody ?? message.body, data };
  }
  // THE CATEGORY IS SEALED AS WELL, and it still rides in the clear beside
  // the envelope. The clear copy has to stay: iOS picks the buttons from
  // `aps.category` before anything has been opened, and a phone from before
  // this reads nothing else. But a clear field is one Apple, Google or a
  // relay could change, and the category decides which two words go on the
  // buttons while the digits they type are sealed — so a swapped one is a
  // button labelled for one question typing the answer to another. A phone
  // that opens the envelope takes the sealed one, and draws no buttons when
  // the clear one disagrees.
  //
  // ALWAYS WRITTEN, empty when there is nothing to answer. An absent key is
  // how a phone tells a coordinator from before this, whose clear category
  // is all there is, from this one saying "no buttons" — which a clear
  // category added on the way must not be able to overrule.
  const sealed = await sealTo(device.pushKey, {
    title: message.title,
    body: message.body,
    data: { ...data, category: message.category ?? '' },
  });
  return {
    encrypted: true,
    title: 'Fleetwright',
    body: 'Something needs you. Open to see.',
    // `e`, short, because both services cap a payload at 4 KB and every byte of
    // key name is a byte of ciphertext that does not fit.
    data: { e: sealed },
  };
}

/**
 * A sender that only writes to the log.
 *
 * The default, and not a placeholder: a fleet with no push credentials
 * configured should still run, still record events, and still say what it
 * WOULD have sent. Silently doing nothing is how you discover on the day it
 * matters that push was never wired up.
 *
 * @param {{ info: Function }} logger
 * @returns {Pusher}
 */
export function logPusher(logger) {
  return {
    async send(devices, message) {
      logger.info(`push (not configured, would send to ${devices.length}): ${message.title} — ${message.clearBody ?? message.body}`);
      return { sent: 0, dead: [] };
    },
    async activity(tokens, update) {
      logger.info(`push (not configured, would update ${tokens.length} live activit${tokens.length === 1 ? 'y' : 'ies'}): ${update.event}`);
      return { sent: 0, dead: [] };
    },
  };
}

/**
 * The FCM v1 `message` for one device, without its `token`: everything Google
 * is told about a notification. Built here for the coordinator's own Firebase
 * account (fcmPusher) and for the push relay alike (relayItem), so the two
 * cannot drift: the relay adds the token and nothing else.
 *
 * @param {Wire} wire  envelopeFor's answer for the device
 * @param {PushMessage} message
 */
export function fcmMessage(wire, message) {
  const category = clearCategory(wire, message);
  // WAKE THE APP, on iOS, for a notification it has work behind
  // (PushMessage.wake); the alert still shows.
  const wake = message.wake ? { 'content-available': 1 } : {};
  // THE WORDS HAVE TO TRAVEL SOMEHOW. Dropping the `notification` block
  // below is what lets the app draw the buttons, and it is also what
  // takes the title and body away from it — the tray was the only thing
  // reading them. So they move into `data`, where onMessageReceived
  // gets them, alongside the category it reads to know which two words
  // the buttons say.
  //
  // Not on the encrypted branch, where they are inside the envelope
  // already and putting them here in the clear would undo the point of
  // sealing them. The category is in the clear either way, because iOS
  // reads it before anything could be decrypted — said at length in
  // promptForPush() — and inside the envelope as well, where a phone
  // that opens it checks this copy against it (envelopeFor).
  const appDraws = Boolean(category.category || message.drawnByApp);
  const forTheApp = appDraws && !wire.encrypted
    ? { title: wire.title, body: wire.body }
    : {};
  // DATA-ONLY WHEN ENCRYPTED, and this is not a detail. A `notification`
  // block is rendered by the system before the app is consulted, so an
  // encrypted body would be displayed as base64. A data message is
  // handed to onMessageReceived, which decrypts and posts the real
  // notification itself.
  //
  // The cost is honest: a data message needs the app to run, so it is
  // not delivered to a force-stopped app and Doze can delay it. HIGH
  // priority is what buys a wake in Doze, and it is set either way.
  return {
    // NO `notification` BLOCK WHEN THERE ARE BUTTONS, and this is the
    // one place Android costs something iOS does not.
    //
    // A `notification` block is drawn by the system tray before the
    // app is consulted, which is why it is the default here: it
    // arrives even for an app that has been force-stopped. It also
    // cannot carry actions. Android builds those in
    // onMessageReceived, and onMessageReceived does not run for a
    // backgrounded app when the tray has already drawn the message.
    //
    // So an answerable notification is data-only, and pays exactly
    // what the encrypted path beside it already pays: not delivered
    // to a force-stopped app, and delayable by Doze. HIGH priority is
    // what buys the wake and is set either way. Everything with
    // nothing to answer keeps the tray's own delivery.
    ...(wire.encrypted || appDraws ? {} : { notification: { title: wire.title, body: wire.body } }),
    // Data rides alongside so the app can deep-link to the session
    // rather than just opening. When encrypted it carries the whole
    // notification instead, and when it is answerable it carries the
    // title and body the tray is no longer drawing.
    data: { ...wire.data, ...category, ...forTheApp },
    // AN HOUR, THEN NOTHING. A notification held by FCM while a
    // phone is off and delivered next morning asks a question the
    // host stopped asking; the promptId refuses the answer, but the
    // person still read it. Past the TTL the provider drops it.
    // The collapse key makes a newer word about the same session
    // replace the older one rather than stack under it.
    android: {
      priority: 'HIGH',
      ttl: `${PUSH_TTL_S}s`,
      ...(wire.data.name ? { collapse_key: String(wire.data.name) } : {}),
    },
    apns: {
      // The alert is STILL SENT on the APNs side of the bridge, because
      // iOS needs something to show if the extension fails — and
      // mutable-content is what runs the extension at all.
      //
      // The category rides on both branches: it is what makes iOS
      // draw the answer buttons, and a notification that arrives
      // through the bridge is no less answerable than one that came
      // straight from Apple.
      payload: wire.encrypted
        ? { aps: { alert: { title: wire.title, body: wire.body }, sound: 'default', 'mutable-content': 1, ...category, ...wake } }
        : { aps: { sound: 'default', ...category, ...wake } },
    },
  };
}

/**
 * Firebase Cloud Messaging, HTTP v1.
 *
 * Wants a service-account JSON — the one Firebase gives you under Project
 * settings → Service accounts. `client_email`, `private_key` and `project_id`
 * are the only fields used.
 *
 * @param {{ client_email: string, private_key: string, project_id: string }} serviceAccount
 * @param {{ logger?: { info: Function, warn: Function }, fetchImpl?: typeof fetch, now?: () => number }} [opts]
 * @returns {Pusher}
 */
export function fcmPusher(serviceAccount, { logger, fetchImpl, now = () => Date.now() } = {}) {
  const log = logger || { info() {}, warn() {} };
  const doFetch = fetchImpl || globalThis.fetch;
  /** @type {{ token: string, expires: number }|null} */
  let cached = null;

  async function accessToken() {
    // Reused until it is nearly expired: an OAuth round trip per notification
    // would double the latency of the thing whose entire point is being fast.
    if (cached && cached.expires > now() + 60_000) return cached.token;

    const iat = Math.floor(now() / 1000);
    const claim = {
      iss: serviceAccount.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat,
      exp: iat + 3600,
    };
    const jwt = await signJwtRS256(claim, serviceAccount.private_key);

    const res = await doFetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
    });
    if (!res.ok) throw new Error(`FCM token exchange failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
    const body = /** @type {any} */ (await res.json());
    cached = { token: body.access_token, expires: now() + (body.expires_in ?? 3600) * 1000 };
    return cached.token;
  }

  return {
    async send(devices, message) {
      if (!devices.length) return { sent: 0, dead: [] };
      const token = await accessToken();
      const url = `https://fcm.googleapis.com/v1/projects/${serviceAccount.project_id}/messages:send`;

      let sent = 0;
      /** @type {string[]} */
      const dead = [];

      // One request per device: FCM v1 has no multicast in the REST API, and a
      // fleet has tens of devices, not thousands.
      for (const device of devices) {
        // ONE DEVICE, ONE FAILURE. Anything thrown here — a sealTo on a key
        // that stopped importing, a transport that reset — used to leave the
        // loop, and every device after it was never tried. A fleet whose
        // notifications all stop because one phone has a bad row is the wrong
        // failure mode for the thing the trust argument rests on (#351).
        try {
          const wire = device.wire ?? (await envelopeFor(device, message, { now }));
          const payload = { message: { token: device.token, ...fcmMessage(wire, message) } };
          const res = await doFetch(url, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          });
          if (res.ok) {
            sent++;
            continue;
          }
          const text = (await res.text()).slice(0, 300);
          // UNREGISTERED means the app was uninstalled or the token was replaced:
          // broken forever, so it is reported back for removal rather than
          // retried on every event.
          if (res.status === 404 || /UNREGISTERED/i.test(text)) {
            dead.push(device.token);
            log.warn(`push: dropping dead token (${res.status})`);
          } else if (/INVALID_ARGUMENT/i.test(text)) {
            // NOT dead — misconfigured, and the distinction matters more than it
            // looks. FCM says INVALID_ARGUMENT for a token that is not an FCM
            // registration token at all, which is exactly what an iOS app that
            // registered with APNs directly posts. Treating that as dead deleted
            // the registration, so the phone silently unregistered ITSELF and
            // the only trace was one line saying a dead token had been dropped.
            // The next send had nobody to send to, and nothing anywhere said
            // why.
            log.warn(
              `push: FCM rejected the ${device.platform} token as INVALID_ARGUMENT — keeping the registration.\n` +
                '  This is what an APNs device token looks like to FCM. An iOS app has to post the token from\n' +
                '  the Firebase SDK (Messaging.messaging().token), not the raw APNs one — see docs/push.md.',
            );
          } else {
            log.warn(`push: FCM ${res.status} ${text}`);
          }

        } catch (err) {
          log.warn(`push: a ${device.platform} device was skipped — ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return { sent, dead };
    },
  };
}

/**
 * What Apple is told about one notification, without the device token, the
 * topic or the provider token: the headers and the payload. Built here for
 * the coordinator's own APNs key (apnsPusher) and for the push relay alike
 * (relayItem), so the two cannot drift; the relay adds the token, the topic
 * from its own record of the app, and its key, and nothing else.
 *
 * @param {Wire} wire  envelopeFor's answer for the device
 * @param {PushMessage} message
 * @param {number} nowMs
 * @returns {{ headers: Record<string, string>, payload: Record<string, unknown> }}
 */
export function apnsAlert(wire, message, nowMs) {
  return {
    headers: {
      'apns-push-type': 'alert',
      // 10 is "deliver now". The whole point is a session waiting on a
      // person, so there is nothing to gain by letting Apple batch it.
      'apns-priority': '10',
      // Seconds since the epoch, after which Apple drops it rather than
      // delivering a question the host stopped asking — the FCM ttl,
      // in Apple's units. The collapse id is the session name, so a
      // newer word about the same session replaces the older one.
      'apns-expiration': String(Math.floor(nowMs / 1000) + PUSH_TTL_S),
      ...(wire.data.name ? { 'apns-collapse-id': String(wire.data.name).slice(0, 64) } : {}),
    },
    // `mutable-content: 1` IS WHAT RUNS THE EXTENSION. Without it iOS
    // renders the alert below and the ciphertext is never opened — the
    // person sees the fallback line and nothing else, forever, with
    // delivery reporting success. Set only when there is something to
    // decrypt, so an unencrypted notification does not pay for an
    // extension launch that has no work to do.
    payload: {
      aps: {
        alert: { title: wire.title, body: wire.body },
        sound: 'default',
        ...(wire.encrypted ? { 'mutable-content': 1 } : {}),
        // THE CATEGORY IS THE BUTTONS. iOS draws actions under an alert
        // only when the payload names a category the app registered at
        // launch, and draws none at all when it does not — so this is the
        // difference between a notification you can answer and one you
        // can only open. Named by the kind of question, because the words
        // on the buttons differ by kind and a category is where iOS keeps
        // them.
        //
        // Only when there is something to answer: a category with no
        // answers behind it is two buttons that would do nothing. So never an
        // answer category for a phone with no key (clearCategory).
        ...clearCategory(wire, message),
        // WAKE THE APP for a notification it has work behind (PushMessage.wake).
        ...(message.wake ? { 'content-available': 1 } : {}),
      },
      ...wire.data,
    },
  };
}

/**
 * What Apple is told about one Live Activity update, without the token, the
 * topic or the provider token, for apnsPusher and the push relay alike.
 *
 * A different push type and a different topic, both required: Apple rejects
 * a `liveactivity` push sent to the bare bundle id, and silently never
 * delivers an `alert` to an activity token. The topic is the sender's to add
 * (`<bundle>.push-type.liveactivity`). Priority 10 for news, a step or a part
 * finishing; 5 for the bar moving, which the caller asks for (`priority`).
 * Apple budgets priority 10 and throttles an app past it, which is how a
 * build that sent every 5% at 10 froze the Lock Screen.
 *
 * NOT SEALED, and ActivityUpdate says why.
 *
 * @param {ActivityUpdate} update
 * @param {number} nowMs
 * @returns {{ headers: Record<string, string>, payload: Record<string, unknown> }}
 */
export function apnsActivity(update, nowMs) {
  const nowS = Math.floor(nowMs / 1000);
  return {
    headers: {
      'apns-push-type': 'liveactivity',
      'apns-priority': update.priority === 5 ? '5' : '10',
      'apns-expiration': String(nowS + PUSH_TTL_S),
    },
    payload: {
      aps: {
        timestamp: nowS,
        event: update.event,
        'content-state': update.state,
        ...(update.event === 'end' && update.dismissAt ? { 'dismissal-date': Math.floor(update.dismissAt / 1000) } : {}),
      },
    },
  };
}

/**
 * Apple Push Notification service, directly.
 *
 * The iOS app registers with APNs and posts the raw device token, which is not
 * an FCM registration token and never becomes one. Until this existed the only
 * sender was FCM, so every iOS device was registered against a service that
 * could not deliver to it — and the failure was silent, which is the worst
 * property a notification system can have.
 *
 * The other route was the Firebase SDK in the app, posting an FCM token
 * instead. That is Google's recommendation and it is a reasonable choice; it
 * also means a dependency in an app that has none, a plist checked in or
 * fetched at build time, and a second vendor between a session needing a
 * person and the person. This is fewer moving parts and no app change at all:
 * the hex encoding in Fleet.swift was already correct for exactly this.
 *
 * PORTABLE, like everything else here. The transport is injected because APNs
 * requires HTTP/2: a Worker's fetch negotiates it, Node's does not, and
 * node:http2 covers Node without adding a dependency — see apns-node.js.
 *
 * @param {{ keyId: string, teamId: string, bundleId: string, privateKey: string, production?: boolean }} config
 * @param {{ deliver?: Deliver, logger?: { info: Function, warn: Function }, now?: () => number }} [opts]
 * @returns {Pusher}
 */
export function apnsPusher(config, { deliver, logger, now = () => Date.now() } = {}) {
  const log = logger || { info() {}, warn() {} };
  const host = config.production === false ? 'api.sandbox.push.apple.com' : 'api.push.apple.com';
  const send = deliver || fetchDeliver(host);

  /** @type {{ token: string, made: number }|null} */
  let cached = null;

  async function bearer() {
    // Apple rejects a token older than an hour and rate-limits regenerating
    // one more often than every 20 minutes. 30 is comfortably inside both.
    if (cached && now() - cached.made < 30 * 60_000) return cached.token;
    const iat = Math.floor(now() / 1000);
    const token = await signJwtES256({ iss: config.teamId, iat }, config.privateKey, config.keyId);
    cached = { token, made: now() };
    return token;
  }

  return {
    async send(devices, message) {
      if (!devices.length) return { sent: 0, dead: [] };
      const authorization = `bearer ${await bearer()}`;
      let sent = 0;
      /** @type {string[]} */
      const dead = [];

      for (const device of devices) {
        // ONE DEVICE, ONE FAILURE. Anything thrown here — a sealTo on a key
        // that stopped importing, a transport that reset — used to leave the
        // loop, and every device after it was never tried. A fleet whose
        // notifications all stop because one phone has a bad row is the wrong
        // failure mode for the thing the trust argument rests on (#351).
        try {
          const wire = device.wire ?? (await envelopeFor(device, message, { now }));
          const { headers, payload } = apnsAlert(wire, message, now());
          const res = await send(device.token, JSON.stringify(payload), { authorization, 'apns-topic': config.bundleId, ...headers });

          if (res.status === 200) {
            sent++;
            continue;
          }
          // 410 is Apple saying the app is gone. 400 BadDeviceToken means the
          // token was never valid for this environment — most often a sandbox
          // token sent to production, which is worth saying out loud because the
          // fix is a build setting rather than anything at runtime.
          if (res.status === 410 || /BadDeviceToken|Unregistered/i.test(res.body)) {
            dead.push(device.token);
            log.warn(`push: dropping dead APNs token (${res.status} ${res.body.slice(0, 80)})`);
          } else {
            log.warn(`push: APNs ${res.status} ${res.body.slice(0, 200)}`);
          }

        } catch (err) {
          log.warn(`push: a ${device.platform} device was skipped — ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return { sent, dead };
    },

    // A LIVE ACTIVITY UPDATE, to the tokens the app registered for one job
    // (apnsActivity says what each is sent, and why the topic differs).
    async activity(tokens, update) {
      if (!tokens.length) return { sent: 0, dead: [] };
      const authorization = `bearer ${await bearer()}`;
      const { headers, payload } = apnsActivity(update, now());
      const body = JSON.stringify(payload);
      let sent = 0;
      /** @type {string[]} */
      const dead = [];
      for (const token of tokens) {
        try {
          const res = await send(token, body, { authorization, 'apns-topic': `${config.bundleId}.push-type.liveactivity`, ...headers });
          if (res.status === 200) {
            sent++;
            continue;
          }
          // An ended or dismissed activity's token is gone for good.
          if (res.status === 410 || /BadDeviceToken|Unregistered|ExpiredToken/i.test(res.body)) {
            dead.push(token);
          } else {
            log.warn(`push: APNs live activity ${res.status} ${res.body.slice(0, 200)}`);
          }
        } catch (err) {
          log.warn(`push: a live activity update was skipped — ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return { sent, dead };
    },
  };
}

/**
 * @typedef {(token: string, payload: string, headers: Record<string, string>)
 *   => Promise<{ status: number, body: string }>} Deliver
 */

/**
 * The default transport: fetch, which is HTTP/2 on Workers.
 *
 * THE TOKEN IS ONE PATH SEGMENT, encoded. Interpolated as it was, URL
 * serialisation removed the dot segments from `zz/../<token>` and dropped the
 * fragment from `<token>#zz`, so a string the fleet stored as one row was
 * delivered as another phone's address. Registration now refuses anything but
 * hex; this still holds for a row stored before it did.
 *
 * @param {string} host
 */
function fetchDeliver(host) {
  return async (/** @type {string} */ token, /** @type {string} */ payload, /** @type {Record<string,string>} */ headers) => {
    const res = await fetch(`https://${host}/3/device/${encodeURIComponent(token)}`, { method: 'POST', headers, body: payload });
    return { status: res.status, body: await res.text() };
  };
}

/**
 * Sign an APNs JWT with ES256.
 *
 * WebCrypto returns the signature as raw r||s, which is exactly what a JWS
 * wants — the DER wrapping that trips people up here belongs to other APIs.
 *
 * @param {Record<string, unknown>} claim
 * @param {string} pem PKCS#8, the contents of the .p8
 * @param {string} keyId
 */
export async function signJwtES256(claim, pem, keyId) {
  const header = { alg: 'ES256', kid: keyId, typ: 'JWT' };
  const encoder = new TextEncoder();
  const unsigned = `${b64url(encoder.encode(JSON.stringify(header)))}.${b64url(encoder.encode(JSON.stringify(claim)))}`;

  const key = await crypto.subtle.importKey('pkcs8', pemToBytes(pem), { name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
  ]);
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, encoder.encode(unsigned));
  return `${unsigned}.${b64url(new Uint8Array(signature))}`;
}

/**
 * Send each device to the service that can actually reach it.
 *
 * A fleet has both kinds of phone and they are not interchangeable: an APNs
 * token means nothing to FCM and an FCM token means nothing to APNs. Routing
 * by platform is the only thing that makes "the push sender" a single idea.
 *
 * @param {{ ios?: Pusher, other?: Pusher, logger?: { warn: Function } }} senders
 * @returns {Pusher}
 */
export function routingPusher({ ios, other, logger }) {
  const log = logger || { warn() {} };
  return {
    async send(devices, message) {
      const groups = [
        { pusher: ios, devices: devices.filter((d) => d.platform === 'ios') },
        { pusher: other, devices: devices.filter((d) => d.platform !== 'ios') },
      ];
      let sent = 0;
      /** @type {string[]} */
      const dead = [];
      for (const group of groups) {
        if (!group.pusher || !group.devices.length) continue;
        // The same rule one level up: an iOS sender that throws must not stop
        // the Android group from being tried, or the other way round.
        try {
          const r = await group.pusher.send(group.devices, message);
          sent += r.sent;
          dead.push(...r.dead);
        } catch (err) {
          log.warn(`push: the ${group.devices[0]?.platform} sender failed — ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return { sent, dead };
    },
    // Live Activities exist only on iOS, so only the iOS sender is asked.
    async activity(tokens, update) {
      if (!ios?.activity) return { sent: 0, dead: [] };
      try {
        return await ios.activity(tokens, update);
      } catch (err) {
        log.warn(`push: the live activity sender failed — ${err instanceof Error ? err.message : String(err)}`);
        return { sent: 0, dead: [] };
      }
    },
  };
}

/**
 * One item of a push-apn-relay request (contract v1, `POST /v1/push`) for a
 * device whose envelope is already made: the provider's payload exactly as
 * apnsPusher or fcmPusher would send it, built by the same functions, with
 * only the token beside it. The relay adds the token where the provider wants
 * it, the APNs topic from its own record of the app, and its credentials. It
 * does not read the rest, and could not read a sealed envelope if it did.
 *
 * `android` is the contract's word for FCM. A `web` registration, which no
 * app makes today, is FCM's too, as it is in routingPusher.
 *
 * @param {{ token: string, platform: string }} device
 * @param {Wire} wire
 * @param {PushMessage} message
 * @param {number} nowMs
 */
export function relayItem(device, wire, message, nowMs) {
  if (device.platform === 'ios') return { platform: 'ios', token: device.token, apns: apnsAlert(wire, message, nowMs) };
  return { platform: 'android', token: device.token, fcm: { message: fcmMessage(wire, message) } };
}

/**
 * A Live Activity update as push-apn-relay items: one `ios` item a token,
 * `apns-push-type: liveactivity`, for which the relay sets the activity topic.
 *
 * @param {string[]} tokens @param {ActivityUpdate} update @param {number} nowMs
 */
export function relayActivityItems(tokens, update, nowMs) {
  const apns = apnsActivity(update, nowMs);
  return tokens.map((token) => ({ platform: 'ios', token, apns }));
}

/**
 * The push relay's door: its service binding; or its address and this
 * coordinator's v2 signer, once it is registered (relay/registrar.js); or its
 * address and a v1 sender's id and secret. `legacy` is the old relay on our
 * coordinator's address, which a fleet registered there reaches with only the
 * old names set (relay/client.js): it is spoken to as it always was, so it
 * delivers as before until it forwards to push-apn-relay, and translates
 * what it is sent once it does.
 *
 * @typedef {{ binding: { push: (body: unknown) => Promise<any> } }
 *   | { url: string, signer: import('./relay/registrar.js').RelaySigner }
 *   | { url: string, sender: string, secret: string, legacy?: boolean }} RelayDoor
 */

/**
 * push-apn-relay's limits on one request and one item (its src/limits.js and
 * src/validate.js, and contract v1). A request over any of them is refused
 * WHOLE, so they are kept here, before anything is sent: a page never holds
 * more than the relay takes, and one item the relay would refuse is left out,
 * said, rather than taking every other phone's notification with it (#351).
 */
export const RELAY_LIMITS = Object.freeze({
  items: 100,
  /** The body, in bytes; this much is kept back for `{ app, items }` around the items. */
  body: 64 * 1024 - 256,
  token: 400,
  apnsPayload: 4096,
});

/**
 * Why push-apn-relay would refuse this item, in words that quote none of it,
 * or null. An `apns-collapse-id` it would refuse is not a reason: it is taken
 * off and the notification goes without it, because losing the collapse is
 * better than losing the notification.
 *
 * The old relay applies it too, to what it hands on (relay.js, `proxyPush`).
 *
 * @param {any} item  relayItem's answer, changed in place for the collapse id
 * @returns {string|null}
 */
export function relayItemProblem(item) {
  if (item.token.length > RELAY_LIMITS.token) return `its token is ${item.token.length} characters and the relay takes ${RELAY_LIMITS.token}`;
  const headers = item.apns?.headers;
  if (headers?.['apns-collapse-id'] !== undefined && !/^[\x20-\x7e]{1,64}$/.test(headers['apns-collapse-id'])) delete headers['apns-collapse-id'];
  if (item.apns && new TextEncoder().encode(JSON.stringify(item.apns.payload)).byteLength > RELAY_LIMITS.apnsPayload) {
    return `its payload is over Apple's ${RELAY_LIMITS.apnsPayload} bytes`;
  }
  return null;
}

/**
 * Entries in pages the relay takes: at most RELAY_LIMITS.items each, and at
 * most RELAY_LIMITS.body bytes of items.
 *
 * @template T
 * @param {T[]} entries @param {(e: T) => unknown} itemOf
 * @returns {T[][]}
 */
function pages(entries, itemOf) {
  /** @type {T[][]} */
  const out = [];
  /** @type {T[]} */
  let page = [];
  let bytes = 0;
  for (const e of entries) {
    const size = new TextEncoder().encode(JSON.stringify(itemOf(e))).byteLength + 1;
    if (page.length && (page.length === RELAY_LIMITS.items || bytes + size > RELAY_LIMITS.body)) {
      out.push(page);
      page = [];
      bytes = 0;
    }
    page.push(e);
    bytes += size;
  }
  if (page.length) out.push(page);
  return out;
}

/**
 * Through push-apn-relay (push-relay/contract/v1.json and v2.json): ours by
 * its service binding, everybody else's over HTTPS, signed (v2) or with a v1
 * sender's secret until v1 closes.
 *
 * SIGNED, THE BODY IS SERIALISED ONCE. The signature covers the SHA-256 of
 * the exact bytes the relay reads, so those bytes are made here, signed, and
 * sent as they are. A 401 on a signed request is handed to the registrar,
 * which decides whether the relay has forgotten this sender.
 *
 * THE ENVELOPES ARE MADE HERE, before anything leaves, and so is everything
 * the providers are told: a phone that registered a key gets its notification
 * sealed by this coordinator, and the relay forwards ciphertext. What the
 * relay is sent for a phone without a key is what Apple or Google would be
 * sent anyway. The relay holds the credentials and nothing about Fleetwright.
 *
 * PAGED. The relay refuses a request of more than 100 items, or 64 KiB, whole,
 * and a fleet holds up to 150 phones, so a notification to all of them is
 * sent in pages and the answers added up.
 *
 * A REFUSAL IS SAID, AND RETURNED. Over a cap, the cap and when it resets go to
 * the log; any other refusal, its code and the relay's words. Either way the
 * code comes back as `refused`, so a test notification can say the relay
 * refused it (core.js, testPush) instead of that nothing is configured. With a
 * `fallback`, the coordinator's own credentials, a page refused for any
 * reason but its cap, or a relay that cannot be reached, is sent with those
 * instead, and the log says so: a relay that stopped taking our notifications
 * must not stop the notifications while the old way to send them still exists.
 *
 * WHOSE NOTIFICATIONS, when the coordinator holds several fleets: `scope`
 * answers the fleet's id at the moment of sending (an object learns which
 * fleet it is after its pusher is made), and each request names it
 * (relay/client.js, pushBody). Null names none.
 *
 * @param {RelayDoor} relay
 * @param {{ logger?: { info: Function, warn: Function }, fetchImpl?: typeof fetch, now?: () => number, fallback?: Pusher, scope?: () => string|null }} [opts]
 * @returns {Pusher}
 */
export function relayPusher(relay, { logger, fetchImpl, now = () => Date.now(), fallback, scope = () => null } = {}) {
  const log = logger || { info() {}, warn() {} };
  const doFetch = fetchImpl || globalThis.fetch;
  const legacy = 'legacy' in relay && relay.legacy === true;

  /**
   * One request, and what it came to.
   *
   * @param {'/push'|'/activity'} path  the old relay's path; push-apn-relay has only /push
   * @param {unknown} body
   * @returns {Promise<Sent>}
   */
  async function post(path, body) {
    /** @type {any} */
    let answer;
    let status = 0;
    try {
      if ('binding' in relay) {
        // THE SAME BODY AND THE SAME ANSWER as over HTTPS, without either
        // crossing the internet. Who is asking is the binding's to say: its
        // props name the sender, and nobody but whoever can deploy this
        // Worker can set them.
        answer = await relay.binding.push(body);
      } else if ('signer' in relay) {
        const bytes = new TextEncoder().encode(JSON.stringify(body));
        const authorization = await relay.signer.sign('POST', '/v2/push', bytes);
        const res = await doFetch(`${relay.url}/v2/push`, {
          method: 'POST',
          headers: { authorization, 'content-type': 'application/json' },
          body: bytes,
        });
        status = res.status;
        answer = await res.json().catch(() => null);
        if (status === 401) await relay.signer.refused(typeof answer?.error?.code === 'string' ? answer.error.code : 'unauthorised');
      } else {
        const res = await doFetch(`${relay.url}/v1${legacy ? path : '/push'}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${relay.sender}.${relay.secret}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        status = res.status;
        answer = await res.json().catch(() => null);
      }
    } catch (err) {
      log.warn(`push: the relay could not be reached — ${err instanceof Error ? err.message : String(err)}`);
      return { sent: 0, dead: [], refused: 'unreachable' };
    }
    if (answer?.ok === true) return { sent: Number(answer.sent) || 0, dead: Array.isArray(answer.dead) ? answer.dead.map(String) : [] };
    if (answer?.limited) {
      log.warn(`push: the relay is limiting this fleet to ${answer.limit ?? 'its cap'} an hour, until ${answer.resetAt ? new Date(answer.resetAt).toISOString() : 'the hour turns'}`);
      return { sent: 0, dead: [], refused: 'limited' };
    }
    // The old relay answers a refusal in a sentence and a status; push-apn-relay
    // with a code as well.
    const code = typeof answer?.error?.code === 'string' ? answer.error.code : status === 401 ? 'unauthorised' : `http_${status || 'unknown'}`;
    const said = answer?.error?.text ?? answer?.text ?? '';
    log.warn(`push: the relay refused (${code}, ${status || 'binding'}): ${String(said).slice(0, 200)}`);
    return { sent: 0, dead: [], refused: code };
  }

  /**
   * Pages of the same request, added up, each refused page handed to the
   * fallback when there is one.
   *
   * @template T
   * @param {T[][]} paged
   * @param {(page: T[]) => Promise<Sent>} viaRelay
   * @param {(page: T[]) => Promise<Sent>|null} viaFallback  null when there is none
   * @returns {Promise<Sent>}
   */
  async function each(paged, viaRelay, viaFallback) {
    /** @type {Sent} */
    const total = { sent: 0, dead: [] };
    for (const page of paged) {
      let r = await viaRelay(page);
      if (r.refused && r.refused !== 'limited') {
        const instead = viaFallback(page);
        if (instead) {
          log.warn(`push: sent with this coordinator's own credentials instead, because the relay refused (${r.refused})`);
          r = await instead;
        }
      }
      total.sent += r.sent;
      total.dead.push(...r.dead);
      if (r.refused && !total.refused) total.refused = r.refused;
    }
    return total;
  }

  return {
    async send(devices, message) {
      if (!devices.length) return { sent: 0, dead: [] };
      /** @type {{ device: typeof devices[number], item: any }[]} */
      const entries = [];
      for (const device of devices) {
        // One device's bad key costs that device, as in the senders above.
        try {
          const wire = await envelopeFor(device, message, { now });
          const item = legacy ? { token: device.token, platform: device.platform, wire } : relayItem(device, wire, message, now());
          const problem = legacy ? (device.token.length > RELAY_LIMITS.token ? `its token is ${device.token.length} characters and the relay takes ${RELAY_LIMITS.token}` : null) : relayItemProblem(item);
          if (problem) {
            log.warn(`push: a ${device.platform} device was left out, because ${problem}`);
            continue;
          }
          entries.push({ device, item });
        } catch (err) {
          log.warn(`push: a ${device.platform} device was skipped — ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (!entries.length) return { sent: 0, dead: [] };
      return each(
        pages(entries, (e) => e.item),
        (page) => post('/push', legacy
          ? {
            items: page.map((e) => e.item),
            ...(message.category ? { category: message.category } : {}),
            ...(message.drawnByApp ? { drawnByApp: true } : {}),
            ...(message.wake ? { wake: true } : {}),
          }
          : pushBody(page.map((e) => e.item), scope())),
        (page) => (fallback ? fallback.send(page.map((e) => e.device), message) : null),
      );
    },
    async activity(tokens, update) {
      if (!tokens.length) return { sent: 0, dead: [] };
      const fine = tokens.filter((t) => t.length <= RELAY_LIMITS.token);
      if (fine.length < tokens.length) log.warn(`push: ${tokens.length - fine.length} live activity token(s) left out, longer than the relay takes`);
      const items = relayActivityItems(fine, update, now());
      const entries = fine.map((token, i) => ({ token, item: items[i] }));
      return each(
        pages(entries, (e) => e.item),
        (page) => post('/activity', legacy ? { tokens: page.map((e) => e.token), update } : pushBody(page.map((e) => e.item), scope())),
        (page) => (fallback?.activity ? fallback.activity(page.map((e) => e.token), update) : null),
      );
    },
  };
}

/**
 * Through push-apn-relay over HTTPS, by whichever door is open at the moment
 * a notification goes: signed once this coordinator is registered, its v1
 * sender until v1Until, and the log otherwise. Asked again for every
 * notification, because registration finishes while the object runs, and a
 * notification is what starts it after a start: never waited for, so it
 * costs that notification nothing.
 *
 * @param {() => Promise<RelayDoor|null>} doorOf
 * @param {{ logger: { info: Function, warn: Function }, fetchImpl?: typeof fetch, now?: () => number, kick?: () => void, scope?: () => string|null }} opts
 *   `scope`, the fleet sent for, named in every request whichever door is
 *   open (relayPusher); signed with the rest of the body on v2
 * @returns {Pusher}
 */
function relayDoorPusher(doorOf, { logger, fetchImpl, now, kick, scope }) {
  let toldNone = false;
  async function through() {
    kick?.();
    const door = await doorOf();
    if (door) {
      toldNone = false;
      return relayPusher(door, { logger, fetchImpl, ...(now ? { now } : {}), ...(scope ? { scope } : {}) });
    }
    if (!toldNone) {
      toldNone = true;
      logger.warn("push: this coordinator is not registered with push-apn-relay, and has no v1 sender it may still send with, so notifications are logged, not sent. The line with its relay key says what to do (docs/push.md).");
    }
    return logPusher(logger);
  }
  return {
    async send(devices, message) {
      return (await through()).send(devices, message);
    },
    async activity(tokens, update) {
      const p = await through();
      return p.activity ? p.activity(tokens, update) : { sent: 0, dead: [] };
    },
  };
}

/**
 * Build whichever sender the environment is configured for, in this order:
 * push-apn-relay's binding, then credentials of this coordinator's own, then
 * push-apn-relay over HTTPS: signed (v2) once registered, a v1 sender's
 * secret until v1Until, and the log.
 *
 * THE BINDING FIRST, and own credentials second rather than gone, for the
 * week CONTRACT-T §14.10 gives the move: our coordinator is deployed with
 * both, sends through the relay, and goes back to its own key by losing one
 * block of wrangler.production.toml and nothing else. A coordinator deployed
 * before the relay exists is deployed without the binding (worker.yml checks)
 * and keeps sending with its own.
 *
 * @param {Record<string, any>} env  the Worker's env, bindings and all, or process.env
 * @param {{ info: Function, warn: Function }} logger
 * @param {{ apnsDeliver?: Deliver, scope?: () => string|null, relayRegistrar?: (relay: { url: string, invite: string|null, v1: import('./relay/client.js').V1Door|null }) => import('./relay/registrar.js').RelayRegistrar }} [opts]
 *   `apnsDeliver`, the APNs transport, injected by the Node coordinator
 *   because push.js also runs in a Worker; `scope`, the fleet a coordinator
 *   that holds several sends for, which the relay is told (relayPusher);
 *   `relayRegistrar`, given by the Worker's Durable Object, which has the
 *   storage a v2 sender's key lives in, and called only when push-apn-relay
 *   over HTTPS is the way this coordinator sends
 * @returns {Pusher}
 */
export function pusherFromEnv(env, logger, opts = {}) {
  const { apnsDeliver, scope, relayRegistrar } = opts;

  // OFF UNLESS ASKED FOR, and the credentials are not the switch.
  //
  // Push used to turn itself on whenever an APNs key and an FCM service
  // account happened to be present, which is a fine rule for one deployment
  // and a bad one for a fork: the credentials that would be there are OURS,
  // and a fork that acquires them by copying a config is a fork sending
  // notifications to our app's device tokens. Making it an explicit switch
  // means turning push on is a line somebody wrote, not a side effect of
  // having pasted a secret.
  //
  // It is also the seam a paid entitlement would sit on later — an account
  // that has paid for the relay flips this rather than the plumbing changing.
  //
  // Unset is off and SAYS SO. Silence here is how a fleet discovers on the day
  // it matters that push was never wired up, which is the exact failure
  // logPusher's own comment is about.
  if (!truthy(env.FLEETWRIGHT_PUSH)) {
    logger.info('push: disabled (FLEETWRIGHT_PUSH is not set) — notifications are logged, not sent');
    return logPusher(logger);
  }

  const apns = apnsFromEnv(env, logger, apnsDeliver);
  const fcm = fcmFromEnv(env, logger);

  // OURS: a service binding to push-apn-relay's `Sender` entrypoint, whose
  // props say which sender this is. Only a Worker has bindings. While this
  // coordinator still holds credentials of its own, they are the fallback for
  // anything the relay refuses other than its cap, so a relay that stopped
  // taking our notifications is said in the log and costs nobody one.
  const binding = env.PUSH;
  if (binding && (typeof binding === 'object' || typeof binding === 'function')) {
    const own = apns || fcm ? routingPusher({ ios: apns ?? logPusher(logger), other: fcm ?? logPusher(logger), logger }) : undefined;
    logger.info(`push: through push-apn-relay, by its service binding${own ? ', with this coordinator\'s own credentials for what it refuses' : ''}`);
    return relayPusher({ binding }, { logger, ...(own ? { fallback: own } : {}), ...(scope ? { scope } : {}) });
  }

  if (apns && fcm) {
    logger.info('push: APNs for iOS, FCM for everything else');
    return routingPusher({ ios: apns, other: fcm, logger });
  }
  // One configured is still useful — a fleet with only Android phones needs no
  // Apple key, and an iOS-only one needs no Firebase project. What must not
  // happen is an iOS token going to FCM, which is what happened before this
  // function knew the difference.
  if (apns) return routingPusher({ ios: apns, other: logPusher(logger), logger });
  if (fcm) return routingPusher({ ios: logPusher(logger), other: fcm, logger });

  // THROUGH THE RELAY, for a coordinator with no credentials of its own,
  // which is every one that is not ours (relay/client.js says what to set).
  // With somewhere to keep a key, as a v2 sender, which it becomes by itself
  // once its invite is set, sending on its v1 sender meanwhile if it has one.
  const relay = pushRelayFromEnv(env, logger);
  if (relay && relayRegistrar) {
    const registrar = relayRegistrar(relay);
    logger.info(`push: through the relay at ${relay.url}, signed once this coordinator is registered${relay.v1 ? ', and with its v1 sender until then' : ''}`);
    return relayDoorPusher(() => registrar.door(), { logger, fetchImpl: registrar.fetchImpl, now: registrar.now, kick: () => void registrar.attempt('send'), ...(scope ? { scope } : {}) });
  }
  // Without one, the v1 sender alone, until v1 closes.
  if (relay?.v1) {
    const v1 = relay.v1;
    logger.info(`push: through the relay at ${v1.url}`);
    return relayDoorPusher(async () => (Date.now() < PUSH_RELAY_V1_UNTIL ? v1 : null), { logger, ...(scope ? { scope } : {}) });
  }

  // SWITCHED ON AND UNABLE TO SEND, which is the one combination that used to
  // reach this line saying nothing at all.
  //
  // The comment above the switch says "unset is off and SAYS SO" and it was
  // only true of the unset branch. A fleet that sets FLEETWRIGHT_PUSH and has
  // no credentials — which is EVERY FORK deploying this repository's committed
  // wrangler.toml — fell through here silently, and neither apnsFromEnv nor
  // fcmFromEnv warns when its credentials are simply absent, because absent is
  // the ordinary case for the provider you are not using.
  //
  // So the silence was assembled out of three reasonable silences, which is how
  // this failure always happens. push-encryption.md promises the opposite in as
  // many words, and a document asserting something the code does not do is the
  // failure app-parity.md exists to name.
  logger.warn(
    'push: FLEETWRIGHT_PUSH is set but no provider is configured — notifications are logged, not sent. ' +
      'APNs needs FLEETWRIGHT_APNS_KEY, _KEY_ID and _TEAM_ID; FCM needs FLEETWRIGHT_FCM_SERVICE_ACCOUNT; ' +
      'push-apn-relay needs FLEETWRIGHT_PUSH_RELAY_INVITE on a Worker coordinator, or a v1 sender\'s FLEETWRIGHT_PUSH_RELAY_SENDER and _SECRET until 2027-03-10 (docs/push.md). ' +
      'Unset FLEETWRIGHT_PUSH if that is deliberate.',
  );
  return logPusher(logger);
}

/**
 * `1`, `true`, `yes`, `on` — anything else, including absent, is off.
 *
 * Deliberately not `Boolean(value)`: the string "0" and the string "false" are
 * both truthy in JavaScript, and a config file where `FLEETWRIGHT_PUSH = "0"`
 * turns push ON is a config file nobody can read.
 *
 * @param {string|undefined} value
 */
function truthy(value) {
  return /^(1|true|yes|on)$/i.test(String(value ?? '').trim());
}

/**
 * @param {Record<string, string|undefined>} env
 * @param {{ info: Function, warn: Function }} logger
 * @param {Deliver} [deliver]
 */
function apnsFromEnv(env, logger, deliver) {
  const { FLEETWRIGHT_APNS_KEY_ID: keyId, FLEETWRIGHT_APNS_TEAM_ID: teamId, FLEETWRIGHT_APNS_KEY: privateKey } = env;
  const bundleId = env.FLEETWRIGHT_APNS_BUNDLE_ID || 'network.thetech.fleetwright';
  if (!keyId && !teamId && !privateKey) return null;
  if (!keyId || !teamId || !privateKey) {
    logger.warn('push: APNs needs FLEETWRIGHT_APNS_KEY_ID, _TEAM_ID and _KEY — all three. iOS push is off.');
    return null;
  }
  logger.info(`push: APNs configured for ${bundleId}`);
  return apnsPusher(
    {
      keyId,
      teamId,
      privateKey,
      bundleId,
      // Production unless told otherwise: a TestFlight or App Store build uses
      // the production environment, and only a build run from Xcode uses the
      // sandbox. Defaulting the other way would make the common case the one
      // that silently fails.
      production: env.FLEETWRIGHT_APNS_SANDBOX !== '1',
    },
    { logger, deliver },
  );
}

/**
 * @param {Record<string, string|undefined>} env
 * @param {{ info: Function, warn: Function }} logger
 */
function fcmFromEnv(env, logger) {
  const raw = env.FLEETWRIGHT_FCM_SERVICE_ACCOUNT;
  if (!raw) return null;
  const parsed = parseServiceAccount(raw);
  if (!parsed) {
    logger.warn(
      'push: FLEETWRIGHT_FCM_SERVICE_ACCOUNT is neither JSON nor base64-encoded JSON — falling back to logging.\n' +
        '  base64 -w0 service-account.json',
    );
    return null;
  }
  if (!parsed.client_email || !parsed.private_key || !parsed.project_id) {
    logger.warn('push: FCM service account is missing client_email, private_key or project_id — falling back to logging');
    return null;
  }
  logger.info(`push: FCM configured for project ${parsed.project_id}`);
  return fcmPusher(parsed, { logger });
}

/**
 * A service account from an environment variable, in either of the two forms
 * it survives being one.
 *
 * BASE64 IS THE FORM THAT ALWAYS WORKS, and the reason is systemd. The
 * coordinator on a box reads its configuration through `EnvironmentFile=`,
 * which has no multi-line values — and a service-account JSON as Google hands
 * it to you is pretty-printed across a dozen lines. Flattening it to one line
 * is not enough either: systemd expands C escapes inside double-quoted values,
 * so the `\n` sequences in `private_key` become REAL newlines, and a raw
 * newline inside a JSON string is a parse error. The failure then looks like
 * push quietly not working rather than like a malformed secret.
 *
 * Raw JSON is still accepted, because it works everywhere that is not an env
 * file — `wrangler secret put` takes it on stdin, and a secret already set that
 * way should not have to be re-entered to pick up this change.
 *
 * @param {string} raw
 * @returns {any|null}
 */
export function parseServiceAccount(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // JSON first: it is unambiguous, and base64 of a JSON document never starts
  // with a brace.
  if (trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }

  try {
    // Whitespace is stripped because a base64 blob that has been through a
    // YAML block or an editor's line wrapping is still perfectly good base64.
    const binary = atob(trimmed.replace(/\s+/g, ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

// --- JWT --------------------------------------------------------------------

/**
 * Sign a service-account JWT with RS256, using WebCrypto so it works unchanged
 * in Workers.
 *
 * @param {Record<string, unknown>} claim
 * @param {string} pem PKCS#8, as it appears in the service-account JSON
 */
export async function signJwtRS256(claim, pem) {
  const header = { alg: 'RS256', typ: 'JWT' };
  const encoder = new TextEncoder();
  const unsigned = `${b64url(encoder.encode(JSON.stringify(header)))}.${b64url(encoder.encode(JSON.stringify(claim)))}`;

  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToBytes(pem),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(unsigned));
  return `${unsigned}.${b64url(new Uint8Array(signature))}`;
}

/**
 * A PEM private key as bytes. The `\n` in a service-account JSON is often a
 * literal backslash-n by the time it has been through an environment variable,
 * which produces an import error that says nothing useful — so both forms are
 * accepted.
 * @param {string} pem
 */
export function pemToBytes(pem) {
  const body = pem
    .replace(/\\n/g, '\n')
    .replace(/-----BEGIN [^-]+-----/, '')
    .replace(/-----END [^-]+-----/, '')
    .replace(/\s+/g, '');
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** @param {Uint8Array} bytes */
function b64url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
