// WHETHER A PRIVACY URL IS READY TO HAND A STORE: it answers 200 with the
// privacy page, the one worker/src/pages.js serves, and not a parked domain,
// a 404, or another page at that address.
//
// A store shows the URL to every person who looks at the listing, and App
// Review opens it. Written before it answers, the listing links to nothing,
// which is the kind of wrong that gets a version held. So the release tool
// asks first, and keeps the URL already set until the new one answers
// (appstore-release.mjs). Play's privacy URL is set by hand in Play Console,
// and no tool here writes it.

import { PRIVACY } from '../worker/src/pages.js';

/** The page's own heading, which nothing else at that address would carry. */
export const PRIVACY_HEADING = /<h1>([^<]+)<\/h1>/.exec(PRIVACY)?.[1] ?? 'Fleetwright — Privacy';

/** How long the check waits for the address before it calls it not answering. */
export const PRIVACY_CHECK_MS = 15_000;

/**
 * @param {string} url
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number }} [o]
 * @returns {Promise<{ ok: true } | { ok: false, why: string }>}
 */
export async function privacyPageAnswers(url, { fetchImpl = (...a) => fetch(...a), timeoutMs = PRIVACY_CHECK_MS } = {}) {
  try {
    const res = await fetchImpl(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'text/html' } });
    if (res.status !== 200) return { ok: false, why: `${url} answers HTTP ${res.status}` };
    const body = await res.text();
    if (!body.includes(PRIVACY_HEADING)) return { ok: false, why: `${url} answers, but not with the privacy page ("${PRIVACY_HEADING}" is not on it)` };
    return { ok: true };
  } catch (e) {
    return { ok: false, why: `${url} did not answer: ${/** @type {Error} */ (e).message}` };
  }
}
