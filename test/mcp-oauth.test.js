import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Authorizations,
  authorizationServerMetadata,
  protectedResourceMetadata,
  isSafeRedirect,
  s256,
} from '../src/mcp/oauth.js';
import { handleMcpRequest } from '../src/mcp/http.js';

const ORIGIN = 'https://fleet.example';

test('PKCE follows RFC 7636, not this repo\'s other hash helper', async () => {
  // The coordinator's `hashSecret` returns HEX. PKCE requires BASE64URL, and
  // reusing the wrong one would reject every valid verifier — a failure that
  // looks like a client bug from both ends. This is the RFC's own vector.
  assert.equal(
    await s256('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'),
    'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
  );
});

test('discovery points a client at the whole flow from one URL', () => {
  // The point of the metadata: a client that has never seen this fleet needs no
  // configuration beyond the address, because registration is an endpoint.
  const meta = authorizationServerMetadata(ORIGIN);
  assert.equal(meta.registration_endpoint, `${ORIGIN}/oauth/register`);
  assert.deepEqual(meta.code_challenge_methods_supported, ['S256']);
  // No plain. A public client without PKCE is an authorization code anybody
  // who can see the redirect can spend.
  assert.equal(meta.code_challenge_methods_supported.includes('plain'), false);
  assert.deepEqual(protectedResourceMetadata(ORIGIN).authorization_servers, [ORIGIN]);
});

test('a redirect must be somewhere a code can safely land', () => {
  // Loopback http is how every local client receives one, and refusing it
  // refuses the ordinary case. Cleartext to anywhere else is a code readable
  // by anyone on the path — SEC-NET-1 in another costume.
  assert.equal(isSafeRedirect('http://127.0.0.1:49152/callback'), true);
  assert.equal(isSafeRedirect('http://localhost:8080/cb'), true);
  assert.equal(isSafeRedirect('https://claude.ai/api/mcp/auth_callback'), true);
  assert.equal(isSafeRedirect('myapp://auth'), true);

  assert.equal(isSafeRedirect('http://evil.example/steal'), false);
  assert.equal(isSafeRedirect('not a url'), false);

  // THE CODE IS DELIVERED BY NAVIGATING TO THIS ADDRESS — authorize-page.js
  // sets location.href to it. So these do not redirect anywhere: they RUN, in
  // the coordinator's own origin, on the page that has just handled somebody's
  // ID token. Registration is open, so anybody can put one there.
  //
  // The first version excluded `javascript:` and `data:`, which is a set chosen
  // by what came to mind. CodeQL called it an incomplete scheme check and was
  // right — `vbscript:` went straight through.
  for (const scheme of [
    'javascript:alert(1)',
    'vbscript:msgbox(1)',
    'data:text/html,hi',
    'blob:https://fleet.example/x',
    'file:///etc/passwd',
    'about:blank',
    'view-source:https://fleet.example/',
  ]) {
    assert.equal(isSafeRedirect(scheme), false, scheme);
  }
  // Case is not a way around it: the URL parser lowercases the scheme.
  assert.equal(isSafeRedirect('JavaScript:alert(1)'), false);
  assert.equal(isSafeRedirect('VBScript:msgbox(1)'), false);
});

test('registration grants nothing on its own', async () => {
  // Open by design: a client_id cannot read anything, start anything, or exist
  // usefully without a person completing a sign-in against an allowlist.
  // Refusing to register is refusing to be discoverable, which is the one thing
  // the endpoint is for.
  const auth = new Authorizations();
  const r = auth.register({ redirect_uris: ['http://127.0.0.1:9000/cb'], client_name: 'Claude' });
  assert.equal(r.ok, true);
  assert.match(r.clientId, /^mcp_/);
  assert.equal(auth.register({ redirect_uris: [] }).ok, false);
  assert.equal(auth.register({ redirect_uris: ['http://evil.example/x'] }).ok, false);
});

test('a code is bound to the client, the redirect and the verifier', async () => {
  const auth = new Authorizations();
  const { clientId } = auth.register({ redirect_uris: ['http://127.0.0.1:9000/cb'] });
  const verifier = 'a'.repeat(64);
  const challenge = await s256(verifier);

  const issued = auth.issueCode({ email: 'eli@example.com', appleSub: '001234.eli', clientId, redirectUri: 'http://127.0.0.1:9000/cb', challenge });
  assert.equal(issued.ok, true);

  // The happy path, carrying the Apple user id the credential will keep, so
  // a withdrawal at Apple finds an MCP client's credential too.
  const good = await auth.redeem({ code: issued.code, clientId, redirectUri: 'http://127.0.0.1:9000/cb', verifier });
  assert.equal(good.ok, true);
  assert.deepEqual([good.email, /** @type {any} */ (good).appleSub], ['eli@example.com', '001234.eli']);
});

test('a code cannot be spent twice', async () => {
  // Deleted BEFORE anything else can fail, so a rejected exchange does not
  // leave one somebody can retry.
  const auth = new Authorizations();
  const { clientId } = auth.register({ redirect_uris: ['http://127.0.0.1:9000/cb'] });
  const verifier = 'b'.repeat(64);
  const { code } = auth.issueCode({ email: 'e@x.com', clientId, redirectUri: 'http://127.0.0.1:9000/cb', challenge: await s256(verifier) });

  assert.equal((await auth.redeem({ code, clientId, redirectUri: 'http://127.0.0.1:9000/cb', verifier })).ok, true);
  assert.equal((await auth.redeem({ code, clientId, redirectUri: 'http://127.0.0.1:9000/cb', verifier })).ok, false);
});

test('a stolen code is useless without the verifier', async () => {
  // Which is the entire reason PKCE is required rather than offered.
  const auth = new Authorizations();
  const { clientId } = auth.register({ redirect_uris: ['http://127.0.0.1:9000/cb'] });
  const { code } = auth.issueCode({ email: 'e@x.com', clientId, redirectUri: 'http://127.0.0.1:9000/cb', challenge: await s256('the real one') });

  const thief = await auth.redeem({ code, clientId, redirectUri: 'http://127.0.0.1:9000/cb', verifier: 'a guess' });
  assert.equal(thief.ok, false);
  assert.equal(thief.error, 'invalid_grant');
});

test('a code cannot be redirected somewhere it was not issued for', async () => {
  // Without checking the redirect against what was REGISTERED, anybody who
  // knows a client_id can have the code sent to themselves.
  const auth = new Authorizations();
  const { clientId } = auth.register({ redirect_uris: ['http://127.0.0.1:9000/cb'] });
  const bad = auth.issueCode({ email: 'e@x.com', clientId, redirectUri: 'https://evil.example/cb', challenge: 'x' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'invalid_redirect_uri');
});

test('an expired code is refused', async () => {
  let now = 0;
  const auth = new Authorizations({ now: () => now });
  const { clientId } = auth.register({ redirect_uris: ['http://127.0.0.1:9000/cb'] });
  const verifier = 'c'.repeat(64);
  const { code } = auth.issueCode({ email: 'e@x.com', clientId, redirectUri: 'http://127.0.0.1:9000/cb', challenge: await s256(verifier) });
  now += 10 * 60_000;
  assert.equal((await auth.redeem({ code, clientId, redirectUri: 'http://127.0.0.1:9000/cb', verifier })).ok, false);
});

// --- the transport ----------------------------------------------------------

test('the same conversation, in a different envelope', async () => {
  // stdio wraps handleMessage in newlines; this wraps it in a request. A second
  // implementation of the conversation would be a second thing to get wrong.
  const r = await handleMcpRequest({
    body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    credential: 'fwk_a_b',
    coordinator: 'https://fleet.example',
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.result.protocolVersion, '2025-11-25');
  assert.ok(r.body.result.capabilities.tools);
});

test('a notification gets 202 and no body', async () => {
  // Answering `{}` to something with no id is a JSON-RPC error a client cannot
  // match to anything.
  const r = await handleMcpRequest({
    body: { jsonrpc: '2.0', method: 'notifications/initialized' },
    credential: 'fwk_a_b',
    coordinator: 'https://fleet.example',
  });
  assert.equal(r.status, 202);
  assert.equal(r.body, null);
});

test('a batch is answered as a batch', async () => {
  const r = await handleMcpRequest({
    body: [
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
    ],
    credential: 'fwk_a_b',
    coordinator: 'https://fleet.example',
  });
  assert.equal(r.status, 200);
  // Two replies, not three: the notification is not answered.
  assert.equal(r.body.length, 2);
  assert.deepEqual(r.body.map((m) => m.id), [1, 2]);
});

test('a blocking tool is capped below the transport\'s timeout', async () => {
  // Over stdio a five-minute wait is a five-minute wait. Over HTTP an uncapped
  // one is a dropped connection, and a client cannot tell a slow session from a
  // broken server.
  //
  // ON AN INJECTED CLOCK. Proving a 25-second cap by waiting 25 seconds put
  // exactly that into every run of the test suite — for a property a fake clock
  // establishes precisely, and a real one only approximately.
  let clock = 0;
  const r = await handleMcpRequest({
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fleet_await', arguments: { name: 'x', seconds: 900 } } },
    credential: 'fwk_a_b',
    coordinator: 'https://fleet.example',
    now: () => clock,
    sleep: async (/** @type {number} */ ms) => {
      clock += ms;
    },
    fetch: async () => ({ status: 200, json: async () => ({ ok: true, session: { status: 'running' } }) }),
  });
  // It asked for 900 seconds and the transport's ceiling won.
  assert.ok(clock <= 25_000, `waited ${clock}ms, which is past the ceiling`);
  // It answered rather than hanging, and told the caller how to keep waiting.
  assert.match(r.body.result.content[0].text, /still running after 25s/);
  assert.match(r.body.result.content[0].text, /call fleet_await again/);
});

test('the Authorization header is parsed without a regular expression', async () => {
  // `/^Bearer\s+(.+)$/i` is quadratic: `\s+` and `(.+)` can each claim the same
  // run of spaces, so the engine tries every split between them. On the ONE
  // route that must answer before anybody is authenticated, with a header an
  // anonymous caller chooses. Header size limits cap that rather than prevent it.
  const { mcpRoutes } = await import('../src/mcp/routes.js');
  const deps = /** @type {any} */ ({
    authorizations: new Authorizations(),
    verifyCredential: async (/** @type {string} */ t) => (t === 'good' ? { email: 'e@x.com' } : null),
    verifyIdentity: async () => ({ ok: false, status: 401, text: 'no' }),
    issueCredential: async () => ({ token: 'fwk_x' }),
    save: () => {},
    signIn: {},
  });
  /** @param {string|null} authorization */
  const call = (authorization) =>
    mcpRoutes(
      {
        method: 'POST',
        path: '/mcp',
        origin: ORIGIN,
        query: new URLSearchParams(),
        body: { jsonrpc: '2.0', id: 1, method: 'ping' },
        authorization,
      },
      deps,
    );

  // The pathological input, answered promptly rather than eventually.
  const started = Date.now();
  const evil = await call(`bearer${' '.repeat(50_000)}`);
  assert.equal(evil.status, 401);
  assert.ok(Date.now() - started < 1000, 'parsing the header should not depend on its length squared');

  // And it still parses the ordinary ones. The scheme is case-insensitive per
  // RFC 7235; the token is not.
  assert.equal((await call('Bearer good')).status, 200);
  assert.equal((await call('bearer good')).status, 200);
  // RFC 7235 allows 1*SP after the scheme, and the regex this replaced
  // accepted it too — the trim keeps that tolerance without paying for it.
  assert.equal((await call('Bearer  good')).status, 200);
  assert.equal((await call('Bearer good ')).status, 200);
  assert.equal((await call('Basic good')).status, 401);
  assert.equal((await call('Bearer')).status, 401);
  assert.equal((await call(null)).status, 401);
});

// --- the one page a person sees ---------------------------------------------

test('the page names the origin, which is the thing setup gets wrong', async () => {
  // Error 400 origin_mismatch is the first thing a new deployment hits, and it
  // happens inside Google's popup where this page can neither see nor explain
  // it. Naming the origin is the one useful thing it can do — it is the exact
  // string that has to go in the OAuth client's Authorized JavaScript origins.
  const { authorizePage } = await import('../src/mcp/authorize-page.js');
  const page = authorizePage.render({
    clientId: 'mcp_1',
    redirectUri: 'https://claude.ai/api/mcp/auth_callback',
    challenge: 'c',
    state: '',
    origin: 'https://fleet.example',
    signIn: { google: '1-a.apps.googleusercontent.com' },
  });
  assert.match(page, /<code>https:\/\/fleet\.example<\/code>/);
  // And the origin is ESCAPED, because on the Node coordinator it is built from
  // the Host header, which the caller chooses.
  const spoofed = authorizePage.render({
    clientId: 'mcp_1',
    redirectUri: 'https://claude.ai/cb',
    challenge: 'c',
    state: '',
    origin: 'https://x"><script>alert(1)</script>',
    signIn: {},
  });
  assert.equal(spoofed.includes('<script>alert(1)'), false);
});

test('the authorize page cannot be broken out of', async () => {
  // `client_id` and `state` arrive in the QUERY STRING and are embedded inside
  // a <script> element. JSON.stringify alone is not enough: a value containing
  // "</script>" closes the element and everything after it is markup. This is
  // not a theoretical objection — it is what the first version of this page did.
  const { authorizePage } = await import('../src/mcp/authorize-page.js');
  const page = authorizePage.render({
    clientId: '</script><img src=x onerror=alert(1)>',
    redirectUri: 'https://a.example/cb',
    challenge: '',
    state: ' alert(1)',
    origin: 'https://fleet.example',
    signIn: {},
  });
  assert.equal(page.includes('</script><img'), false, 'broke out of the script element');
  // U+2028 and U+2029 are valid in JSON and terminate a JavaScript string.
  assert.equal(page.includes(' '), false);
  assert.match(page, /\\u003c/);
});

test('the page never asks for a password', async () => {
  // A page of ours collecting credentials for somebody else is the shape of
  // every phishing screen ever built. Apple and Google do the signing in.
  const { authorizePage } = await import('../src/mcp/authorize-page.js');
  const page = authorizePage.render({
    clientId: 'mcp_1',
    redirectUri: 'https://claude.ai/api/mcp/auth_callback',
    challenge: 'c',
    state: 's',
    origin: 'https://fleet.example',
    signIn: { google: 'g.apps.googleusercontent.com', apple: 'network.thetech.fleetwright.web' },
  });
  assert.equal(/type=["']password["']/.test(page), false);
  // And it NAMES who is asking. A consent screen that does not say what it is
  // consenting to is one nobody can refuse meaningfully.
  assert.match(page, /claude\.ai/);
});

test('the page sends the code back with who issued it', async () => {
  // RFC 9207. The page's own script runs here, not a copy of it: the redirect
  // it builds is the one a client receives, and `iss` on it is what lets that
  // client refuse a code an attacker's server tricked it into accepting.
  const vm = await import('node:vm');
  const { authorizePage } = await import('../src/mcp/authorize-page.js');
  const page = authorizePage.render({
    clientId: 'mcp_1', redirectUri: 'http://127.0.0.1:51000/callback', challenge: 'c', state: 's1',
    origin: 'https://fleet.example', signIn: {},
  });
  // Cut at the page's own literal tags rather than parse HTML: this reads back
  // the script the template wrote, it does not filter anything.
  const open = page.indexOf('<script>') + '<script>'.length;
  const script = page.slice(open, page.indexOf('</script>', open));
  assert.ok(script.includes('function finish'), 'found the page script');
  const location = { href: '' };
  const context = vm.createContext({
    URL,
    location,
    document: { getElementById: () => ({ textContent: '', className: '' }) },
    fetch: async () => ({ ok: true, json: async () => ({ code: 'the-code' }) }),
  });
  vm.runInContext(script, context);
  await context.finish('an-id-token');
  const back = new URL(location.href);
  assert.equal(back.searchParams.get('code'), 'the-code');
  assert.equal(back.searchParams.get('state'), 's1');
  assert.equal(back.searchParams.get('iss'), 'https://fleet.example');
  // The same string the metadata names as the issuer, and says it sends.
  const meta = authorizationServerMetadata('https://fleet.example');
  assert.equal(back.searchParams.get('iss'), meta.issuer);
  assert.equal(meta.authorization_response_iss_parameter_supported, true);
});

test('a fleet with no sign-in configured says so instead of showing nothing', async () => {
  const { authorizePage } = await import('../src/mcp/authorize-page.js');
  const page = authorizePage.render({
    clientId: 'mcp_1', redirectUri: 'https://a.example/cb', challenge: 'c', state: '', origin: 'https://f', signIn: {},
  });
  assert.match(page, /no sign-in configured/);
});

// --- the routes -------------------------------------------------------------

test('an unauthenticated /mcp says how to authenticate', async () => {
  // THE 401 IS THE ENTRY POINT. Without the header a client has no way to learn
  // that signing in is possible, and reports the endpoint as broken rather than
  // as protected.
  const { mcpRoutes } = await import('../src/mcp/routes.js');
  const r = await mcpRoutes(
    { method: 'POST', path: '/mcp', origin: ORIGIN, query: new URLSearchParams(), body: {}, authorization: null },
    { verifyCredential: async () => null },
  );
  assert.equal(r.status, 401);
  assert.match(r.headers['www-authenticate'], /resource_metadata="https:\/\/fleet\.example\/\.well-known\/oauth-protected-resource"/);
});

test('authorize refuses a bad redirect before rendering anything', async () => {
  // A page that collects a sign-in and THEN finds it cannot send the result
  // anywhere has spent somebody's credentials on a screen that was never going
  // to work.
  const { mcpRoutes } = await import('../src/mcp/routes.js');
  const q = new URLSearchParams({ client_id: 'mcp_1', redirect_uri: 'http://evil.example/cb', code_challenge_method: 'S256' });
  const r = await mcpRoutes(
    { method: 'GET', path: '/oauth/authorize', origin: ORIGIN, query: q, body: null, authorization: null },
    { signIn: {} },
  );
  assert.equal(r.status, 400);
  assert.match(r.html, /will not use/);
  assert.equal(/accounts\.google\.com/.test(r.html), false, 'no sign-in should be offered on a dead flow');
});

test('authorize refuses a flow without PKCE', async () => {
  const { mcpRoutes } = await import('../src/mcp/routes.js');
  const q = new URLSearchParams({ client_id: 'mcp_1', redirect_uri: 'https://a.example/cb' });
  const r = await mcpRoutes(
    { method: 'GET', path: '/oauth/authorize', origin: ORIGIN, query: q, body: null, authorization: null },
    { signIn: {} },
  );
  assert.equal(r.status, 400);
  assert.match(r.html, /without PKCE/);
});

test('a request that is not an MCP route falls through', async () => {
  // The coordinators have their own routes; this must not swallow them.
  const { mcpRoutes } = await import('../src/mcp/routes.js');
  const r = await mcpRoutes(
    { method: 'GET', path: '/api/state', origin: ORIGIN, query: new URLSearchParams(), body: null, authorization: null },
    {},
  );
  assert.equal(r, null);
});
