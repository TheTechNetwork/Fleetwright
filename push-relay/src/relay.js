// The one handler both ways in call: the HTTPS entrypoint (worker.js), for a
// sender that signs (v2) or holds a secret (v1, until its app's v1Until), and
// the binding entrypoint (sender.js), for a Worker on the same Cloudflare
// account named by its binding's props. Each call is validated, authorised
// and counted, then delivered with the app's own credentials, in that order,
// and the answer is the same object every way. CONTRACT.md and
// contract/v2.json (v1.json for v1) are the specification.
//
// WHO MAY BE A SENDER, in v2: only a key the relay's owner signed an invite
// for (invites.js), and for an `invite+domain` app only one whose host showed
// that key under the relay's challenge (domain.js). Registration is two calls,
// `beginSender` and `verifySender`, because the relay chooses the challenge
// that the sender's proof and the domain's answer both cover. The binding
// sender needs none of it (sender.js says why).
//
// A RELAY, NOT A NOTIFICATION SERVICE. Nothing here composes, reads or edits
// a notification, and nothing here knows what any app is for. A sender built
// the provider's payload, usually with its content sealed to the phone; this
// adds the token, the topic and the credentials, and forwards it.
//
// NOTHING ABOUT A CALL IS LOGGED but the provider's HTTP status when it
// refuses one, and a method and path when something here throws (`quiet`).
// Not a token, not a payload, not a provider's words: an answer can quote
// what it was sent.

import { APPS, credentialsFor, v1Retired } from './apps.js';
import { apnsClient } from './apns.js';
import { checkDomain, domainProblem } from './domain.js';
import { fcmClient } from './fcm.js';
import { inviteCurrent, inviteSigned, readInvite } from './invites.js';
import { MAX_BODY, SIGNED_SKEW } from './limits.js';
import { CHALLENGE_RE, KEY_RE, SIGNATURE_RE, importPublic, keyOf, kidOf, relaySigningInput, verifyP256 } from './signing.js';
import { HASH_RE, SENDER_RE, sha256 } from './state.js';
import { checkPush, checkRegister } from './validate.js';

/**
 * The state the handler asks, which is the RelayState Durable Object's stub
 * in the Worker (state.js says what each method keeps).
 *
 * @typedef {object} StateClient
 * @property {(app: string) => Promise<any>} register
 * @property {(ask: { auth: import('./state.js').Auth, app: string, scope: string|null, push: number, activity: number }) => Promise<import('./state.js').Verdict>} admit
 * @property {(sender: string, secret: string) => Promise<'forgotten'|'unauthorised'|'retired'>} forget
 * @property {(auth: import('./state.js').Signed) => Promise<import('./state.js').Verdict>} forgetSigned
 * @property {(row: Omit<import('./state.js').Pending, 'expires'>) => Promise<any>} begin
 * @property {(challenge: string) => Promise<import('./state.js').Pending|null>} pending
 * @property {(challenge: string) => Promise<{ ok: true, sender: string } | { ok: false, code: 'challenge_unknown'|'invite_used'|'invite_expired' } | import('./state.js').Verdict>} enrol
 * @property {() => Promise<{ stats: { v1: number, v2: number, at: number }|null, v1used: string|null }>} status
 * @property {(app: string, rows: Array<{ id: string, secret: string, made?: number, used?: number }>) => Promise<{ imported: number, kept: number }>} importSenders
 */

/**
 * @typedef {object} Deps
 * @property {StateClient} state
 * @property {Record<string, unknown>} env
 */

/**
 * @typedef {{ kind: 'secret', sender: string, secret: string } | { kind: 'binding', sender: string } | import('./state.js').Signed} Caller
 * @typedef {{ status: number, body: Record<string, unknown>, headers?: Record<string, string> }} Reply
 */

/** Deliveries in flight at once for one call: Workers allow six open connections per request. */
const IN_FLIGHT = 6;

/**
 * `POST /v2/push` and `POST /v1/push`, and the binding's `push(body)`.
 *
 * @param {Caller} caller @param {unknown} body @param {Deps} deps
 * @returns {Promise<Reply>}
 */
export async function push(caller, body, deps) {
  // Shape first: it needs no state, and a malformed call is answered
  // without touching the object every sender shares.
  const checked = checkPush(body);
  if (!checked.ok) return refuse(400, checked.code, checked.text);
  const request = checked.request;
  const app = APPS.get(request.app);
  if (!app) return refuse(404, 'unknown_app', 'This relay has no app by that id.');
  // v1 IS RETIRED PER APP, and said so without asking the shared object.
  if (caller.kind === 'secret' && v1Retired(app, Date.now())) return retired();

  /** @type {import('./state.js').Auth} */
  let auth;
  if (caller.kind === 'binding') {
    // FROM THE PROPS, AND ONLY FROM apps.json. The binding proves the caller
    // is a Worker the account's owner deployed; apps.json says which app that
    // name may send for and how much.
    const caps = Object.hasOwn(app.bindingSenders, caller.sender) ? app.bindingSenders[caller.sender] : null;
    if (!caps) return refuse(401, 'unauthorised', 'This binding names no sender apps.json lists for this app.');
    auth = { kind: 'binding', sender: caller.sender, caps };
  } else {
    auth = caller;
  }

  // REFUSED BEFORE IT IS COUNTED, a call this relay cannot deliver: an app
  // with no key for a platform would otherwise answer `sent: 0` for a whole
  // page and charge the sender for it.
  const creds = credentialsFor(app, deps.env);
  if (request.items.some((i) => i.platform === 'ios') && !creds.apns) {
    return refuse(422, 'app_has_no_apns', 'This app has no APNs credentials on this relay, so it cannot deliver to iOS.');
  }
  if (request.items.some((i) => i.platform === 'android') && !creds.fcm) {
    return refuse(422, 'app_has_no_fcm', 'This app has no FCM credentials on this relay, so it cannot deliver to Android.');
  }

  const verdict = await deps.state.admit({ auth, app: app.id, scope: request.scope, push: request.push, activity: request.activity });
  if (!verdict.ok) return answerVerdict(verdict, request.scope, caller.kind === 'signed');

  const { sent, dead } = await deliver(request.items, creds);
  return { status: 200, body: { ok: true, sent, dead } };
}

/**
 * `POST /v1/senders`: a new sender, for an app that takes them.
 *
 * @param {unknown} body @param {Deps} deps @returns {Promise<Reply>}
 */
export async function registerSender(body, deps) {
  const checked = checkRegister(body);
  if (!checked.ok) return refuse(400, checked.code, checked.text);
  const app = APPS.get(checked.app);
  if (!app) return refuse(404, 'unknown_app', 'This relay has no app by that id.');
  // v1 REGISTRATION IS ONLY FOR AN `open` APP, and no app is any more: a
  // sender now needs an owner's invite, which is v2 (`beginSender`).
  if (app.senders !== 'open') return refuse(403, 'registration_closed', 'This app does not take new senders here. Ask the relay\'s operator.');
  const made = await deps.state.register(app.id);
  if (!made.ok) return answerVerdict(made, null);
  return {
    status: 201,
    body: { ok: true, sender: made.sender, secret: made.secret, text: 'Keep the secret with the sender: it is shown once and kept here only as a hash.' },
  };
}

/**
 * `DELETE /v1/senders/self`: this sender and its counters, gone.
 *
 * @param {Caller} caller @param {Deps} deps @returns {Promise<Reply>}
 */
export async function forgetSender(caller, deps) {
  if (caller.kind === 'signed') {
    const verdict = await deps.state.forgetSigned(caller);
    if (!verdict.ok) return answerVerdict(verdict, null, true);
    return { status: 200, body: { ok: true, text: FORGOTTEN } };
  }
  if (caller.kind !== 'secret') return unauthorised();
  const done = await deps.state.forget(caller.sender, caller.secret);
  if (done === 'retired') return retired();
  if (done !== 'forgotten') return unauthorised();
  return { status: 200, body: { ok: true, text: FORGOTTEN } };
}

const FORGOTTEN = 'This sender is forgotten. Nothing about it is kept here any more.';

/**
 * `POST /v2/senders` `{ app, invite, key, domain? }`: a registration begun,
 * for a key the relay's owner invited. The invite is checked here, in the
 * order CONTRACT.md lists, before the shared object is asked anything; the
 * object then checks it unused, spends that invite's own cap, and issues the
 * challenge (state.js, `begin`). Nothing is kept for a refused one. Anybody
 * can get this far with a public invite and a public key, so nothing spent
 * here is shared with any other invite.
 *
 * @param {unknown} body @param {Deps} deps @returns {Promise<Reply>}
 */
export async function beginSender(body, deps) {
  // 1. Invites on at all: the deploy passes the owner's public key, derived
  // from the secret, and without the secret there is none.
  const ownerKey = typeof deps.env.RELAY_INVITE_KEY === 'string' ? deps.env.RELAY_INVITE_KEY.trim() : '';
  if (!keyOf(ownerKey)) {
    return refuse(503, 'invites_not_configured', 'This relay takes no new senders until its owner\'s invite key is configured. Senders already registered are not affected.');
  }
  // 2. Shape.
  const b = /** @type {any} */ (body);
  if (typeof b !== 'object' || b === null || Array.isArray(b) || Object.keys(b).some((k) => !['app', 'invite', 'key', 'domain'].includes(k))
    || typeof b.app !== 'string' || !b.app || typeof b.invite !== 'string' || typeof b.key !== 'string') {
    return refuse(400, 'invalid_request', 'Registering a sender is { app, invite, key, domain? }.');
  }
  if (!KEY_RE.test(b.key) || !(await importPublic(b.key))) return refuse(400, 'invalid_request', 'key is the sender\'s P-256 public key: the uncompressed point, base64url, 87 characters.');
  if (b.domain !== undefined && domainProblem(b.domain)) return refuse(400, 'invalid_request', /** @type {string} */ (domainProblem(b.domain)));
  const read = readInvite(b.invite);
  if (!read.ok) return refuse(400, 'invalid_request', read.text);
  const { invite } = read;
  // 3. The owner's, in its one spelling.
  const signed = await inviteSigned(read, ownerKey);
  if (!signed.ok) return refuse(403, 'invite_invalid', signed.text);
  // 4. Current.
  if (!inviteCurrent(invite, Date.now())) {
    return refuse(403, 'invite_expired', `This invite is not usable now: it is usable from ${iso(invite.issuedAt)} until ${iso(invite.expires)}, for at most 30 days. Ask for a new one.`);
  }
  // 5. For this app, which takes invites.
  if (invite.app !== b.app) return refuse(403, 'invite_wrong_app', 'This invite is for another app.');
  const app = APPS.get(b.app);
  if (!app) return refuse(404, 'unknown_app', 'This relay has no app by that id.');
  if (app.senders === 'open') return refuse(403, 'registration_closed', 'This app takes no senders through v2.');
  // 6. For this key: the invite is the owner's word about one key.
  if (invite.key !== b.key) return refuse(403, 'invite_wrong_key', 'This invite is for another key. The key in the request is the one being registered, and it has to be the one the owner invited.');
  // 7. For this host, or for none.
  const domainOk = app.senders === 'invite+domain'
    ? invite.domain !== undefined && b.domain === invite.domain
    : invite.domain === undefined && b.domain === undefined;
  if (!domainOk) {
    return refuse(403, 'invite_wrong_domain', app.senders === 'invite+domain'
      ? 'This app\'s senders prove a domain: the invite names one, and the request names the same.'
      : 'This app\'s senders prove no domain, so neither the invite nor the request names one.');
  }
  if (app.revokedKeys.includes(b.key)) return revoked();
  // 8. Unused, then the cap, then the challenge, in the shared object.
  const made = await deps.state.begin({ app: app.id, key: b.key, domain: invite.domain, invite: invite.nonce, inviteExpires: invite.expires });
  if (made.ok) return { status: 202, body: { ok: true, challenge: made.challenge, expiresAt: made.expiresAt } };
  if (made.code === 'invite_used') return inviteUsed();
  return answerVerdict(made, null);
}

/**
 * `POST /v2/senders/verify` `{ challenge, ts, proof }`: a registration
 * finished. `proof` is the new key's signature over the registration, which
 * covers the relay's challenge, the invite and this relay's host, so it is
 * good for nothing else. For an `invite+domain` app the domain is checked
 * after it, here in the Worker and not in the shared object, which a
 * five-second fetch would hold up for everybody. A failed check leaves the
 * registration pending and the invite unused, so the sender can fix its
 * route and verify again until the challenge expires.
 *
 * ASKED AGAIN AFTER IT FINISHED, with the same challenge and a fresh proof,
 * it answers the same 201 and the same sender, and checks the domain no
 * more: an answer lost on the way does not strand the sender (state.js,
 * `enrol`).
 *
 * @param {unknown} body @param {string} host the relay's host, as it was asked
 * @param {Deps} deps @returns {Promise<Reply>}
 */
export async function verifySender(body, host, deps) {
  const b = /** @type {any} */ (body);
  if (typeof b !== 'object' || b === null || Array.isArray(b) || Object.keys(b).some((k) => !['challenge', 'ts', 'proof'].includes(k))
    || typeof b.challenge !== 'string' || !CHALLENGE_RE.test(b.challenge) || !Number.isSafeInteger(b.ts)
    || typeof b.proof !== 'string' || !SIGNATURE_RE.test(b.proof)) {
    return refuse(400, 'invalid_request', 'Verifying a registration is { challenge, ts, proof }: the challenge the relay issued, milliseconds since the epoch, and the new key\'s signature, 86 characters.');
  }
  const row = await deps.state.pending(b.challenge);
  if (!row) return challengeUnknown();
  if (Math.abs(Date.now() - b.ts) > SIGNED_SKEW) return stale();
  const text = relaySigningInput('register', { app: row.app, challenge: b.challenge, domain: row.domain, host, invite: row.invite, key: row.key, ts: b.ts });
  if (!(await verifyP256(row.key, b.proof, text))) return refuse(401, 'proof_invalid', 'The proof is not the registered key\'s signature over this registration.');
  const app = APPS.get(row.app);
  if (!app || app.senders === 'open' || (app.senders === 'invite+domain' && row.domain === undefined)) {
    return refuse(403, 'registration_closed', 'This app takes no senders through v2.');
  }
  if (app.revokedKeys.includes(row.key)) return revoked();
  if (app.senders === 'invite+domain' && !row.done) {
    const checked = await checkDomain(/** @type {string} */ (row.domain), b.challenge, row.key);
    if (!checked.ok) return { status: 422, body: { ok: false, error: { code: 'domain_check_failed', reason: checked.reason, text: checked.text } } };
  }
  const made = await deps.state.enrol(b.challenge);
  if (!made.ok) {
    if (made.code === 'invite_used') return inviteUsed();
    if (made.code === 'invite_expired') return refuse(403, 'invite_expired', 'The invite this registration began with has expired since. Ask for a new one.');
    if (made.code === 'challenge_unknown') return challengeUnknown();
    return answerVerdict(/** @type {Exclude<import('./state.js').Verdict, { ok: true }>} */ (made), null);
  }
  return { status: 201, body: { ok: true, sender: /** @type {{ sender: string }} */ (made).sender, text: 'Registered. Sign every request with this key; the relay keeps the public key and nothing secret.' } };
}

/**
 * `GET /v2/status`: public counts, so the owner can tell when v1 can close.
 * The owner key's kid (or null: invites off), how many v1 and v2 senders the
 * last hourly sweep counted (null until it has run), the latest day any app's
 * v1 closes (null when none has a date), and the last UTC day any v1 call was
 * admitted. No sender id, no key, no domain.
 *
 * @param {Deps} deps @returns {Promise<Reply>}
 */
export async function status(deps) {
  const ownerKey = typeof deps.env.RELAY_INVITE_KEY === 'string' ? deps.env.RELAY_INVITE_KEY.trim() : '';
  const { stats, v1used } = await deps.state.status();
  const days = [...APPS.values()].map((a) => a.v1Until).filter((d) => d !== null).sort();
  return {
    status: 200,
    body: {
      ok: true,
      invites: await kidOf(ownerKey),
      senders: stats ? { v1: stats.v1, v2: stats.v2 } : null,
      v1: { until: days.at(-1) ?? null, lastUsedDay: v1used },
      countedAt: stats?.at ?? null,
    },
    headers: { 'cache-control': 'public, max-age=60' },
  };
}

/** @param {number} ms */
function iso(ms) {
  return new Date(ms).toISOString();
}

/** @returns {Reply} */
function retired() {
  return refuse(410, 'version_retired', 'v1 is retired for this app. Senders sign their requests in v2, with an owner\'s invite: see docs/push.md.');
}

/** @returns {Reply} */
function revoked() {
  return refuse(401, 'revoked', 'The relay\'s owner has revoked this sender\'s key.');
}

/** @returns {Reply} */
function stale() {
  return refuse(401, 'stale', 'This request\'s ts is more than five minutes from the relay\'s clock.');
}

/** @returns {Reply} */
function inviteUsed() {
  return refuse(409, 'invite_used', 'This invite has registered a sender already. An invite is good once.');
}

/** @returns {Reply} */
function challengeUnknown() {
  return refuse(404, 'challenge_unknown', 'There is no registration waiting on that challenge: it expired, finished, or never was. Start again with POST /v2/senders.');
}

/** How long the import route stays open after the import run opens it. */
export const IMPORT_OPEN_FOR = 3600_000;

/**
 * Whether the import route is open: the Worker has a `RELAY_IMPORT_KEY`, and
 * `RELAY_IMPORT_OPENED_AT` (ms since the epoch, which the import run puts beside
 * it) is within the last IMPORT_OPEN_FOR. So a route nobody closes closes
 * itself, and a key with no opening time opens nothing.
 *
 * @param {Record<string, unknown>} env
 */
export function importOpen(env) {
  const key = env.RELAY_IMPORT_KEY;
  const opened = Number(env.RELAY_IMPORT_OPENED_AT);
  const since = Date.now() - opened;
  return typeof key === 'string' && key !== '' && Number.isSafeInteger(opened) && since >= 0 && since <= IMPORT_OPEN_FOR;
}

/**
 * `POST /v1/import`, the one-time import of Fleetwright's registrations.
 * Answered only while the route is open (`importOpen`), and only to its key;
 * the import workflow opens and closes it (README.md, "The import"). Not part
 * of contract v1.
 *
 * @param {string} key the bearer the request carried @param {unknown} body @param {Deps} deps
 * @returns {Promise<Reply>}
 */
export async function importSenders(key, body, deps) {
  if (!importOpen(deps.env)) return refuse(404, 'not_found', 'Not a path this relay answers.');
  const expected = /** @type {string} */ (deps.env.RELAY_IMPORT_KEY);
  // Compared as hashes, like a sender's secret.
  if (!key || (await sha256(key)) !== (await sha256(expected))) return unauthorised();
  const b = /** @type {any} */ (body);
  const app = typeof b?.app === 'string' ? APPS.get(b.app) : undefined;
  if (!app) return refuse(400, 'invalid_request', 'An import is { app, senders: [{ id, secret, made?, used? }] } for an app this relay has.');
  const rows = Array.isArray(b.senders) ? b.senders : null;
  const valid = rows?.every((/** @type {any} */ r) => SENDER_RE.test(r?.id ?? '') && HASH_RE.test(r?.secret ?? '')
    && (r.made === undefined || Number.isSafeInteger(r.made)) && (r.used === undefined || Number.isSafeInteger(r.used)));
  if (!rows || !valid) return refuse(400, 'invalid_request', 'Each sender is { id, secret } with a 22-character id and the SHA-256 of its secret in hex.');
  const counts = await deps.state.importSenders(app.id, rows.map((/** @type {any} */ r) => ({ id: r.id, secret: r.secret, made: r.made, used: r.used })));
  return { status: 200, body: { ok: true, ...counts } };
}

/**
 * Every item to its provider, a few at a time, each failing alone: one
 * phone's bad answer, or a connection that reset, costs that phone and not
 * the page behind it.
 *
 * @param {import('./validate.js').Item[]} items
 * @param {ReturnType<typeof credentialsFor>} creds
 */
async function deliver(items, creds) {
  const apns = creds.apns ? apnsClient(creds.apns, quiet) : null;
  const fcm = creds.fcm ? fcmClient(creds.fcm, quiet) : null;
  // ONE EXCHANGE, not one per device: an account Google refuses fails every
  // Android item at once rather than asking a hundred times.
  const fcmReady = fcm && items.some((i) => i.platform === 'android')
    ? await fcm.ready().then(() => true, () => false)
    : false;

  let sent = 0;
  /** @type {string[]} */
  const dead = [];
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const item = items[next++];
      /** @type {import('./apns.js').Outcome} */
      let outcome = 'failed';
      try {
        if (item.platform === 'ios' && apns) outcome = await apns.deliver(item);
        else if (item.platform === 'android' && fcm && fcmReady) outcome = await fcm.deliver(item);
      } catch {
        quiet.failed(`${item.platform} delivery`);
      }
      if (outcome === 'sent') sent++;
      else if (outcome === 'dead') dead.push(item.token);
    }
  }
  await Promise.all(Array.from({ length: Math.min(IN_FLIGHT, items.length) }, worker));
  return { sent, dead };
}

/**
 * @param {Exclude<import('./state.js').Verdict, { ok: true }>} verdict
 * @param {string|null} scope
 * @param {boolean} [signed] whether the caller signs, which changes what "not this sender" means
 * @returns {Reply}
 */
function answerVerdict(verdict, scope, signed = false) {
  if (verdict.code === 'app_mismatch') return refuse(403, 'app_mismatch', 'This sender sends for another app.');
  if (verdict.code === 'stale') return stale();
  if (verdict.code === 'revoked') return revoked();
  if (verdict.code === 'replayed') return refuse(401, 'replayed', 'This request was sent before. Every signed request has a nonce of its own, good once.');
  if (verdict.code === 'unknown_sender') return refuse(401, 'unknown_sender', 'This relay has no sender by that id: it was forgotten (unused for 180 days, or deleted), or never was. Register again, with a new invite for the same key.');
  if (verdict.code !== 'limited') return signed ? refuse(401, 'unauthorised', 'That is not a sender this relay knows, or not its signature over this request.') : unauthorised();
  if (verdict.cap === 'replay') {
    const seconds = Math.max(1, Math.ceil((verdict.resetAt - Date.now()) / 1000));
    return {
      status: 429,
      body: {
        ok: false,
        limited: true,
        limit: verdict.limit,
        resetAt: verdict.resetAt,
        error: { code: 'limited', text: `This sender has made more than ${verdict.limit} signed requests in five minutes, more than the relay remembers nonces for. It can send again at ${iso(verdict.resetAt)}.` },
      },
      headers: { 'retry-after': String(seconds) },
    };
  }
  // TOLD, with the cap and when it resets. A silent drop would look like a
  // delivery failure, and a sender cannot fix what it is not told about.
  const whose = verdict.cap === 'scope' ? `Scope ${scope} of this sender is`
    : verdict.cap === 'app' ? 'Every sender of this app together is'
      : verdict.cap === 'everybody' ? 'Registering is'
        : verdict.cap === 'invite' ? 'This invite is' : 'This sender is';
  const what = verdict.kind === 'activity' ? 'Live Activity updates'
    : verdict.cap === 'invite' ? 'registrations begun'
      : verdict.kind === 'register' ? 'new senders' : 'notifications';
  const seconds = Math.max(1, Math.ceil((verdict.resetAt - Date.now()) / 1000));
  return {
    status: 429,
    body: {
      ok: false,
      limited: true,
      limit: verdict.limit,
      resetAt: verdict.resetAt,
      error: { code: 'limited', text: `${whose} over the relay's cap of ${verdict.limit} ${what} an hour. It resets at ${new Date(verdict.resetAt).toISOString()}.` },
    },
    headers: { 'retry-after': String(seconds) },
  };
}

/** @returns {Reply} */
export function unauthorised() {
  return refuse(401, 'unauthorised', 'That is not a sender this relay knows, or not its secret.');
}

/** @returns {Reply} */
export function tooBig() {
  return refuse(413, 'too_large', `A request is at most ${MAX_BODY} bytes.`);
}

/** @param {number} status @param {string} code @param {string} text @returns {Reply} */
export function refuse(status, code, text) {
  return { status, body: { ok: false, error: { code, text } } };
}

/**
 * @typedef {{ refused: (provider: string, status: number) => void, failed: (what: string) => void }} Quiet
 */

/**
 * The only logger anything here gets. A provider's refusal is its name and
 * HTTP status; anything that throws is what was being done. Never a token, a
 * payload, a sender, a scope or a provider's words.
 *
 * @type {Quiet}
 */
export const quiet = Object.freeze({
  refused(provider, status) {
    console.warn(`relay: ${provider} refused one (${Number(status) || 'no status'})`);
  },
  failed(what) {
    console.warn(`relay: ${what} failed`);
  },
});
