// Apple Push Notification service: one item, delivered with the app's own
// key, to the topic apps.json names. Delivery only. The sender built the
// payload and chose the push type, priority, expiry and collapse id; this adds
// the device token, the topic and the provider token, and maps Apple's answer
// to sent, dead or failed.
//
// Adapted from Fleetwright's src/fleet/push.js (`apnsPusher`,
// `fetchDeliver`). What is left behind there is everything
// that composed a notification: titles, categories, the sealed envelope.
//
// HTTP/2 IS REQUIRED by Apple, and a Worker's fetch negotiates it. Node's
// does not, so nothing here is meant to reach Apple from Node; the tests put
// a stand-in for Apple where `fetch` is.

import { signJwtES256 } from './jwt.js';

/** @typedef {'sent'|'dead'|'failed'} Outcome */

/**
 * Provider tokens, per key, for as long as the isolate lives. Apple rejects a
 * token older than an hour and throttles one regenerated more often than
 * every twenty minutes, and an isolate serves many requests: thirty minutes
 * is inside both.
 *
 * THE PROMISE IS KEPT, not the token: a call's first few deliveries start
 * together (relay.js, IN_FLIGHT), and each finding nothing cached would sign
 * a token of its own, which is exactly the regenerating Apple throttles.
 *
 * PER ISOLATE, NOT PER RELAY. Cloudflare runs as many isolates as traffic
 * needs, and each signs its own token on its first delivery, so Apple sees
 * one new token per isolate per thirty minutes. That is ordinary for a
 * provider and was left so. If Apple ever answers TooManyProviderTokenUpdates
 * (it is logged as a refused 429), the token moves into the Durable Object
 * and every isolate asks it for the current one.
 *
 * @type {Map<string, { token: Promise<string>, made: number }>}
 */
const bearers = new Map();
const BEARER_FOR = 30 * 60_000;

/**
 * @param {import('./apps.js').ApnsCredentials} creds
 * @param {import('./relay.js').Quiet} log
 */
export function apnsClient(creds, log) {
  const host = creds.production ? 'api.push.apple.com' : 'api.sandbox.push.apple.com';
  const cacheKey = `${creds.teamId}\n${creds.keyId}\n${creds.key}`;

  function bearer() {
    const at = Date.now();
    const cached = bearers.get(cacheKey);
    if (cached && at >= cached.made && at - cached.made < BEARER_FOR) return cached.token;
    const token = signJwtES256({ iss: creds.teamId, iat: Math.floor(at / 1000) }, creds.key, creds.keyId);
    bearers.set(cacheKey, { token, made: at });
    // A key that will not sign is not remembered as one that did.
    token.catch(() => bearers.get(cacheKey)?.token === token && bearers.delete(cacheKey));
    return token;
  }

  return {
    /**
     * @param {{ token: string, apns: { headers: Record<string, string>, payload: unknown } }} item
     * @returns {Promise<Outcome>}
     */
    async deliver(item) {
      const live = item.apns.headers['apns-push-type'] === 'liveactivity';
      // THE TOPIC IS NEVER THE SENDER'S. It is what binds a notification to
      // one app on the phone, so it comes from apps.json, and a Live
      // Activity's is the bundle id with Apple's suffix: Apple rejects a
      // liveactivity push to the bare bundle id, and never delivers an alert
      // to an activity token.
      const topic = live ? `${creds.topic}.push-type.liveactivity` : creds.topic;
      // THE TOKEN IS ONE PATH SEGMENT, encoded. Interpolated as it is, URL
      // serialisation turns `zz/../<token>` into another phone's address
      // (Fleetwright #351), and a sender can hand the relay any string.
      const res = await fetch(`https://${host}/3/device/${encodeURIComponent(item.token)}`, {
        method: 'POST',
        headers: { ...item.apns.headers, 'apns-topic': topic, authorization: `bearer ${await bearer()}` },
        // AS SENT, never read or rebuilt: a relay that edited a notification
        // could change what somebody is agreeing to.
        body: JSON.stringify(item.apns.payload),
      });
      if (res.status === 200) {
        await res.body?.cancel();
        return 'sent';
      }
      const reason = await reasonOf(res);
      // 410 is Apple saying the app is gone or the activity ended.
      // BadDeviceToken is a token that was never valid for this environment,
      // most often a sandbox token sent to production; either way it will
      // never be delivered to, and the sender should drop it.
      if (res.status === 410 || reason === 'BadDeviceToken' || reason === 'Unregistered' || reason === 'ExpiredToken') return 'dead';
      log.refused('apns', res.status);
      return 'failed';
    },
  };
}

/**
 * Apple's one-word reason, and nothing else from the answer.
 *
 * @param {Response} res
 */
async function reasonOf(res) {
  try {
    const body = /** @type {any} */ (await res.json());
    return typeof body?.reason === 'string' ? body.reason : '';
  } catch {
    return '';
  }
}
