// The apps this relay delivers for: their public identifiers from apps.json,
// which is committed and reviewed, and their credentials from the Worker's
// secrets, which are not. Adding an app is a commit to apps.json plus the
// owner putting its secrets on the Worker through the approved deploy
// (README.md, "Onboarding an app"). Nothing here knows what any app is for.
//
// WHAT IS PUBLIC AND WHAT IS NOT. A bundle id, a package name and a binding
// sender's name are identifiers anybody with the app can read, so they are in
// the repository. The APNs key, its id, the team id and the Firebase service
// account are secrets named after the app's id in upper case, and are read
// here per request and never written anywhere:
//
//   <APP>_APNS_KEY               the .p8 text
//   <APP>_APNS_KEY_ID            that key's id
//   <APP>_APNS_TEAM_ID           the Apple team id
//   <APP>_FCM_SERVICE_ACCOUNT    the Firebase service-account JSON, or base64 of it
//
// An app with no APNs secrets refuses iOS items, and one with no FCM secret
// refuses Android items (relay.js), rather than accepting a call it cannot
// deliver and counting it as sent.

import registry from '../apps.json' with { type: 'json' };
import { parseServiceAccount } from './fcm.js';
import { keyOf } from './signing.js';

/**
 * @typedef {object} App
 * @property {string} id
 * @property {{ bundle: string, apnsEnvironment: 'production'|'development' }|null} ios
 * @property {{ package: string }|null} android
 * @property {'open'|'invite'|'invite+domain'} senders  who may register an HTTPS sender.
 *   `open`: anybody, through v1 only (capped), and nobody through v2.
 *   `invite`: through v2 only, with an owner's invite for the sender's key.
 *   `invite+domain`: the same, and the invite names a host that must show the
 *   key (domain.js). Either way every v2 request is signed. No app keeps
 *   `open`: it is here for the v1 code that still reads it.
 * @property {string|null} v1Until  a UTC day, `YYYY-MM-DD`. From the start of
 *   that day this app's v1 senders are answered `410 version_retired`, and the
 *   next sweep deletes them (state.js). null: no date set.
 * @property {readonly string[]} revokedKeys  v2 sender keys, 87 characters each,
 *   that the relay refuses from the deploy that lists them: how the owner
 *   revokes a sender without any admin route
 * @property {Record<string, { push: number, activity: number }>} bindingSenders
 *   senders that call through a service binding, by the name the caller's
 *   `[services.props]` gives, with their hourly caps
 */

const ID_RE = /^[a-z][a-z0-9-]{1,30}$/;
/** Reverse-DNS, as Apple and Google both require of a bundle id or package. */
const REVERSE_DNS_RE = /^[A-Za-z][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)+$/;
const BINDING_SENDER_RE = /^[a-z][a-z0-9-]{1,62}$/;
const DAY_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

/**
 * apps.json, checked. A malformed entry stops the Worker loading rather than
 * leaving one app half-registered: an app whose topic is wrong is an app
 * whose notifications Apple refuses one at a time, with nothing saying why.
 *
 * @param {any} raw @returns {Map<string, App>}
 */
export function loadApps(raw) {
  /** @type {Map<string, App>} */
  const apps = new Map();
  /** @type {Map<string, string>} which app each binding sender belongs to */
  const bound = new Map();
  if (!raw || !Array.isArray(raw.apps)) throw new Error('apps.json: `apps` is a list');
  for (const a of raw.apps) {
    const where = `apps.json: ${typeof a?.id === 'string' ? a.id : 'an app'}`;
    if (typeof a?.id !== 'string' || !ID_RE.test(a.id)) throw new Error(`${where}: id is lower case, 2 to 31 characters`);
    if (apps.has(a.id)) throw new Error(`${where}: listed twice`);
    if (a.ios != null && (!REVERSE_DNS_RE.test(a.ios.bundle ?? '') || !['production', 'development'].includes(a.ios.apnsEnvironment))) {
      throw new Error(`${where}: ios is { bundle, apnsEnvironment: production|development }`);
    }
    if (a.android != null && !REVERSE_DNS_RE.test(a.android.package ?? '')) throw new Error(`${where}: android is { package }`);
    if (a.ios == null && a.android == null) throw new Error(`${where}: an app is on iOS, Android or both`);
    if (!['open', 'invite', 'invite+domain'].includes(a.senders)) throw new Error(`${where}: senders is open, invite or invite+domain`);
    // A DAY THAT IS A DAY: 2027-02-30 would parse as 2 March and close v1
    // two days later than the commit said.
    const day = typeof a.v1Until === 'string' && DAY_RE.test(a.v1Until) ? Date.parse(`${a.v1Until}T00:00:00Z`) : NaN;
    if (a.v1Until != null && (Number.isNaN(day) || new Date(day).toISOString().slice(0, 10) !== a.v1Until)) {
      throw new Error(`${where}: v1Until is a day, YYYY-MM-DD`);
    }
    const revokedKeys = a.revokedKeys ?? [];
    if (!Array.isArray(revokedKeys) || !revokedKeys.every((k) => keyOf(k))) throw new Error(`${where}: revokedKeys is a list of 87-character public keys`);
    const bindingSenders = a.bindingSenders ?? {};
    for (const [name, caps] of Object.entries(bindingSenders)) {
      if (!BINDING_SENDER_RE.test(name)) throw new Error(`${where}: binding sender ${name} is not a plain name`);
      // ONE APP PER SENDER, binding senders included: the relay refuses a
      // call that names another app, and a name in two apps would be a
      // sender that is bound to neither.
      if (bound.has(name)) throw new Error(`${where}: binding sender ${name} is already ${bound.get(name)}'s`);
      bound.set(name, a.id);
      for (const kind of ['push', 'activity']) {
        if (!Number.isSafeInteger(caps?.[kind]) || caps[kind] < 1) throw new Error(`${where}: binding sender ${name} needs a ${kind} cap`);
      }
    }
    apps.set(a.id, Object.freeze({
      id: a.id,
      ios: a.ios == null ? null : Object.freeze({ bundle: a.ios.bundle, apnsEnvironment: a.ios.apnsEnvironment }),
      android: a.android == null ? null : Object.freeze({ package: a.android.package }),
      senders: a.senders,
      v1Until: a.v1Until ?? null,
      revokedKeys: Object.freeze([...revokedKeys]),
      bindingSenders: Object.freeze({ ...bindingSenders }),
    }));
  }
  return apps;
}

/** The registered apps, from the committed apps.json. */
export const APPS = loadApps(registry);

/**
 * Whether this app's v1 senders are retired at `now`: from the start, in UTC,
 * of its `v1Until` day.
 *
 * @param {App} app @param {number} now
 */
export function v1Retired(app, now) {
  return app.v1Until !== null && now >= Date.parse(`${app.v1Until}T00:00:00Z`);
}

/** The prefix of an app's secret names: `fleetwright` → `FLEETWRIGHT`. @param {string} id */
export function secretPrefix(id) {
  return id.toUpperCase().replace(/-/g, '_');
}

/**
 * @typedef {{ keyId: string, teamId: string, key: string, topic: string, production: boolean }} ApnsCredentials
 * @typedef {{ client_email: string, private_key: string, project_id: string }} FcmCredentials
 */

/**
 * An app's credentials from the Worker's secrets, each null when it is not
 * all there. Read per request: a Worker isolate is not promised to outlive
 * one, and a secret put by the next deploy is read by the next request.
 *
 * @param {App} app @param {Record<string, unknown>} env
 * @returns {{ apns: ApnsCredentials|null, fcm: FcmCredentials|null }}
 */
export function credentialsFor(app, env) {
  const p = secretPrefix(app.id);
  const keyId = text(env[`${p}_APNS_KEY_ID`]);
  const teamId = text(env[`${p}_APNS_TEAM_ID`]);
  const key = text(env[`${p}_APNS_KEY`]);
  const apns = app.ios && keyId && teamId && key
    ? { keyId, teamId, key, topic: app.ios.bundle, production: app.ios.apnsEnvironment === 'production' }
    : null;
  const raw = text(env[`${p}_FCM_SERVICE_ACCOUNT`]);
  const account = app.android && raw ? parseServiceAccount(raw) : null;
  const fcm = account && typeof account.client_email === 'string' && typeof account.private_key === 'string' && typeof account.project_id === 'string'
    ? { client_email: account.client_email, private_key: account.private_key, project_id: account.project_id }
    : null;
  return { apns, fcm };
}

/** @param {unknown} v */
function text(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : '';
}
