// SIGN IN WITH APPLE'S ONE NOTIFICATION ADDRESS, for every fleet at once.
//
// Apple takes ONE server-to-server notification endpoint per App ID, and a
// coordinator that holds several fleets has one App ID for all of them. A
// person who withdraws consent at Apple, or deletes their Apple account, is
// told about once, to that one address, and has to be signed out of every
// fleet they are in, not only the one whose address was registered.
//
// So in tenant mode the address is the auth host's,
// `https://auth.<domain>/apple/notifications` (worker/src/apple.js): the
// front door checks Apple's signature there once, with the same audiences
// and the same `isWithdrawal` rule a fleet uses, and then tells each fleet
// in the directory that is not deleted to revoke that address. What it tells
// a fleet is the VERIFIED RESULT, in a header the front door deletes from
// every request that arrives from outside (worker.js toObject), never the
// notification's body: no request from outside can tell a fleet to revoke
// anybody, only one the front door made after Apple's signature held.
//
// Each fleet's own `/apple/notifications` keeps answering as it always did,
// on its own address and on the legacy one, so nothing breaks while Apple's
// setting is moved. Single mode is unchanged.

import { hostname } from './auth-host.js';

/** The verified withdrawal, `{ email, type }`, as the front door tells a fleet. */
export const APPLE_WITHDRAWAL_HEADER = 'x-fleetwright-apple-withdrawal';

/** The path Apple posts to, on a fleet's address and on the auth host alike. */
export const APPLE_NOTIFICATIONS_PATH = '/apple/notifications';

/** The internal path a fleet is told a withdrawal on. Never routed from outside. */
export const APPLE_WITHDRAWAL_PATH = '/internal/apple-withdrawal';

/**
 * Is this request the auth host's Apple notification? In tenant mode, on
 * `auth.<domain>` whether or not FLEETWRIGHT_AUTH_HOST is set yet, or on
 * FLEETWRIGHT_AUTH_HOST when it names another name.
 *
 * @param {Request} request @param {Record<string, unknown>} env @param {{ domain: string }} mode
 */
export function isAppleAuthHost(request, env, mode) {
  const url = new URL(request.url);
  if (url.pathname !== APPLE_NOTIFICATIONS_PATH) return false;
  let host = url.hostname.toLowerCase();
  if (host.endsWith('.')) host = host.slice(0, -1);
  return host === `auth.${mode.domain}` || host === hostname(env.FLEETWRIGHT_AUTH_HOST);
}

/**
 * The verified withdrawal a header carries, or null for one in no shape the
 * front door writes.
 *
 * @param {string|null} raw @returns {{ email: string, type: string }|null}
 */
export function readWithdrawal(raw) {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw);
    const email = typeof o?.email === 'string' ? o.email.trim().toLowerCase() : '';
    const type = typeof o?.type === 'string' ? o.type : '';
    return email.includes('@') && type ? { email, type } : null;
  } catch {
    return null;
  }
}
