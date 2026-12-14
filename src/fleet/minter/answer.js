// What the minting Worker answers when the coordinator relays a runner's ask.
//
// THE MINTING WORKER EXISTS SO THAT NOTHING HAS TO BE A HOST TO MINT. It is a
// Worker of its own (worker/src/minter.js) holding the GitHub App's private key
// and nothing else: no public route, reached only by the coordinator through a
// service binding. The coordinator, which this project treats as compromised,
// never holds the key — it hands this Worker a request and relays what comes
// back, which is sealed to a key only the asking runner has.
//
// So this file trusts the coordinator for as little that decides a mint as it
// can. Everything below but one is checked against GitHub:
//
//  1. the runner's job token, verified against GitHub's own keys, with an
//     audience that binds exactly this repository to exactly this sealing key
//     (src/fleet/seal.js) — so a coordinator that swaps either is refused;
//  2. the job is one of the four runner workflows, started by a dispatch, in
//     the starter's own repository or one owned by an account in (3) — the
//     job's code receives the token, and it chose the repository and the key;
//  3. the repository's account is one this Worker may mint into FOR THE
//     RUNNER'S FLEET, from its own rows. The legacy fleet's is the setting,
//     written by a deploy. Any other fleet's is written by the coordinator
//     (changeOwners), which first checks with GitHub, on a sign-in the admin
//     made just then, that the admin owns the organization: that list is the
//     coordinator's word, and (1), (2) and (4) are what bound a mint
//     whatever it says;
//  4. GitHub says the account that started the job can read the repository,
//     and write if it can push (mintForActor in src/core/repo-tokens.js).
//
// What the coordinator adds is only the relay. A compromised one can refuse,
// drop or delay a mint; it cannot obtain a token it can read, or one for a
// repository or a key the runner did not ask for.
//
// ONE MINTER, SEVERAL FLEETS (CONTRACT-T §3.5). A coordinator that holds more
// than one fleet shares this Worker and the App key behind it, so (3) is a
// list per fleet: rows `owners:<fleet id>`, kept in this Worker's own object
// (fleetOwners, below). The coordinator names its fleet over the service
// binding, and for a mint that is only a guess to be checked: a runner at
// protocol 27 binds its fleet's id into its job token's audience
// (seal.js, bindingFor), so a coordinator that names another fleet, to have
// that fleet's list read for this runner, names a binding GitHub did not sign
// and gets `bad_job`. A runner older than 27 binds no fleet, and is minted for
// only in the legacy fleet, the one these runners were all started in, with
// that fleet's list: in any other fleet it is refused, because nothing it
// carries says which fleet it is.
//
// NEVER THROWS. Every refusal is a code and a sentence, relayed to the runner
// and the coordinator's record.

import { REPO_RE, JWT_RE } from '../protocol/intents.js';
import { decodeJwt } from 'jose';
import { SEAL_KEY_RE, bindingFor, seal } from '../seal.js';
import { verifyRunnerJob } from '../coordinator/oidc.js';
import { runnerJobProblem, runnerJobRepoProblem, ownerAllowed, mintForActor } from '../../core/repo-tokens.js';

/**
 * @typedef {object} MinterConfig
 * @property {(() => Promise<import('../../core/repo-tokens.js').AppKey>)|null} appKey
 *   the App's private key, imported once; null when this Worker holds none
 * @property {string} clientId  the App's client id, the JWT's issuer
 * @property {string[]} owners  accounts whose repositories may be minted into
 *   for the fleet the coordinator named (fleetOwners), or for the legacy fleet
 *   when it named none
 * @property {{ id: string, legacy: boolean }|null} [fleet]  the fleet the
 *   coordinator named, and whether it is the legacy fleet; null when it named
 *   none, which is a coordinator holding one fleet
 * @property {typeof globalThis.fetch} [fetchImpl]
 */

/**
 * @param {unknown} ask  what the coordinator relayed: `{ repo, job, key }`
 * @param {MinterConfig} config
 * @returns {Promise<Record<string, unknown>>}
 */
export async function answerMintRequest(ask, { appKey, clientId, owners, fleet = null, fetchImpl = (...a) => fetch(...a) }) {
  const a = /** @type {any} */ (ask) || {};
  const repo = String(a.repo || '');
  const job = String(a.job || '');
  const key = String(a.key || '');
  /** @param {string} code @param {string} text */
  const refuse = (code, text) => ({ ok: false, error: { code }, text });

  if (!REPO_RE.test(repo) || !JWT_RE.test(job) || job.length > 8192 || !SEAL_KEY_RE.test(key)) {
    return refuse('bad_params', 'That request for a repository token is not in the shape one takes.');
  }
  // NOT CONFIGURED IS ITS OWN ANSWER, as data, so the coordinator can fall back
  // to a permanent box that holds the key instead. Empty owners is "nobody":
  // the App is installable by any account, so a minter that has not been told
  // whose repositories it serves must not guess.
  const notAMinter = () => ({
    ...refuse(
      'not_a_minter',
      'The minting Worker holds no GitHub App key, or has not been told its client id or whose repositories it mints into.',
    ),
    needsMinter: true,
  });
  if (!appKey || !clientId) return notAMinter();

  // WHICH AUDIENCE THE JOB MAY HAVE: the named fleet's binding, and the
  // binding with no fleet only where a runner older than 27 may be minted
  // for, which is the legacy fleet, or a coordinator that names none. Asked
  // before whether this fleet has a list, because a runner bound to no fleet
  // outside the legacy one is refused whatever the list.
  const unbound = await bindingFor({ repo, key });
  const audiences = fleet ? [await bindingFor({ fleet: fleet.id, repo, key })] : [];
  if (!fleet || fleet.legacy) audiences.push(unbound);
  // Read unverified only to choose which of those to verify against, so the
  // refusal names what is wrong. Nothing is granted on it: the one chosen is
  // then checked against GitHub's signature like any other.
  const said = audienceOf(job);
  let audience = audiences.find((a) => said.includes(a));
  if (!audience && said.includes(unbound)) {
    return refuse(
      'bad_job',
      'This runner’s job token is bound to no fleet, as a runner older than protocol 27 binds it, and only a runner of the legacy fleet is minted for that way. Update the runner, and it binds its own fleet.',
    );
  }
  audience ??= audiences[0];
  if (!owners.length) return notAMinter();

  let claims;
  try {
    claims = await verifyRunnerJob(job, { audience });
  } catch (e) {
    return refuse('bad_job', `The runner’s job token did not verify: ${/** @type {Error} */ (e).message}.`);
  }
  const notRunner = runnerJobProblem(claims);
  if (notRunner) return refuse('not_a_runner', notRunner);
  if (!ownerAllowed(repo, owners)) {
    return refuse(
      'owner_not_allowed',
      `This fleet mints repository tokens only for ${owners.join(', ')}, and ${repo.split('/')[0]} is not one of them. ` +
        'The GitHub App is installable by anyone, so which accounts it mints into is decided by the minter.',
    );
  }
  if (!claims.actor || !claims.actorId) return refuse('not_the_asker', 'The job token does not say which GitHub account started the runner.');
  // WHICH REPOSITORY THE JOB RAN IN, as the Claude hand-out asks. The checks
  // above bind the repository and the key to this job, and this job's code
  // picked both; without this, a runner workflow in a stranger's repository
  // that the person dispatched would be minted their push on a fleet one.
  const elsewhere = runnerJobRepoProblem(claims, owners, 'a repository token');
  if (elsewhere) return refuse('repo_not_allowed', elsewhere);

  let appKeyValue;
  try {
    appKeyValue = await appKey();
  } catch (e) {
    return refuse('mint_failed', `The GitHub App key does not load: ${/** @type {Error} */ (e).message}.`);
  }
  const minted = await mintForActor({ repo, actor: claims.actor, actorId: claims.actorId, clientId, key: appKeyValue, fetchImpl });
  if (!minted.ok) return refuse(minted.code, minted.message);

  const sealed = await seal({
    to: key,
    aad: audience,
    payload: { token: minted.token, expiresAt: minted.expiresAt, repo: minted.repo, permissions: minted.permissions },
  });
  const perms = Object.entries(minted.permissions).map(([k, v]) => `${k}:${v}`).join(', ');
  return {
    ok: true,
    text: `A token for ${minted.repo} (${perms}), good for an hour, sealed to the runner that asked.`,
    sealed,
    repo: minted.repo,
    expiresAt: minted.expiresAt,
    permissions: minted.permissions,
  };
}

/**
 * The audience a job token says it has, unverified, or none.
 *
 * @param {string} job
 * @returns {string[]}
 */
export function audienceOf(job) {
  try {
    const aud = decodeJwt(job).aud;
    return Array.isArray(aud) ? aud.map(String) : typeof aud === 'string' ? [aud] : [];
  } catch {
    return [];
  }
}

/** Where a fleet's list is kept in this Worker's own object: `owners:<fleet id>`. */
export const OWNERS_PREFIX = 'owners:';

/**
 * Which fleet is the legacy one: `{ id, slug, at }`, written the first time
 * the coordinator names a fleet under the legacy slug, and never again.
 */
export const LEGACY_FLEET_ROW = 'legacy:fleet';

/**
 * WHOSE REPOSITORIES A FLEET'S RUNNERS MAY BE MINTED INTO, from this Worker's
 * own rows and never from the coordinator, which only says which fleet it is.
 *
 * THE LEGACY FLEET'S ROW IS THE SETTING. Before there were fleets there was
 * one list, FLEETWRIGHT_GITHUB_MINT_OWNERS, and it is still how that list is
 * changed: the legacy fleet's row is written from it whenever the two differ,
 * so a deploy with a new value is the change it always was, and the row is
 * where every other fleet's is. Which fleet that is, is decided once: the
 * first time the coordinator names a fleet under the legacy slug
 * (FLEETWRIGHT_LEGACY_TENANT, passed by the deploy from the coordinator's
 * config), its id is kept, so a coordinator naming another id under that slug
 * afterwards is naming some other fleet, which reads its own row.
 *
 * ANY OTHER FLEET reads `owners:<its id>`, and with no row it has nobody
 * (C-5: not "the legacy list"). That row is written by its own admins
 * (changeOwners, below), never by the operator, and until they name an
 * organization this Worker mints into none for it and the coordinator asks
 * one of that fleet's own boxes instead.
 *
 * @param {{ get: (k: string) => Promise<any>, put: (k: string, v: any) => Promise<void> }} store
 * @param {{ id: string, slug: string }} fleet  as the coordinator named it, checked for shape
 * @param {{ seed: string[], legacySlug: string|null, now?: () => number }} legacy
 *   the setting's list, and the legacy fleet's slug, or null where there is none
 * @returns {Promise<{ owners: string[], legacy: boolean }>}
 */
export async function fleetOwners(store, fleet, { seed, legacySlug, now = () => Date.now() }) {
  const legacy = await isLegacyFleet(store, fleet, { legacySlug, now });
  const key = OWNERS_PREFIX + fleet.id;
  const row = await store.get(key);
  if (legacy) {
    /** @type {string[]|null} */
    const kept = Array.isArray(row?.owners) ? row.owners : null;
    if (!kept || kept.length !== seed.length || kept.some((o, i) => o !== seed[i])) {
      await store.put(key, { owners: seed, from: 'FLEETWRIGHT_GITHUB_MINT_OWNERS', at: now() });
    }
    return { owners: seed, legacy: true };
  }
  const owners = Array.isArray(row?.owners) ? row.owners.filter((/** @type {unknown} */ o) => typeof o === 'string' && o) : [];
  return { owners, legacy: false };
}

/**
 * Whether the fleet the coordinator named is the legacy one: the id kept the
 * first time a fleet was named under the legacy slug, and kept from then on
 * (LEGACY_FLEET_ROW). Asked by whatever needs to know first, a mint or a
 * vault request, so whichever comes first pins it, and pins the same id.
 *
 * @param {{ get: (k: string) => Promise<any>, put: (k: string, v: any) => Promise<void> }} store
 * @param {{ id: string, slug: string }} fleet
 * @param {{ legacySlug: string|null, now?: () => number }} legacy
 */
export async function isLegacyFleet(store, fleet, { legacySlug, now = () => Date.now() }) {
  return (await fleetStanding(store, fleet, { legacySlug, now })).legacy;
}

/**
 * Whether the fleet the coordinator named is the legacy one, and whether it
 * cannot be told.
 *
 * `mismatch`: named under the legacy fleet's slug, with another id than the
 * one kept for it. A mint reads that id's own row and finds nobody, which is
 * safe. A vault request or a change to a list must be refused instead: served
 * as a fleet of its own, the legacy fleet's people would find an empty
 * organization and file a new one beside the one they had. The slug is the
 * setting's, or the one kept with the pin when the setting is gone.
 *
 * @param {{ get: (k: string) => Promise<any>, put: (k: string, v: any) => Promise<void> }} store
 * @param {{ id: string, slug: string }} fleet
 * @param {{ legacySlug: string|null, now?: () => number }} legacy
 * @returns {Promise<{ legacy: boolean, mismatch: boolean, pinned: string|null }>}
 */
export async function fleetStanding(store, fleet, { legacySlug, now = () => Date.now() }) {
  const row = await store.get(LEGACY_FLEET_ROW);
  let pinned = typeof row?.id === 'string' ? row.id : null;
  if (!pinned && legacySlug && fleet.slug === legacySlug) {
    pinned = fleet.id;
    await store.put(LEGACY_FLEET_ROW, { id: fleet.id, slug: fleet.slug, at: now() });
  }
  const slug = legacySlug ?? (typeof row?.slug === 'string' ? row.slug : null);
  return { legacy: pinned === fleet.id, mismatch: Boolean(pinned && pinned !== fleet.id && slug && fleet.slug === slug), pinned };
}

/**
 * A GitHub organization's or account's name, as GitHub allows one: letters,
 * digits and single hyphens, not at either end, at most 39.
 */
export const OWNER_RE = /^[A-Za-z0-9](?:-?[A-Za-z0-9]){0,38}$/;

/** How many organizations one fleet's runners may be minted into. */
export const MAX_FLEET_OWNERS = 32;

/**
 * WHOSE REPOSITORIES A FLEET OF ITS OWN MINTS INTO, changed: one organization
 * added (`add`) or taken off (`remove`), each idempotent, or the whole list
 * (`set`). Its own admins decide it (tenancy decision 4), and the coordinator
 * is what checks, before it asks here, that the admin asking is an owner of
 * the organization on GitHub, signed in just now, and that the App is
 * installed on it. This Worker keeps the answer, checks the names for shape,
 * and refuses the legacy fleet, whose list is FLEETWRIGHT_GITHUB_MINT_OWNERS
 * and is changed by a deploy (fleetOwners).
 *
 * TAKEN AT THE COORDINATOR'S WORD, as the fleet named on every call is: a
 * coordinator that lies can name any organization here. What it then gets is
 * what a mint was always bounded by beside this list: a runner's job token
 * GitHub signed, started by an account GitHub says can read the repository
 * (answerMintRequest, checks 2 and 4).
 *
 * @param {{ get: (k: string) => Promise<any>, put: (k: string, v: any) => Promise<void> }} store
 * @param {{ id: string, slug: string }} fleet
 * @param {{ op: 'add'|'remove'|'set', ask: unknown }} change  `ask` is `{ org }`, or `{ owners: [...] }` for `set`
 * @param {{ legacySlug: string|null, now?: () => number }} legacy
 * @returns {Promise<{ ok: true, owners: string[], changed: boolean, text: string } | { ok: false, error: { code: string }, text: string }>}
 */
export async function changeOwners(store, fleet, { op, ask }, { legacySlug, now = () => Date.now() }) {
  /** @param {string} code @param {string} text */
  const refuse = (code, text) => /** @type {const} */ ({ ok: false, error: { code }, text });
  const standing = await fleetStanding(store, fleet, { legacySlug, now });
  if (standing.mismatch) return refuse('fleet_mismatch', mismatchText(fleet.slug));
  if (standing.legacy) {
    return refuse('legacy_fleet', 'This fleet’s organizations are FLEETWRIGHT_GITHUB_MINT_OWNERS, set where the coordinator is deployed, and a deploy is what changes them.');
  }
  const a = /** @type {any} */ (ask) ?? {};
  const named = op === 'set' ? (Array.isArray(a.owners) ? a.owners : null) : [a.org];
  if (!named || named.some((/** @type {unknown} */ o) => typeof o !== 'string' || !OWNER_RE.test(o))) {
    return refuse('bad_org', op === 'set'
      ? 'The list is GitHub organizations’ names: letters, digits and single hyphens, at most 39 each.'
      : `${typeof a.org === 'string' && a.org ? `“${a.org.slice(0, 40)}”` : 'That'} is not a GitHub organization’s name: letters, digits and single hyphens, at most 39.`);
  }
  const key = OWNERS_PREFIX + fleet.id;
  const kept = await store.get(key);
  /** @type {string[]} */
  const before = Array.isArray(kept?.owners) ? kept.owners.filter((/** @type {unknown} */ o) => typeof o === 'string' && o) : [];
  const org = op === 'set' ? '' : String(named[0]).toLowerCase();
  /** @type {string[]} */
  const after = op === 'set'
    ? [...new Set(named.map((/** @type {string} */ o) => o.toLowerCase()))]
    : op === 'add'
      ? (before.includes(org) ? before : [...before, org])
      : before.filter((o) => o !== org);
  if (after.length > MAX_FLEET_OWNERS) return refuse('too_many', `A fleet mints into at most ${MAX_FLEET_OWNERS} organizations. Remove one first.`);
  const changed = after.length !== before.length || after.some((o, i) => o !== before[i]);
  // AND A FLEET'S FIRST LIST, even an empty one: the coordinator sets one
  // when the operator makes the fleet, so this minter knows it and asks
  // after its people's Claude sign-ins (worker/src/minter.js keepsFleet).
  if (changed || kept === undefined || kept === null) await store.put(key, { owners: after, at: now() });
  const text = op === 'set'
    ? (after.length ? `This fleet mints into ${after.join(', ')}.` : 'This fleet mints into no organization now.')
    : op === 'add'
      ? (changed ? `This fleet mints into ${org} now.` : `This fleet already mints into ${org}.`)
      : (changed ? `This fleet no longer mints into ${org}.` : `This fleet did not mint into ${org}.`);
  return { ok: true, owners: after, changed, text };
}

/**
 * Said when a fleet is named under the legacy fleet's slug with another id
 * (fleetStanding, `mismatch`).
 *
 * @param {string} slug
 */
export function mismatchText(slug) {
  return `The coordinator named ${slug} with another id than the one this minter keeps for that fleet, so neither is answered. Check FLEETWRIGHT_LEGACY_TENANT and the minter’s legacy:fleet row (scripts/minter-tenancy-check.mjs).`;
}
