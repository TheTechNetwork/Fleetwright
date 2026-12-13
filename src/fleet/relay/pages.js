// The relay's plain answers: a JSON reply, and a page of words that is never
// framed. A module of their own because two Workers answer with them now: the
// relay's (relay.js), and the coordinator's, which answers the auth host
// itself while the relay is off (auth-answer.js). The same bytes either way,
// so a person sees the same page whichever Worker the route reached.
//
// PORTABLE, like the rest of src/fleet/: nothing here imports from `node:`.

/** @param {number} status @param {any} body @param {Record<string, string>} [headers] */
export function reply(status, body, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });
}

/** @param {string} text */
export function escape(text) {
  return text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c);
}

/** @param {number} status @param {string} text */
export function page(status, text) {
  return html(status, `<p>${escape(text)}</p>`);
}

/**
 * Never in a frame: the sign-in page is a button somebody else's page could
 * lay its own words over.
 *
 * @param {number} status @param {string} body  already escaped
 */
export function html(status, body) {
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Fleetwright</title>${body}`, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'content-security-policy': "frame-ancestors 'none'",
    },
  });
}
