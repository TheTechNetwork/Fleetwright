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

const DAY_MS = 24 * 60 * 60_000;
/** How long the legacy address goes on answering after the move, unless FLEETWRIGHT_LEGACY_RETIRES says (CONTRACT-T §5.3). */
export const LEGACY_WINDOW_MS = 90 * DAY_MS;
/** And the latest it may be told to: one extension of up to ninety days, for machines that cannot move by themselves. */
export const LEGACY_WINDOW_MAX_MS = 180 * DAY_MS;

/** What has been said about a moving date already, so a setting read on every request is complained about once. */
const said = new Set();
/** @param {string} line */
function sayOnce(line) {
  if (said.has(line)) return;
  said.add(line);
  console.warn(`tenants: ${line}`);
}

/**
 * The moment a moving date names, or null when it names none. THE ONE
 * READER, which worker/deploy-hosts.sh runs as well before a deploy, so the
 * deploy refuses exactly what the Worker would read as unset.
 *
 * A DAY THE CALENDAR HAS: Date.parse takes 2027-02-30 as 2 March and
 * 2027-01-04T24:00Z as the 5th, which nobody meant, so the day it lands on
 * must be the day written.
 *
 * @param {unknown} value
 * @returns {number|null}
 */
export function readSettingDate(value) {
  const text = String(value ?? '').trim();
  const at = /^\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z)?$/i.test(text) ? Date.parse(text.toUpperCase()) : NaN;
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === text.slice(0, 10) ? at : null;
}

/**
 * A date from a setting: `2027-01-04`, or an ISO time. Null for unset, and
 * for anything else, said once: a moving date that cannot be read moves
 * nothing, which is the state before it was set.
 *
 * @param {unknown} value @param {string} name
 */
function settingDate(value, name) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const at = readSettingDate(text);
  if (at !== null) return at;
  sayOnce(`${name} is ${JSON.stringify(text.slice(0, 40))}, which is not a date like 2027-01-04, so it is read as unset.`);
  return null;
}

/**
 * @typedef {{ host: string, slug: string, object: string, movedAt: number|null, retiresAt: number|null }} Legacy
 *   `movedAt`, T0: from then the legacy fleet's own address is its canonical
 *   one and the legacy host an alias for it; `retiresAt`, R: from then the
 *   legacy host answers 410 (CONTRACT-T §5, docs/tenancy.md "Moving to
 *   fltwrt.com"). Both null until FLEETWRIGHT_LEGACY_MOVED is set
 * @typedef {{ domain: string, legacy: Legacy|null, refusal: string|null, authHost: string|null, authRefusal: string|null }} TenantMode
 *   `authHost`: `auth.<domain>` when FLEETWRIGHT_AUTH_HOST names it, the one
 *   name the coordinator answers as the auth host; null otherwise.
 *   `authRefusal`: why a FLEETWRIGHT_AUTH_HOST that names anything else is
 *   not used, in words for the log; null when it is unset or right.
 */

/**
 * When the legacy fleet moved and when its old address retires, from
 * FLEETWRIGHT_LEGACY_MOVED and FLEETWRIGHT_LEGACY_RETIRES. Retirement is
 * ninety days after the move unless set, and never more than 180: a later
 * value is held to that, and said once.
 *
 * @param {Record<string, unknown>} env
 * @returns {{ movedAt: number|null, retiresAt: number|null }}
 */
function movingDates(env) {
  const movedAt = settingDate(env.FLEETWRIGHT_LEGACY_MOVED, 'FLEETWRIGHT_LEGACY_MOVED');
  if (movedAt === null) return { movedAt: null, retiresAt: null };
  let retiresAt = settingDate(env.FLEETWRIGHT_LEGACY_RETIRES, 'FLEETWRIGHT_LEGACY_RETIRES') ?? movedAt + LEGACY_WINDOW_MS;
  if (retiresAt <= movedAt) {
    sayOnce('FLEETWRIGHT_LEGACY_RETIRES is not after FLEETWRIGHT_LEGACY_MOVED, so the old address retires ninety days after the move.');
    retiresAt = movedAt + LEGACY_WINDOW_MS;
  }
  if (retiresAt > movedAt + LEGACY_WINDOW_MAX_MS) {
    sayOnce('FLEETWRIGHT_LEGACY_RETIRES is more than 180 days after FLEETWRIGHT_LEGACY_MOVED, so the old address retires 180 days after the move.');
    retiresAt = movedAt + LEGACY_WINDOW_MAX_MS;
  }
  return { movedAt, retiresAt };
}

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
  return { domain, legacy: { host, slug, object, ...movingDates(env) }, refusal: null, ...auth };
}

/**
 * The legacy fleet's move, once it has happened: where from and to, since
 * when, and when the old address stops answering. Null before T0, with no
 * legacy fleet, and in single mode.
 *
 * @param {TenantMode|null} mode @param {number} now
 * @returns {{ from: string, to: string, since: number, retiresAt: number }|null}
 */
export function legacyMove(mode, now) {
  const legacy = mode?.legacy;
  if (!legacy || legacy.movedAt === null || legacy.retiresAt === null || now < legacy.movedAt) return null;
  return { from: `https://${legacy.host}`, to: `https://${legacy.slug}.${mode.domain}`, since: legacy.movedAt, retiresAt: legacy.retiresAt };
}

/**
 * The address a fleet hands out (CONTRACT-T §5, gap 2): its directory row's,
 * except the legacy fleet's after the move, which is its own under the
 * domain. Computed from the setting and never written to the row, so
 * unsetting FLEETWRIGHT_LEGACY_MOVED and deploying puts it back.
 *
 * @param {TenantRow} row @param {TenantMode|null} mode @param {number} now
 */
export function canonicalOf(row, mode, now) {
  const move = legacyMove(mode, now);
  return move && row.slug === mode?.legacy?.slug ? move.to : row.canonicalOrigin;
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
 * `via: 'legacy'`, on a request that came by the legacy host after the move:
 * the object answers it as it does any other, and also writes down who still
 * uses that address and says the new one (fleet-do.js, moving.js). Never
 * before the move, so until then the header is what it always was.
 *
 * @param {TenantRow} row @param {'legacy'} [via]
 */
export function fleetHeader(row, via) {
  return JSON.stringify({
    id: row.id,
    slug: row.slug,
    origin: row.canonicalOrigin,
    ...(row.firstAdmin ? { firstAdmin: row.firstAdmin } : {}),
    ...(via ? { via } : {}),
  });
}

/**
 * The header back, or null when it is not one the Worker could have written.
 *
 * @param {string|null} value
 * @returns {{ id: string, slug: string, origin: string, firstAdmin?: string, via?: 'legacy' }|null}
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
  if (told.via !== undefined && told.via !== 'legacy') return null;
  return {
    id: told.id,
    slug: told.slug,
    origin: told.origin,
    ...(told.firstAdmin ? { firstAdmin: String(told.firstAdmin).toLowerCase() } : {}),
    ...(told.via ? { via: /** @type {'legacy'} */ ('legacy') } : {}),
  };
}
