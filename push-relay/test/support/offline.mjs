// `fetch` for a child process a test runs (test/invite-script.test.js): the
// sender's own page, `https://<host>/.well-known/push-apn-relay`, answered
// from PUSH_RELAY_TEST_WELL_KNOWN (a JSON map of host to the key it shows),
// and anything else refused, so the child reaches no network.
//
//   node --import ./test/support/offline.mjs scripts/invite.mjs mint

const shown = JSON.parse(process.env.PUSH_RELAY_TEST_WELL_KNOWN ?? '{}');

globalThis.fetch = /** @type {any} */ (async (/** @type {string|URL} */ input) => {
  const url = new URL(String(input));
  if (url.pathname === '/.well-known/push-apn-relay' && Object.hasOwn(shown, url.hostname)) {
    return Response.json({ app: 'fleetwright', key: shown[url.hostname], kid: '0000000000000000', v: 1 });
  }
  throw new TypeError(`offline: ${url.origin} is not reachable from this test`);
});
