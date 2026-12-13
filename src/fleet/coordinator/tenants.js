// Which fleet a request is for, worked out from the address it was sent to.
//
// A COORDINATOR THAT HOLDS MORE THAN ONE FLEET (CONTRACT-T §3) tells them
// apart by the Host: `yumi.fltwrt.com` is Yumi's fleet, `bbb.fltwrt.com` is
// Eli's, and the address Eli's phones and boxes already know,
// `fleet.thetech.network`, is Eli's too until it retires. Each fleet is its
// own Durable Object; this file decides which, and nothing here touches one.
// Pure on purpose, so the whole table can be tested without a runtime.
//
// SINGLE MODE IS EVERY DEPLOYMENT THAT DOES NOT SAY OTHERWISE. With
// FLEETWRIGHT_TENANT_DOMAIN unset, tenantMode() answers null and the Worker
// does exactly what it did before this file existed: one object, no
// directory, no fleet header. That is every fork, and production until the
// deploy that sets the domain (Round B's B5).
//
// AN ADDRESS THAT NAMES NO FLEET IS NOT FOUND, whatever the reason: a
// reserved label, a malformed one, a valid one nobody has, a second label, a
// port, a host under another domain. One answer for all of them, so the
// answer says nothing about which fleets exist.

/** The header the Worker puts on every request it hands a fleet's object, and deletes from every request that arrives. */
export const FLEET_HEADER = 'x-fleetwright-fleet';

/** The shortest and longest a fleet's name in its address may be (decided 2026-12-10). */
export const SLUG_MIN = 3;
export const SLUG_MAX = 30;

/**
 * Labels no fleet may have: every one is, or may become, a host of the
 * deployment's own (`auth`, `sign`, `ops`, `demo`), or would read as one to a
 * person (`admin`, `support`). CONTRACT-T §3.1, the whole list.
 */
export const RESERVED = new Set([
  'www', 'auth', 'sign', 'demo', 'docs', 'api', 'admin', 'ops', 'operator', 'push',
  'relay', 'mail', 'invites', 'status', 'apt', 'install', 'help', 'support', 'static', 'assets',
  'cdn', 'mcp', 'app', 'apps', 'minter', 'fleet', 'root', 'test', 'staging', 'dev', 'eu', 'us',
]);

/**
 * Lower-case letters, digits and single hyphens, starting with a letter and
 * ending with a letter or digit. No `--` anywhere, which also refuses every
 * `xn--` punycode label: a name that renders as somebody else's in a browser
 * bar is the one kind of lookalike this can refuse outright.
 */
const SLUG = /^[a-z](?:[a-z0-9]|-(?!-))*[a-z0-9]$/;

/** A fleet's id: twenty characters of [a-z0-9], made once and never the slug. */
const FLEET_ID = /^[a-z0-9]{20}$/;

/**
 * Why `slug` cannot name a fleet, or null when it can.
 *
 * @param {unknown} slug
 * @returns {string|null}
 */
export function slugRefusal(slug) {
  if (typeof slug !== 'string') return 'A fleet needs a name.';
  if (slug.length < SLUG_MIN || slug.length > SLUG_MAX) return `A fleet's name is ${SLUG_MIN} to ${SLUG_MAX} characters.`;
  if (!SLUG.test(slug)) {
    return 'A fleet’s name is lower-case letters, digits and single hyphens, starting with a letter and not ending with a hyphen.';
  }
  if (RESERVED.has(slug)) return `"${slug}" is kept for the deployment itself.`;
  return null;
}

/** @param {unknown} id */
export function isFleetId(id) {
  return typeof id === 'string' && FLEET_ID.test(id);
}

/**
 * A new fleet id. Random, so renaming a fleet later never moves its data:
 * the object is named after this, not after the slug.
 */
export function newFleetId() {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  // 252 is the largest multiple of 36 under 256: a byte at or above it is
  // drawn again, so no character is likelier than another.
  let id = '';
  while (id.length < 20) {
    for (const b of crypto.getRandomValues(new Uint8Array(32))) {
      if (b < 252 && id.length < 20) id += alphabet[b % 36];
    }
  }
  return id;
}

/** @param {unknown} v */
const clean = (v) => String(v ?? '').trim().toLowerCase();

/**
 * @typedef {{ host: string, slug: string, object: string }} Legacy
 * @typedef {{ domain: string, legacy: Legacy|null, refusal: string|null, authHost: string|null, authRefusal: string|null }} TenantMode
 *   `authHost`: `auth.<domain>` when FLEETWRIGHT_AUTH_HOST names it, the one
 *   name the coordinator answers as the auth host; null otherwise.
 *   `authRefusal`: why a FLEETWRIGHT_AUTH_HOST that names anything else is
 *   not used, in words for the log; null when it is unset or right.
 */

/**
 * Whether this deployment holds more than one fleet, and how.
 *
 * The legacy host is all three settings or none: a host with no fleet to
 * serve, or a fleet with no host, is a deployment that would answer its own
 * people with a 404, so half a setting is refused out loud instead.
 *
 * @param {Record<string, unknown>} env
 * @returns {TenantMode|null} null in single mode
 */
export function tenantMode(env) {
  const domain = clean(env.FLEETWRIGHT_TENANT_DOMAIN).replace(/^\.+|\.+$/g, '');
  if (!domain) return null;
  const auth = authHostOf(env, domain);
  const host = clean(env.FLEETWRIGHT_LEGACY_HOST).replace(/\.+$/, '');
  const slug = clean(env.FLEETWRIGHT_LEGACY_TENANT);
  const object = String(env.FLEETWRIGHT_LEGACY_OBJECT ?? '').trim();
  const given = [host, slug, object].filter(Boolean).length;
  if (given === 0) return { domain, legacy: null, refusal: null, ...auth };
  if (given < 3) {
    return {
      domain,
      legacy: null,
      refusal: 'FLEETWRIGHT_LEGACY_HOST, FLEETWRIGHT_LEGACY_TENANT and FLEETWRIGHT_LEGACY_OBJECT are set together or not at all.',
      ...auth,
    };
  }
  const why = slugRefusal(slug);
  if (why) return { domain, legacy: null, refusal: `FLEETWRIGHT_LEGACY_TENANT cannot name a fleet: ${why}`, ...auth };
  return { domain, legacy: { host, slug, object }, refusal: null, ...auth };
}

/**
 * THE AUTH HOST IS `auth.<domain>` OR NOTHING. The coordinator answers that
 * one name as the auth host (worker/src/auth-host.js) and the deploy routes
 * that one name (worker/deploy-hosts.sh), so a setting naming any other
 * would send every fleet's sign-ins to an address nothing answers. It is
 * refused rather than followed: every fleet signs in at its own address, as
 * with it unset, and the reason is there to be logged (fleet-do.js).
 *
 * @param {Record<string, unknown>} env @param {string} domain
 * @returns {{ authHost: string|null, authRefusal: string|null }}
 */
function authHostOf(env, domain) {
  const given = clean(env.FLEETWRIGHT_AUTH_HOST).replace(/^https:\/\//, '').replace(/\.+$/, '');
  if (!given) return { authHost: null, authRefusal: null };
  if (given === `auth.${domain}`) return { authHost: given, authRefusal: null };
  return {
    authHost: null,
    authRefusal: `FLEETWRIGHT_AUTH_HOST is ${given}, but the only auth host this coordinator answers is auth.${domain}, so it is not used and every fleet signs in at its own address.`,
  };
}

/**
 * The fleet an address names: its slug, and whether it arrived by the legacy
 * host. Null for anything else.
 *
 * Lower-cased and a trailing dot trimmed, because both are the same name to
 * DNS. A port is not: production answers on 443, which a URL never spells, so
 * a port is somebody's experiment and gets the same 404 as a stranger.
 *
 * @param {string} host the request URL's host, port included when there is one
 * @param {TenantMode} mode
 * @returns {{ slug: string, legacy: boolean }|null}
 */
export function fleetAt(host, mode) {
  let name = String(host || '').toLowerCase();
  if (name.endsWith('.')) name = name.slice(0, -1);
  if (mode.legacy && name === mode.legacy.host) return { slug: mode.legacy.slug, legacy: true };
  const suffix = `.${mode.domain}`;
  if (!name.endsWith(suffix)) return null;
  const label = name.slice(0, -suffix.length);
  // One label, so `a.b.fltwrt.com` is nobody: Universal SSL covers one level
  // and the routes are written for one (CONTRACT-T §2.1).
  if (label.includes('.') || slugRefusal(label)) return null;
  return { slug: label, legacy: false };
}

/**
 * @typedef {{
 *   slug: string,
 *   id: string,
 *   doName: string,
 *   status: 'active'|'suspended'|'deleted',
 *   createdAt: number,
 *   canonicalOrigin: string,
 *   legacyHosts: string[],
 *   firstAdmin?: string,
 * }} TenantRow
 */

/**
 * What the Worker tells a fleet's object about itself.
 *
 * `firstAdmin` rides along only for a fleet made with one named (a new
 * tenant's): the object reads it once, the first time it hears from the
 * Worker, and it is how the person the operator named becomes admin there and
 * nobody else does. The legacy fleet has none, and keeps reading
 * FLEETWRIGHT_FIRST_ADMIN as it always did.
 *
 * @param {TenantRow} row
 */
export function fleetHeader(row) {
  return JSON.stringify({
    id: row.id,
    slug: row.slug,
    origin: row.canonicalOrigin,
    ...(row.firstAdmin ? { firstAdmin: row.firstAdmin } : {}),
  });
}

/**
 * The header back, or null when it is not one the Worker could have written.
 *
 * @param {string|null} value
 * @returns {{ id: string, slug: string, origin: string, firstAdmin?: string }|null}
 */
export function readFleetHeader(value) {
  if (typeof value !== 'string') return null;
  /** @type {any} */
  let told;
  try {
    told = JSON.parse(value);
  } catch {
    return null;
  }
  if (!told || !isFleetId(told.id) || typeof told.slug !== 'string' || slugRefusal(told.slug)) return null;
  if (typeof told.origin !== 'string' || !/^https?:\/\/[a-z0-9.:-]+$/.test(told.origin)) return null;
  if (told.firstAdmin !== undefined && (typeof told.firstAdmin !== 'string' || !told.firstAdmin.includes('@'))) return null;
  return {
    id: told.id,
    slug: told.slug,
    origin: told.origin,
    ...(told.firstAdmin ? { firstAdmin: String(told.firstAdmin).toLowerCase() } : {}),
  };
}
