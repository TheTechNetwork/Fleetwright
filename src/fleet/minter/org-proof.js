// HOW AN ADMIN PROVES A GITHUB ORGANIZATION IS THEIRS TO ADD to a fleet of
// its own (Eli's decision 4; docs/tenancy.md "GitHub organizations"), here in
// the minter and not in the coordinator.
//
// WHY THE MINTER. On a coordinator we host, the operator runs the
// coordinator. A proof the coordinator made would put the admin's GitHub code
// and verifier in its hands, and the admin's user-to-server token, which
// carries the App's write permissions on every repository the person can
// reach, for eight hours; and the minter would add whatever organization the
// coordinator said was proven. So the phone seals the proof to the minter's
// key (ORG_PROOF_AAD), naming the fleet inside the seal as every vault
// request does, and the coordinator relays a blob it cannot open. The minter
// exchanges the code with the App's client secret, which it already holds
// for phones' sign-ins (minter/github.js), asks GitHub with that token:
//
//   - who is this (GET /user);
//   - are they an owner of the organization: GET /user/memberships/orgs/<org>,
//     `role: admin` and `state: active`, read now, not remembered;
//   - is the shared GitHub App installed on it: the App's installations this
//     person can see (GET /user/installations), one of which is the
//     organization's;
//
// revokes the token, writes the organization to the fleet's list itself, and
// answers only that it did and as whom. A code is good once and for ten
// minutes, so a sign-in made earlier, or by somebody else, proves nothing.
//
// AN ORGANIZATION MAY BELONG TO SEVERAL FLEETS, each proven by its own admin.
// Removing one takes away, so it needs no proof (worker/src/minter.js
// `/owners/remove`). The legacy fleet's list is FLEETWRIGHT_GITHUB_MINT_OWNERS.

import { OWNER_RE, changeOwners, fleetStanding, mismatchText } from './answer.js';
import { open, ORG_PROOF_AAD } from '../seal.js';

/** How old a sealed proof may be: a code GitHub hands back lives ten minutes. */
export const ORG_PROOF_MAX_AGE_MS = 10 * 60_000;

/** A code from GitHub's page, and a PKCE verifier, as the minter takes them (minter/github.js). */
const CODE_RE = /^[A-Za-z0-9_-]{8,128}$/;
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
/** Where GitHub sent the code back to: this fleet's callback, or the auth host's. */
const REDIRECT_RE = /^https:\/\/[^\s/]+\/oauth\/github\/callback$/;

/** @param {string} code @param {string} text @param {number} status */
const refuse = (code, text, status) => ({ ok: /** @type {const} */ (false), status, error: { code }, text });

/**
 * An organization's name as it is kept: lower case, GitHub's shape. Null for
 * anything else.
 *
 * @param {unknown} org
 */
export function orgName(org) {
  return typeof org === 'string' && OWNER_RE.test(org) ? org.toLowerCase() : null;
}

/** The sentences each refusal is said in, so the phones and this say the same. */
export const ORG_TEXT = Object.freeze({
  /** @param {string} org */
  notOwner: (org) => `Your GitHub account is not an owner of ${org}, so this fleet cannot mint for it.`,
  /** @param {string} org */
  appNotInstalled: (org) => `Fleetwright's GitHub App is not installed on ${org}.`,
  /** @param {string} org */
  noMembersPermission: (org) => `GitHub would not say whether you are an owner of ${org}. Fleetwright's GitHub App may not have the Members permission there yet: an owner of ${org} accepts it on GitHub, under the organization's installed apps.`,
  staleSignin: 'Sign in with GitHub again to add an organization.',
  unreachable: 'GitHub did not answer, so nothing was added. Try again.',
  legacy: 'This fleet’s organizations are FLEETWRIGHT_GITHUB_MINT_OWNERS, set where the coordinator is deployed, and a deploy is what changes them.',
  notAdmin: 'The organizations this fleet mints into are for its admins to change.',
  badOrg: 'That is not a GitHub organization’s name: letters, digits and single hyphens, at most 39.',
});

/** The most pages of a person's App installations read, a hundred each, before an organization is said not to have the App. */
export const INSTALLATION_PAGES = 10;

/**
 * Prove that the admin who just signed in to GitHub owns `org`, and that the
 * App is installed there.
 *
 * @param {{
 *   org: unknown, code: unknown, verifier: unknown, redirectUri: unknown,
 *   clientId: string|null|undefined, clientSecret: string|null|undefined,
 *   fetchImpl?: typeof fetch,
 * }} o
 * @returns {Promise<{ ok: true, org: string, login: string } | { ok: false, status: number, error: { code: string }, text: string }>}
 */
export async function proveOrgOwner({ org, code, verifier, redirectUri, clientId, clientSecret, fetchImpl = (...a) => fetch(...a) }) {
  const name = orgName(org);
  if (!name) return refuse('bad_org', ORG_TEXT.badOrg, 400);
  if (!clientId || !clientSecret) {
    return refuse('not_configured', 'This minter has no GitHub App configured, so it cannot check who owns an organization.', 503);
  }
  if (typeof code !== 'string' || !CODE_RE.test(code) || typeof verifier !== 'string' || !VERIFIER_RE.test(verifier)
    || typeof redirectUri !== 'string' || !REDIRECT_RE.test(redirectUri)) {
    return refuse('stale_signin', ORG_TEXT.staleSignin, 400);
  }
  /** @type {string} */
  let token;
  try {
    const res = await fetchImpl('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'fleetwright' },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code, code_verifier: verifier, redirect_uri: redirectUri }).toString(),
    });
    const got = /** @type {any} */ (await res.json().catch(() => null));
    // A code that was used, ran out, or was made for another verifier: the
    // person signs in again, which is what this whole route asks of them.
    if (!res.ok || typeof got?.access_token !== 'string' || !got.access_token) return refuse('stale_signin', ORG_TEXT.staleSignin, 400);
    token = got.access_token;
  } catch {
    return refuse('github_unreachable', ORG_TEXT.unreachable, 502);
  }
  /** @param {string} path */
  const ask = async (path) => {
    const res = await fetchImpl(`https://api.github.com${path}`, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'user-agent': 'fleetwright', 'x-github-api-version': '2022-11-28' },
    });
    return { status: res.status, body: /** @type {any} */ (await res.json().catch(() => null)) };
  };
  try {
    const me = await ask('/user');
    if (me.status !== 200 || typeof me.body?.login !== 'string') return refuse('stale_signin', ORG_TEXT.staleSignin, 400);
    // THE APP FIRST: on an organization without it, GitHub answers the
    // membership question 403, which would be said as a missing Members
    // permission and send the owner to the wrong fix (second server review,
    // item 5). Every page of the installations this person can see, a
    // hundred at a time, up to INSTALLATION_PAGES of them.
    let there = false;
    for (let page = 1; page <= INSTALLATION_PAGES && !there; page += 1) {
      const installs = await ask(`/user/installations?per_page=100&page=${page}`);
      // NOT ANSWERED IS NOT "NOT INSTALLED": a page GitHub did not give
      // (rate limited, down, a 5xx) says nothing about the App, and calling
      // it missing would send the owner to install what is already there.
      if (installs.status !== 200) return refuse('github_unreachable', ORG_TEXT.unreachable, 502);
      const list = Array.isArray(installs.body?.installations) ? installs.body.installations : [];
      there = list.some((/** @type {any} */ i) => String(i?.account?.login ?? '').toLowerCase() === name);
      if (list.length < 100) break;
    }
    if (!there) return refuse('app_not_installed', ORG_TEXT.appNotInstalled(name), 409);
    const membership = await ask(`/user/memberships/orgs/${encodeURIComponent(name)}`);
    // A 403 HERE, WITH THE APP INSTALLED, IS GITHUB NOT SAYING, which is what
    // it answers while the App has no Members permission on that
    // organization; calling a real owner not an owner then would send them
    // looking for the wrong fix.
    if (membership.status === 403) return refuse('members_permission', ORG_TEXT.noMembersPermission(name), 403);
    if (membership.status !== 200 || membership.body?.role !== 'admin' || membership.body?.state !== 'active') {
      return refuse('not_owner', ORG_TEXT.notOwner(name), 403);
    }
    return { ok: true, org: name, login: me.body.login };
  } catch {
    return refuse('github_unreachable', ORG_TEXT.unreachable, 502);
  } finally {
    // NOTHING OF IT KEPT, and nothing of it left live: the token was for this
    // one question, and revoking it ends it at GitHub at once. Best effort; a
    // token GitHub does not revoke runs out. A refresh token, where the App
    // issues expiring tokens, is never sent anywhere and is dropped here:
    // GitHub revokes one only with the person's whole authorization, which
    // would sign their phone out of GitHub too.
    try {
      await fetchImpl(`https://api.github.com/applications/${encodeURIComponent(clientId)}/token`, {
        method: 'DELETE',
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`,
          'content-type': 'application/json',
          'user-agent': 'fleetwright',
        },
        body: JSON.stringify({ access_token: token }),
      });
    } catch {
      // A revoke that did not reach GitHub leaves a token that expires.
    }
  }
}

/**
 * A sealed proof, opened, checked and acted on: the organization added to the
 * fleet the coordinator named, if the person who signed in to GitHub owns it
 * and the App is installed there.
 *
 * @param {unknown} ask  `{ sealed }`, as the coordinator relays it
 * @param {{
 *   depositKey: (() => Promise<{ privateKey: CryptoKey, publicKey: string }>)|null,
 *   clientId: string|null|undefined, clientSecret: string|null|undefined,
 *   store: any, fleet: { id: string, slug: string }, legacySlug: string|null,
 *   fetchImpl?: typeof fetch, now?: () => number,
 * }} config
 */
export async function answerOrgProof(ask, config) {
  const { now = () => Date.now() } = config;
  const sealed = /** @type {any} */ (ask)?.sealed;
  if (!sealed || typeof sealed !== 'object') return refuse('bad_params', 'That is not a sealed proof of an organization.', 400);
  if (!config.depositKey) return refuse('not_configured', 'This minter has no deposit key, so it cannot open a proof.', 503);
  // THE LEGACY FLEET'S LIST IS THE SETTING, and a name posing as it is
  // answered for neither: both before the code is spent.
  const standing = await fleetStanding(config.store, config.fleet, { legacySlug: config.legacySlug, now });
  if (standing.mismatch) return refuse('fleet_mismatch', mismatchText(config.fleet.slug), 409);
  if (standing.legacy) return refuse('legacy_fleet', ORG_TEXT.legacy, 409);
  /** @type {any} */
  let inside;
  try {
    const key = await config.depositKey();
    inside = await open({ privateKey: key.privateKey, publicKey: key.publicKey, aad: ORG_PROOF_AAD, sealed });
  } catch {
    return refuse('unsealed', 'That proof does not open with this minter’s key. It was sealed to a different key, or changed on the way.', 400);
  }
  if (inside?.v !== 1 || !Number.isFinite(Number(inside?.at))) return refuse('bad_params', 'That proof is not in the shape one takes.', 400);
  if (Math.abs(now() - Number(inside.at)) > ORG_PROOF_MAX_AGE_MS) return refuse('stale_signin', ORG_TEXT.staleSignin, 400);
  // MADE FOR THIS FLEET, said inside the seal, so a proof made in one fleet
  // cannot be relayed to add the organization to another.
  if (inside.fleet !== config.fleet.id) {
    return refuse('wrong_fleet', 'This proof was made for another fleet than the one it was sent to, so nothing was added.', 403);
  }
  const proof = await proveOrgOwner({ org: inside.org, code: inside.code, verifier: inside.verifier, redirectUri: inside.redirectUri, clientId: config.clientId, clientSecret: config.clientSecret, fetchImpl: config.fetchImpl });
  if (proof.ok === false) return proof;
  const done = await changeOwners(config.store, config.fleet, { op: 'add', ask: { org: proof.org } }, { legacySlug: config.legacySlug, now });
  if (!done.ok) return { ...done, status: done.error.code === 'too_many' ? 409 : 400 };
  return { ok: true, org: proof.org, login: proof.login, owner: true, installed: true, changed: /** @type {any} */ (done).changed === true };
}
