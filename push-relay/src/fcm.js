// Firebase Cloud Messaging, HTTP v1: one item, delivered with the app's own
// service account. Delivery only. The sender built the whole `message`; this
// sets its `token`, which the sender may not (validate.js), exchanges the
// service account for an access token, and maps Google's answer to sent, dead
// or failed.
//
// Adapted from Fleetwright's src/fleet/push.js (`fcmPusher`,
// `parseServiceAccount`).
//
// NO `restricted_package_name` IS ADDED. apps.json records the app's package,
// but FCM already binds delivery to the service account's Firebase project,
// and Fleetwright's debug build (`applicationIdSuffix ".debug"`) shares that
// project under another package, so pinning it here would refuse a build
// that works today.

import { signJwtRS256 } from './jwt.js';

/**
 * Access tokens, per service account, for as long as the isolate lives: an
 * OAuth round trip per notification would double the latency of the thing
 * whose point is being fast.
 *
 * @type {Map<string, { token: string, expires: number }>}
 */
const accessTokens = new Map();

/**
 * @param {import('./apps.js').FcmCredentials} account
 * @param {import('./relay.js').Quiet} log
 */
export function fcmClient(account, log) {
  const cacheKey = `${account.client_email}\n${account.private_key}`;

  /** An access token, or a throw that says only that the exchange failed. */
  async function accessToken() {
    const cached = accessTokens.get(cacheKey);
    if (cached && cached.expires > Date.now() + 60_000) return cached.token;
    const iat = Math.floor(Date.now() / 1000);
    const assertion = await signJwtRS256({
      iss: account.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat,
      exp: iat + 3600,
    }, account.private_key);
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    });
    const body = /** @type {any} */ (res.ok ? await res.json().catch(() => null) : null);
    if (typeof body?.access_token !== 'string') {
      log.refused('fcm-token', res.status);
      throw new Error('the FCM token exchange failed');
    }
    accessTokens.set(cacheKey, { token: body.access_token, expires: Date.now() + (Number(body.expires_in) || 3600) * 1000 });
    return body.access_token;
  }

  return {
    /** Ready to send, or a throw: asked once per call, so a bad account costs one exchange, not one per device. */
    ready: accessToken,

    /**
     * @param {{ token: string, fcm: { message: Record<string, unknown> } }} item
     * @returns {Promise<import('./apns.js').Outcome>}
     */
    async deliver(item) {
      const res = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(account.project_id)}/messages:send`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await accessToken()}`, 'content-type': 'application/json' },
        // The sender's message as it sent it, with the token the relay was
        // given, set last so nothing in the message can replace it.
        body: JSON.stringify({ message: { ...item.fcm.message, token: item.token } }),
      });
      if (res.ok) {
        await res.body?.cancel();
        return 'sent';
      }
      const status = await statusOf(res);
      // UNREGISTERED is an uninstalled app or a replaced token: dead for good.
      if (res.status === 404 || status === 'UNREGISTERED') return 'dead';
      // INVALID_ARGUMENT IS NOT DEAD. It is what FCM says to a token that is
      // not an FCM token at all, which is what an iOS app's APNs token looks
      // like to it, and in Fleetwright reporting it dead made a phone silently
      // unregister itself. Failed, and the sender keeps the registration.
      log.refused('fcm', res.status);
      return 'failed';
    },
  };
}

/**
 * Google's error status word (`UNREGISTERED`, `INVALID_ARGUMENT`), from the
 * error itself or from FCM's own detail, and nothing else from the answer.
 *
 * @param {Response} res
 */
async function statusOf(res) {
  try {
    const error = /** @type {any} */ (await res.json())?.error;
    const detail = Array.isArray(error?.details) ? error.details.find((/** @type {any} */ d) => typeof d?.errorCode === 'string') : null;
    return String(detail?.errorCode ?? error?.status ?? '');
  } catch {
    return '';
  }
}

/**
 * A service account from a secret, in either of the two forms it survives
 * being one: JSON, which `wrangler secret put` takes on stdin, or base64 of
 * it, which survives anything that mangles newlines.
 *
 * @param {string} raw
 * @returns {any|null}
 */
export function parseServiceAccount(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // JSON first: it is unambiguous, and base64 of a JSON document never starts with a brace.
  if (trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  try {
    const binary = atob(trimmed.replace(/\s+/g, ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}
