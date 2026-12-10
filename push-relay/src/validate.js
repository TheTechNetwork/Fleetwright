// What a request has to look like, and nothing more. contract/v1.json says
// the same in OpenAPI; test/contract.test.js holds the two to agreeing, case
// by case, so neither can drift without a test failing.
//
// THE SHAPE, NEVER THE CONTENT. The relay checks that an item names a
// platform and carries that platform's fields, that a token is a plausible
// length, that the APNs headers are from the list below, that the sender did
// not try to choose the topic or the FCM target, and sizes. It never looks
// inside `apns.payload` or `fcm.message` beyond the three FCM fields the
// relay sets itself, and it never logs either: the payload is somebody's
// notification, usually sealed to a phone the relay has no key for.

import { MAX_APNS_PAYLOAD, MAX_ITEMS, MAX_TOKEN, SCOPE_RE } from './limits.js';

/** The APNs headers a sender may set. Not `apns-topic`: that is the app's, from apps.json. */
export const APNS_HEADERS = Object.freeze(['apns-push-type', 'apns-priority', 'apns-expiration', 'apns-collapse-id']);
export const PUSH_TYPES = Object.freeze(['alert', 'background', 'liveactivity']);
/** The FCM message fields the relay sets or forbids: it sets `token`, and a sender may not aim elsewhere. */
export const FCM_FORBIDDEN = Object.freeze(['token', 'topic', 'condition']);

/**
 * @typedef {{ platform: 'ios', token: string, apns: { headers: Record<string, string>, payload: Record<string, unknown> } }} IosItem
 * @typedef {{ platform: 'android', token: string, fcm: { message: Record<string, unknown> } }} AndroidItem
 * @typedef {IosItem|AndroidItem} Item
 * @typedef {{ app: string, scope: string|null, items: Item[], push: number, activity: number }} PushRequest
 *   `push` and `activity` are how many of each the call spends: a Live
 *   Activity item is counted under activity, everything else under push
 * @typedef {{ ok: false, code: string, text: string }} Refusal
 */

/**
 * A `POST /v1/push` body, checked.
 *
 * @param {unknown} body
 * @returns {{ ok: true, request: PushRequest }|Refusal}
 */
export function checkPush(body) {
  if (!isObject(body)) return invalid('A push is a JSON object: { app, scope?, items }.');
  const extra = unknownKey(body, ['app', 'scope', 'items']);
  if (extra) return invalid(`A push has app, scope and items, and not ${extra}.`);
  if (typeof body.app !== 'string' || !body.app) return invalid('A push names its app.');
  if (body.scope !== undefined && (typeof body.scope !== 'string' || !SCOPE_RE.test(body.scope))) {
    return invalid('A scope is 1 to 64 letters, digits, hyphens or underscores.');
  }
  const items = body.items;
  if (!Array.isArray(items) || items.length < 1 || items.length > MAX_ITEMS) return invalid(`A push is 1 to ${MAX_ITEMS} items.`);
  let push = 0;
  let activity = 0;
  for (let i = 0; i < items.length; i++) {
    const problem = itemProblem(items[i]);
    if (problem) return invalid(`Item ${i + 1}: ${problem}`);
    if (items[i].platform === 'ios' && items[i].apns.headers['apns-push-type'] === 'liveactivity') activity++;
    else push++;
  }
  return { ok: true, request: { app: body.app, scope: body.scope ?? null, items: /** @type {Item[]} */ (items), push, activity } };
}

/**
 * A `POST /v1/senders` body, checked.
 *
 * @param {unknown} body @returns {{ ok: true, app: string }|Refusal}
 */
export function checkRegister(body) {
  if (!isObject(body) || typeof body.app !== 'string' || !body.app || unknownKey(body, ['app'])) {
    return invalid('Registering a sender is { app }, the app it will send for.');
  }
  return { ok: true, app: body.app };
}

/**
 * What is wrong with one item, in words that quote none of it, or null.
 *
 * @param {any} item @returns {string|null}
 */
function itemProblem(item) {
  if (!isObject(item)) return 'an item is an object.';
  if (typeof item.token !== 'string' || item.token.length < 1 || item.token.length > MAX_TOKEN) {
    return `a token is 1 to ${MAX_TOKEN} characters.`;
  }
  if (item.platform === 'ios') {
    const extra = unknownKey(item, ['platform', 'token', 'apns']);
    if (extra) return `an ios item has platform, token and apns, and not ${extra}.`;
    const apns = item.apns;
    if (!isObject(apns) || unknownKey(apns, ['headers', 'payload'])) return 'apns is { headers, payload }.';
    const headers = apns.headers;
    if (!isObject(headers)) return 'apns.headers is an object.';
    const header = unknownKey(headers, APNS_HEADERS);
    // Named, because a sender that sets apns-topic needs to be told the
    // relay chose the topic, not that its request was malformed somehow.
    if (header) return `${header} is not a header a sender sets; the relay sets the topic and the token.`;
    if (!PUSH_TYPES.includes(headers['apns-push-type'])) return 'apns-push-type is alert, background or liveactivity.';
    if (headers['apns-priority'] !== '5' && headers['apns-priority'] !== '10') return 'apns-priority is "5" or "10".';
    // `typeof` first: a pattern test turns a number, a list or an object into
    // a string before matching it, and a header is sent as the string it is.
    const expiration = headers['apns-expiration'];
    if (expiration !== undefined && (typeof expiration !== 'string' || !/^[0-9]{1,10}$/.test(expiration))) {
      return 'apns-expiration is seconds since the epoch, as a string of digits.';
    }
    const collapse = headers['apns-collapse-id'];
    if (collapse !== undefined && (typeof collapse !== 'string' || !/^[\x20-\x7e]{1,64}$/.test(collapse))) {
      return 'apns-collapse-id is 1 to 64 printable ASCII characters.';
    }
    if (!isObject(apns.payload)) return 'apns.payload is an object.';
    // Measured, not read: the bytes Apple will be sent.
    if (new TextEncoder().encode(JSON.stringify(apns.payload)).byteLength > MAX_APNS_PAYLOAD) {
      return `apns.payload is at most ${MAX_APNS_PAYLOAD} bytes, Apple's limit.`;
    }
    return null;
  }
  if (item.platform === 'android') {
    const extra = unknownKey(item, ['platform', 'token', 'fcm']);
    if (extra) return `an android item has platform, token and fcm, and not ${extra}.`;
    const fcm = item.fcm;
    if (!isObject(fcm) || unknownKey(fcm, ['message']) || !isObject(fcm.message)) return 'fcm is { message }.';
    const aimed = FCM_FORBIDDEN.find((k) => Object.hasOwn(fcm.message, k));
    if (aimed) return `fcm.message.${aimed} is the relay's to set, not the sender's.`;
    return null;
  }
  return 'platform is ios or android.';
}

/** @param {unknown} v @returns {v is Record<string, any>} */
function isObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The first own key not in `allowed`, or null. @param {Record<string, unknown>} o @param {readonly string[]} allowed */
function unknownKey(o, allowed) {
  return Object.keys(o).find((k) => !allowed.includes(k)) ?? null;
}

/** @param {string} text @returns {Refusal} */
function invalid(text) {
  return { ok: false, code: 'invalid_request', text };
}
