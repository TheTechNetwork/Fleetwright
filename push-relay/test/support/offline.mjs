// `fetch` for a child process a test runs (test/invite-script.test.js): the
// sender's own page, `https://<host>/.well-known/push-apn-relay`, answered
// from PUSH_RELAY_TEST_WELL_KNOWN (a JSON map of host to the key it shows, or
// to `{ key, pad }` for a page padded past its key by `pad` bytes), and
// anything else refused, so the child reaches no network.
//
//   node --import ./test/support/offline.mjs scripts/invite.mjs mint

const shown = JSON.parse(process.env.PUSH_RELAY_TEST_WELL_KNOWN ?? '{}');

globalThis.fetch = /** @type {any} */ (async (/** @type {string|URL} */ input) => {
  const url = new URL(String(input));
  if (url.pathname === '/.well-known/push-apn-relay' && Object.hasOwn(shown, url.hostname)) {
    const page = shown[url.hostname];
    if (typeof page === 'string') return Response.json({ app: 'fleetwright', key: page, kid: '0000000000000000', v: 1 });
    return Response.json({ app: 'fleetwright', key: page.key, kid: '0000000000000000', v: 1, pad: ' '.repeat(page.pad) });
  }
  throw new TypeError(`offline: ${url.origin} is not reachable from this test`);
});
