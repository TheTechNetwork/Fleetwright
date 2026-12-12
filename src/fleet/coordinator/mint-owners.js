// Which GitHub organizations a fleet of its own mints runner tokens into, and
// how an admin proves one is theirs to add (Eli's decision 4, 12 December
// 2026; CONTRACT-T §3.5; docs/tenancy.md "GitHub organizations").
//
// THE FLEET'S OWN ADMINS SET IT, not the operator. The minter keeps the list
// (worker/src/minter.js `/owners/add`, `/owners/remove`); the coordinator is
// the one that checks, before it asks the minter to add an organization,
// that the admin asking owns it.
//
// A FRESH SIGN-IN, EVERY TIME. Adding an organization is a dedicated round
// trip through GitHub's own sign-in: the phone opens GitHub's page with a
// PKCE verifier of its own, GitHub hands back a code that lives ten minutes,
// and the phone sends the code, the verifier and the organization's name
// here. This exchanges the code with the App's client secret, which the
// coordinator already holds, and asks GitHub, with that admin's own token:
//
//   - who is this (GET /user);
//   - are they an owner of the organization: GET /user/memberships/orgs/<org>,
//     `role: admin` and `state: active`, read now, not remembered;
//   - is the shared GitHub App installed on it: the App's installations this
//     person can see (GET /user/installations), one of which is the
//     organization's.
//
// Then the token is revoked, and nothing of it is kept. A token from a
// sign-in made an hour ago, or by somebody else, or a refresh, proves
// nothing here, because nothing but a code from GitHub's page is taken.
//
// AN ORGANIZATION MAY BELONG TO SEVERAL FLEETS, each proven by its own
// admin; there is no exception for one another fleet already has. Any admin
// of the fleet may remove one, with no sign-in: removing takes away.
//
// The legacy fleet's list is FLEETWRIGHT_GITHUB_MINT_OWNERS, set where the
// coordinator is deployed, and is changed by a deploy, never here.

import { OWNER_RE } from '../minter/answer.js';

/**
 * The most organizations a fleet's own record of its list holds, as the
 * minter holds at most this many for a fleet (minter/answer.js,
 * MAX_FLEET_OWNERS): the record is a copy of what the minter took.
 */
export const MAX_MIRRORED_ORGS = 32;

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
    return refuse('not_configured', 'This coordinator has no GitHub App configured, so it cannot check who owns an organization.', 503);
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
    const membership = await ask(`/user/memberships/orgs/${encodeURIComponent(name)}`);
    // A 403 IS GITHUB NOT SAYING, which is what it answers while the App has
    // no Members permission on that organization; calling a real owner not
    // an owner then would send them looking for the wrong fix.
    if (membership.status === 403) return refuse('members_permission', ORG_TEXT.noMembersPermission(name), 403);
    if (membership.status !== 200 || membership.body?.role !== 'admin' || membership.body?.state !== 'active') {
      return refuse('not_owner', ORG_TEXT.notOwner(name), 403);
    }
    const installs = await ask('/user/installations?per_page=100');
    const list = Array.isArray(installs.body?.installations) ? installs.body.installations : [];
    const there = list.some((/** @type {any} */ i) => String(i?.account?.login ?? '').toLowerCase() === name);
    if (installs.status !== 200 || !there) return refuse('app_not_installed', ORG_TEXT.appNotInstalled(name), 409);
    return { ok: true, org: name, login: me.body.login };
  } catch {
    return refuse('github_unreachable', ORG_TEXT.unreachable, 502);
  } finally {
    // NOTHING OF IT KEPT, and nothing of it left live: the token was for this
    // one question. Best effort; a token GitHub does not revoke runs out.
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
