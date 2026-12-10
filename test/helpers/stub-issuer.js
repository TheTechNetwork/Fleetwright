// A sign-in provider on loopback, which is how anybody gets into a coordinator
// under test, its admin included: there is no shared token to stand in for a
// person any more, so a test that needs an admin signs one in.
//
// The coordinator discovers an issuer's keys over plain http only for a
// loopback address (oidc.js), which is a test's. Tokens are RS256, signed here,
// for whatever address the test names, and each carries a nonce, because a
// token that has bought a credential is refused a second time (identity.js)
// and two sign-ins in one second would otherwise be the same token.
//
// Used by worker/test/live.test.js and parity.test.js in workerd.
// scripts/container-smoke.sh makes the same RS256 shape inline, because its
// issuer has to answer inside the container's network namespace.

import { createServer } from 'node:http';

/**
 * @returns {Promise<{ url: string, token: (email: string, audience: string) => Promise<string>, close: () => void }>}
 */
export async function startIssuer() {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const keys = [{ ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid: 'stub', alg: 'RS256', use: 'sig' }];
  /** The issuer as the coordinator is told it, which is where it fetches keys from. */
  let url = '';
  const server = createServer((req, res) => {
    const body = req.url === '/.well-known/openid-configuration'
      ? { issuer: url, jwks_uri: `${url}/.well-known/jwks.json` }
      : req.url === '/.well-known/jwks.json' ? { keys } : null;
    res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body ?? {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  url = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;

  /**
   * An ID token for `email`, for `audience`.
   * @param {string} email @param {string} audience
   */
  const token = async (email, audience) => {
    const b64 = (/** @type {object} */ o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const head = b64({ alg: 'RS256', kid: 'stub', typ: 'JWT' });
    const claims = b64({ iss: url, aud: audience, sub: email, email, email_verified: true, nonce: crypto.randomUUID(), iat: now, exp: now + 600 });
    const sig = Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(`${head}.${claims}`))).toString('base64url');
    return `${head}.${claims}.${sig}`;
  };

  return { url, token, close: () => server.close() };
}

/**
 * A device credential for `email` from the coordinator at `origin`, through
 * the real sign-in route, the way a phone gets one.
 *
 * @param {string} origin @param {string} idToken
 */
export async function signInAt(origin, idToken) {
  const r = /** @type {any} */ (await fetch(`${origin}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ idToken }),
  }).then((x) => x.json()));
  if (!r.token) throw new Error(`no credential from ${origin}: ${JSON.stringify(r)}`);
  return /** @type {string} */ (r.token);
}
