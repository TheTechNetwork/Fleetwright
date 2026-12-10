// Pushes the relay refuses as malformed, one per rule in CONTRACT.md, "What
// the relay checks", and pushes it accepts. Shared by test/validation.test.js,
// which holds the relay to refusing each, and test/contract.test.js, which
// holds contract/v1.json to the relay's verdict on every one, both ways, so
// the two cannot drift apart.

import { MAX_ITEMS } from '../../src/limits.js';
import { activityItem, androidItem, iosItem } from './relay.mjs';

/** A push body around items. @param {unknown[]} items @param {Record<string, unknown>} [more] */
const body = (items, more = {}) => ({ app: 'fleetwright', items, ...more });
const headers = iosItem('t').apns.headers;

/**
 * @type {Array<{ name: string, body: unknown, schema?: false }>}
 *   `schema: false` for a rule JSON Schema cannot say, which the contract
 *   states in words instead
 */
export const REFUSED = [
  { name: 'no items', body: body([]) },
  { name: `more than ${MAX_ITEMS} items`, body: body(Array.from({ length: MAX_ITEMS + 1 }, (_, i) => iosItem(`t${i}`))) },
  { name: 'no app', body: { items: [iosItem('t')] } },
  { name: 'a field the contract does not have', body: body([iosItem('t')], { category: 'answer.yesno' }) },
  { name: 'a scope with a space', body: body([iosItem('t')], { scope: 'tenant one' }) },
  { name: 'a scope of 65 characters', body: body([iosItem('t')], { scope: 'a'.repeat(65) }) },
  { name: 'an empty token', body: body([iosItem('')]) },
  { name: 'a token of 401 characters', body: body([iosItem('a'.repeat(401))]) },
  { name: 'a platform the relay does not know', body: body([{ ...iosItem('t'), platform: 'web' }]) },
  { name: 'an ios item carrying fcm', body: body([{ ...iosItem('t'), fcm: { message: {} } }]) },
  { name: 'an android item carrying apns', body: body([{ ...androidItem('t'), apns: iosItem('t').apns }]) },
  { name: 'an ios item with no apns', body: body([{ platform: 'ios', token: 't' }]) },
  { name: 'the sender choosing the topic', body: body([iosItem('t', { 'apns-topic': 'com.somebody.else' })]) },
  { name: 'a header off the list', body: body([iosItem('t', { 'apns-id': 'x' })]) },
  { name: 'a push type off the list', body: body([iosItem('t', { 'apns-push-type': 'voip' })]) },
  { name: 'a numeric priority', body: body([{ ...iosItem('t'), apns: { ...iosItem('t').apns, headers: { 'apns-push-type': 'alert', 'apns-priority': 10 } } }]) },
  { name: 'a priority of 1', body: body([iosItem('t', { 'apns-priority': '1' })]) },
  { name: 'an expiration that is not digits', body: body([iosItem('t', { 'apns-expiration': 'tomorrow' })]) },
  { name: 'a collapse id of 65 characters', body: body([iosItem('t', { 'apns-collapse-id': 'c'.repeat(65) })]) },
  // A header's value is a string; a pattern test would read these as one.
  { name: 'an expiration that is a number', body: body([iosItem('t', /** @type {any} */ ({ 'apns-expiration': 1765371600 }))]) },
  { name: 'a collapse id that is an object', body: body([iosItem('t', /** @type {any} */ ({ 'apns-collapse-id': {} }))]) },
  { name: 'a collapse id that is a list', body: body([iosItem('t', /** @type {any} */ ({ 'apns-collapse-id': ['x'] }))]) },
  { name: 'a payload that is a list', body: body([{ ...iosItem('t'), apns: { headers, payload: [] } }]) },
  { name: 'a payload over Apple\'s 4096 bytes', body: body([{ ...iosItem('t'), apns: { headers, payload: { e: 'x'.repeat(4096) } } }]), schema: false },
  { name: 'an FCM message that names its own token', body: body([{ ...androidItem('t'), fcm: { message: { token: 'another-phone' } } }]) },
  { name: 'an FCM message aimed at a topic', body: body([{ ...androidItem('t'), fcm: { message: { topic: 'everyone' } } }]) },
  { name: 'an FCM message aimed at a condition', body: body([{ ...androidItem('t'), fcm: { message: { condition: "'a' in topics" } } }]) },
  { name: 'an FCM message that is a string', body: body([{ ...androidItem('t'), fcm: { message: 'hello' } }]) },
];

/** Pushes the relay accepts, at the edges of each rule. */
export const ACCEPTED = [
  { name: 'one iOS alert', body: body([iosItem('t')]) },
  { name: 'every optional header, at its longest', body: body([iosItem('t', { 'apns-expiration': '9999999999', 'apns-collapse-id': '~'.repeat(64) })], { scope: 'a'.repeat(64) }) },
  { name: 'a background push', body: body([iosItem('t', { 'apns-push-type': 'background', 'apns-priority': '5' })]) },
  { name: 'a Live Activity update', body: body([activityItem('t')]) },
  { name: 'an Android message with no fields', body: body([{ platform: 'android', token: 't', fcm: { message: {} } }]) },
  { name: 'a token of 400 characters', body: body([androidItem('a'.repeat(400))]) },
  { name: `${MAX_ITEMS} items of both platforms`, body: body(Array.from({ length: MAX_ITEMS }, (_, i) => (i % 2 ? iosItem(`t${i}`) : androidItem(`t${i}`)))) },
];
