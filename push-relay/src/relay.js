// The one handler both ways in call: the HTTPS entrypoint (worker.js), for a
// sender holding a secret, and the binding entrypoint (sender.js), for a
// Worker on the same Cloudflare account named by its binding's props. Each
// call is validated, authorised and counted, then delivered with the app's
// own credentials, in that order, and the answer is the same object either
// way. CONTRACT.md and contract/v1.json are the specification.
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

import { APPS, credentialsFor } from './apps.js';
import { apnsClient } from './apns.js';
import { fcmClient } from './fcm.js';
import { MAX_BODY } from './limits.js';
import { HASH_RE, SENDER_RE, sha256 } from './state.js';
import { checkPush, checkRegister } from './validate.js';

/**
 * The state the handler asks, which is the RelayState Durable Object's stub
 * in the Worker (state.js says what each method keeps).
 *
 * @typedef {object} StateClient
 * @property {(app: string) => Promise<any>} register
 * @property {(ask: { auth: import('./state.js').Auth, app: string, scope: string|null, push: number, activity: number }) => Promise<import('./state.js').Verdict>} admit
 * @property {(sender: string, secret: string) => Promise<boolean>} forget
 * @property {(app: string, rows: Array<{ id: string, secret: string, made?: number, used?: number }>) => Promise<{ imported: number, kept: number }>} importSenders
 */

/**
 * @typedef {object} Deps
 * @property {StateClient} state
 * @property {Record<string, unknown>} env
 */

/**
 * @typedef {{ kind: 'secret', sender: string, secret: string } | { kind: 'binding', sender: string }} Caller
 * @typedef {{ status: number, body: Record<string, unknown>, headers?: Record<string, string> }} Reply
 */

/** Deliveries in flight at once for one call: Workers allow six open connections per request. */
const IN_FLIGHT = 6;

/**
 * `POST /v1/push`, and the binding's `push(body)`.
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
  if (!verdict.ok) return answerVerdict(verdict, request.scope);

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
  // Invitations are a later version: an app that wants them takes no new
  // senders through this route at all.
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
  if (caller.kind !== 'secret' || !(await deps.state.forget(caller.sender, caller.secret))) return unauthorised();
  return { status: 200, body: { ok: true, text: 'This sender is forgotten. Nothing about it is kept here any more.' } };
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
 * @returns {Reply}
 */
function answerVerdict(verdict, scope) {
  if (verdict.code !== 'limited') return verdict.code === 'app_mismatch' ? refuse(403, 'app_mismatch', 'This sender sends for another app.') : unauthorised();
  // TOLD, with the cap and when it resets. A silent drop would look like a
  // delivery failure, and a sender cannot fix what it is not told about.
  const whose = verdict.cap === 'scope' ? `Scope ${scope} of this sender is`
    : verdict.cap === 'app' ? 'Every sender of this app together is'
      : verdict.cap === 'everybody' ? 'Registering is' : 'This sender is';
  const what = verdict.kind === 'activity' ? 'Live Activity updates' : verdict.kind === 'register' ? 'new senders' : 'notifications';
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
