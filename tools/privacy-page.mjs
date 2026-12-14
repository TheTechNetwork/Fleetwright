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

/** The heading as the page writes it, an <h1>: the same words in a <title> alone are not the page. */
const HEADING_TAG = `<h1>${PRIVACY_HEADING}</h1>`;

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
    // WHERE IT ENDED UP, after any redirect: a parked domain that sends the
    // address on to a page elsewhere has not answered with ours, whatever
    // that page says.
    const asked = new URL(url);
    const landed = res.url ? new URL(res.url) : asked;
    if (landed.protocol !== 'https:' || landed.host !== asked.host) {
      return { ok: false, why: `${url} sends the reader on to ${landed.origin}, which is not the address the store would show` };
    }
    const body = await res.text();
    if (!body.includes(HEADING_TAG)) return { ok: false, why: `${url} answers, but not with the privacy page (no ${HEADING_TAG} on it)` };
    return { ok: true };
  } catch (e) {
    return { ok: false, why: `${url} did not answer: ${/** @type {Error} */ (e).message}` };
  }
}
