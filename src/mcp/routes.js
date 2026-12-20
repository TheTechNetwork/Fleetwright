// The remote MCP endpoint's routes, written once for both coordinators.
//
// The Node server and the Worker have drifted before — a route added to one and
// not the other is how `/api/devices` came to 404 on a box for months while the
// phone waited for notifications that had nowhere to come from. So this is the
// whole surface, and each coordinator only has to hand it a request.
//
//   GET  /.well-known/oauth-protected-resource   where the auth server is
//   GET  /.well-known/oauth-authorization-server what it supports
//   POST /oauth/register                          a client that has never been seen
//   GET  /oauth/authorize                         the sign-in page
//   POST /oauth/authorize                         the ID token comes back here
//   POST /oauth/token                             code + verifier -> credential
//   POST /mcp                                     the conversation
//
// WHAT IS DELIBERATELY NOT HERE: refresh tokens. An access token is a device
// credential and does not expire — it is revoked, from the same list as every
// phone. Adding a refresh flow would mean a second kind of credential with a
// second lifetime to reason about, to solve a problem this fleet does not have.

import { handleMcpRequest } from './http.js';
import { eraOf, batchAllowed, CODES, MODERN } from '../../sandbox/mcp-wire.mjs';
import { authorizationServerMetadata, protectedResourceMetadata, isSafeRedirect } from './oauth.js';
import { authorizePage } from './authorize-page.js';

/**
 * Is this path ours at all?
 *
 * Asked BEFORE the body is read, and that is the whole reason it is separate
 * from mcpRoutes(). A dispatcher that reads the body in order to decide has
 * already consumed the stream, and every handler below it then reads an empty
 * request — which is not a 404 but a route that silently receives nothing.
 *
 * @param {string} path
 */
export function isMcpPath(path) {
  return (
    path === '/mcp' ||
    path === '/oauth/register' ||
    path === '/oauth/authorize' ||
    path === '/oauth/token' ||
    path === '/.well-known/oauth-protected-resource' ||
    path === '/.well-known/oauth-authorization-server' ||
    path === '/.well-known/openid-configuration'
  );
}

/**
 * The token out of an `Authorization: Bearer …` header.
 *
 * NOT a regular expression, and that is the whole point. This was
 * `/^Bearer\s+(.+)$/i`, in which `\s+` and `(.+)` can each claim the same run
 * of spaces — so a header of "bearer" followed by several thousand spaces makes
 * the engine try every split between them. Quadratic, on a header an anonymous
 * caller chooses, on the ONE route that must answer before anybody is
 * authenticated. Header size limits cap it rather than prevent it.
 *
 * Splitting at the first space is linear and says the same thing.
 *
 * @param {string|null} header
 * @returns {string|null}
 */
function bearer(header) {
  const raw = String(header || '');
  const space = raw.indexOf(' ');
  if (space < 0) return null;
  if (raw.slice(0, space).toLowerCase() !== 'bearer') return null;
  return raw.slice(space + 1).trim() || null;
}

/**
 * Where a request may come from: nowhere a browser says, or this server.
 *
 * THE SPEC'S MUST (Streamable HTTP, "Security Warning"): a server validates
 * `Origin`, and answers 403 to one that is present and not allowed. It is
 * there for DNS rebinding, a page on another site reaching a server through
 * the person's own browser. The bearer token already makes that hard to use
 * here, but a MUST is a MUST.
 *
 * ABSENT IS ALLOWED, and it is the ordinary case: no client that speaks to
 * this endpoint is a browser. Claude Code, the SDK client in
 * test/mcp-conformance.test.js and scripts/check-mcp-client.mjs send none.
 * A browser always sends one on a cross-origin POST, so a page elsewhere is
 * refused, and a page on this coordinator's own address, which would send
 * its own, is not.
 *
 * AND ANTHROPIC'S OWN CLIENTS, BY NAME. A claude.ai connector is a server's
 * request, and was taken to send no Origin; it may send `https://claude.ai`,
 * and was refused 403 for saying where it came from. Those origins are
 * Anthropic's apps, which reach this endpoint only as the connector the
 * person added, with the bearer token the person gave it; a page there
 * holds no credential for this fleet. Exact names, never a pattern, so a
 * look-alike or a subdomain is still a page elsewhere.
 *
 * @param {string|null} origin @param {string[]} allowed
 */
function originAllowed(origin, allowed) {
  if (origin === null || origin === undefined || origin === '') return true;
  const said = origin.replace(/\/+$/, '').toLowerCase();
  return [...allowed, ...ANTHROPIC_CLIENT_ORIGINS].some((a) => a && said === a.replace(/\/+$/, '').toLowerCase());
}

/** The origins of Anthropic's own MCP clients: claude.ai's connectors, and the same apps on claude.com. */
export const ANTHROPIC_CLIENT_ORIGINS = Object.freeze(['https://claude.ai', 'https://claude.com', 'https://www.claude.com']);

/**
 * What an `Mcp-Name` header says, read the one way SEP-2243 writes it, or
 * null for a value it does not write.
 *
 * TWO FORMS, AND ONLY TWO. A value whose every character a header carries as
 * it is (a printable ASCII character, a space or a tab, and nothing at either
 * end that a header's parsing trims) is the name as it is. Anything else is
 * sent as `=?base64?…?=`, the markers in lower case, around the UTF-8 in
 * base64; a value that has those markers is always that, never a name that
 * happens to look like one. A value in neither form names nothing.
 *
 * IT READ MORE THAN THAT, and every extra reading was a way through. It
 * decoded percent-escapes and took the markers in any case, which the
 * revision does not, so a gateway that refuses `fleet_stop` by its header,
 * as SEP-2243 means a gateway to, let `fleet_sto%70` or `=?BASE64?…?=`
 * through, and this server, reading the header as the body's name, called
 * it a match: the split "Server Validation" exists to stop. And it took a
 * character no header carries as it is as itself.
 *
 * @param {string|null} value
 * @returns {string|null}
 */
function nameIn(value) {
  if (value === null) return null;
  if (value.startsWith('=?base64?') && value.endsWith('?=')) {
    // Whole groups of four, padded at the end and nowhere else.
    const b64 = value.length >= 11 ? value.slice(9, -2) : '!';
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(b64)) return null;
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0)));
    } catch {
      return null;
    }
  }
  return value !== '' && value === value.trim() && /^[\t\x20-\x7e]*$/.test(value) ? value : null;
}

/** Which field of the body `Mcp-Name` repeats, by method. */
const NAMED_BY = new Map([
  ['tools/call', 'name'], ['prompts/get', 'name'], ['resources/read', 'uri'],
  ['tasks/get', 'taskId'], ['tasks/update', 'taskId'], ['tasks/cancel', 'taskId'],
]);

/**
 * The headers a modern Streamable HTTP request must carry, held to its body
 * (SEP-2243): `MCP-Protocol-Version` the version its `_meta` names,
 * `Mcp-Method` its method, and `Mcp-Name` the tool, or for an MCP task its
 * id. They exist so something in front of the server can route a request
 * without reading it, which only works if they are true, so a request whose
 * headers disagree with its body is refused, 400 with -32020, rather than
 * answered from the body.
 *
 * A LEGACY REQUEST IS NOT HELD TO THEM: a 2025-03-26 client sends none, and
 * from 2025-06-18 one sends `MCP-Protocol-Version` with the version it
 * agreed, which is all it ever sent (test/mcp-legacy-wire.test.js).
 *
 * @param {any} body @param {(name: string) => string|null} header
 * @returns {{ status: number, json: any }|null}  the refusal, or null when it may go on
 */
function headerRefusal(body, header) {
  const mismatch = (/** @type {string} */ message) => ({ status: 400, json: { jsonrpc: '2.0', id: body?.id ?? null, error: { code: CODES.headerMismatch, message } } });
  const said = header('mcp-protocol-version');
  // A BATCH, only where the revision still has them: removed in 2025-06-18.
  if (Array.isArray(body)) {
    if ((said && !batchAllowed(said)) || body.some((m) => eraOf(m).modern)) {
      return { status: 400, json: { jsonrpc: '2.0', id: null, error: { code: CODES.invalidRequest, message: 'Invalid Request: JSON-RPC batches were removed in 2025-06-18; send one message at a time' } } };
    }
    return null;
  }
  if (!body || typeof body !== 'object') return null;
  const { modern, version } = eraOf(body);
  const claimed = body.params?._meta?.['io.modelcontextprotocol/protocolVersion'];
  if (!modern || typeof claimed !== 'string') {
    // A modern header on a body that does not say so is the same lie the
    // other way round.
    if (said === MODERN) return mismatch('Header mismatch: MCP-Protocol-Version says 2026-07-28 and the body names no version in _meta');
    return null;
  }
  if (!said) return mismatch('Header mismatch: a 2026-07-28 request carries MCP-Protocol-Version');
  if (said !== version) return mismatch(`Header mismatch: MCP-Protocol-Version is ${said.slice(0, 40)}, and the body names ${String(version).slice(0, 40)}`);
  const method = header('mcp-method');
  if (method !== body.method) return mismatch(`Header mismatch: Mcp-Method is ${method === null ? 'missing' : String(method).slice(0, 60)}, and the body's method is ${String(body.method).slice(0, 60)}`);
  // A Map, because the key is the client's method: on an object literal,
  // `constructor` would find Object and read the body's params by it.
  const field = NAMED_BY.get(String(body.method));
  if (field && typeof body.params?.[field] === 'string' && nameIn(header('mcp-name')) !== body.params[field]) {
    return mismatch(`Header mismatch: Mcp-Name does not match the body's ${field}`);
  }
  return null;
}

/**
 * The HTTP status of a modern request's answer, where the spec gives one: a
 * method this server does not have is 404, an unsupported version, a
 * missing client capability and a malformed request 400 (Streamable HTTP,
 * 2026-07-28; -32020 is headerRefusal's). Everything else a handler answers
 * stays in-band on 200, an unknown MCP task's -32602 included, as every
 * legacy answer does.
 *
 * @param {any} body @param {any} reply
 */
function modernStatus(body, reply) {
  if (Array.isArray(body) || !eraOf(body).modern || !reply?.error) return 200;
  const code = reply.error.code;
  if (code === CODES.methodNotFound) return 404;
  // AND A MISSING CAPABILITY (-32021), which the revision says is 400 on
  // HTTP however it arises: a client that did not declare MCP tasks asking
  // for one was answered it on 200.
  if (code === CODES.unsupportedVersion || code === CODES.invalidRequest || code === CODES.parse || code === CODES.missingCapability) return 400;
  return 200;
}

/**
 * @typedef {object} Deps
 * @property {import('./oauth.js').Authorizations} authorizations
 * @property {(token: string) => Promise<{ email?: string, admin?: boolean }|null>} verifyCredential
 * @property {(idToken: string) => Promise<{ ok: true, email: string, name: string|null, appleSub?: string|null } | { ok: false, status: number, text: string }>} verifyIdentity
 * @property {(who: { email: string, name?: string|null, appleSub?: string|null }, deviceName: string) => Promise<{ token: string } | { ok: false, code?: string, error?: string }>} issueCredential
 * @property {(email: string) => boolean} mayStillSignIn  whether this person is
 *   still on the allowlist or the invites, which /oauth/authorize asked and
 *   the code outlives — see /oauth/token
 * @property {() => void} save
 * @property {{ google?: string|null, apple?: string|null, auth?: string|null }} signIn  client ids for the page, and
 *   the auth host it signs in through when its own address is not a registered origin (auth-host.js)
 * @property {string} selfOrigin  where to send intents — see below
 * @property {typeof fetch} [localFetch]  how to reach the coordinator, when it
 *   is not over the network. The Worker supplies one; see below.
 * @property {string|null} [notice]  that the fleet has moved, for a client
 *   still using its old address (src/fleet/coordinator/moving.js)
 */

/**
 * TWO ORIGINS, AND THEY ARE NOT THE SAME QUESTION.
 *
 * `req.origin` is where the CLIENT reached us, and on the Node coordinator it
 * is built from the Host header. That is correct for the discovery documents
 * and the WWW-Authenticate header: a client has to be pointed back at the
 * address it actually used, and a spoofed Host only ever poisons the spoofer's
 * own response.
 *
 * `deps.selfOrigin` is where THIS SERVER sends intents, and it must never come
 * from a header. Conflating them made the coordinator issue an outbound request
 * to any host an authenticated caller named — SSRF, with the coordinator's
 * network position, reachable by any fleet member including a guest. Guests are
 * semi-trusted here by design (docs/accounts.md), which is exactly the
 * population this must hold against.
 *
 * @param {{ method: string, path: string, origin: string, query: URLSearchParams, body: any, authorization: string|null, headers?: { get: (name: string) => string|null } }} req
 *   `headers`, for the `/mcp` checks that read more than the credential: `Origin`, and a modern request's own headers
 * @param {Deps} deps
 * @returns {Promise<{ status: number, json?: any, html?: string, headers?: Record<string,string> } | null>}
 *   null when this is not an MCP route, so the caller falls through.
 */
export async function mcpRoutes(req, deps) {
  const { method, path, origin } = req;

  // DISCOVERY IS PUBLIC. A client cannot authenticate before it knows how, and
  // these documents say only what is already true of a public endpoint.
  if (method === 'GET' && path === '/.well-known/oauth-protected-resource') {
    return { status: 200, json: protectedResourceMetadata(origin) };
  }
  // ONE DOCUMENT AT BOTH DISCOVERY PATHS, on purpose: the OIDC path is where
  // some clients look first and the only place others look at all, and this
  // server issues no id_token, so there is no OIDC-only claim to add there.
  // The reasoning is on authorizationServerMetadata.
  if (method === 'GET' && (path === '/.well-known/oauth-authorization-server' || path === '/.well-known/openid-configuration')) {
    return { status: 200, json: authorizationServerMetadata(origin) };
  }

  if (method === 'POST' && path === '/oauth/register') {
    const r = deps.authorizations.register(req.body || {});
    if (!r.ok) return { status: 400, json: { error: r.error } };
    deps.authorizations.sweep();
    // WRITTEN NOW. A registration lived in memory until some other route
    // happened to save the client stores, so an eviction in between forgot a
    // client that had just been told its id, and its first sign-in failed.
    deps.save();
    return {
      status: 201,
      json: {
        client_id: r.clientId,
        redirect_uris: r.redirectUris,
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code'],
        response_types: ['code'],
      },
    };
  }

  // The page a person lands on. It runs Apple's or Google's sign-in in their
  // browser; nothing here decides who they are.
  if (method === 'GET' && path === '/oauth/authorize') {
    const clientId = req.query.get('client_id') || '';
    const redirectUri = req.query.get('redirect_uri') || '';
    const challenge = req.query.get('code_challenge') || '';
    const state = req.query.get('state') || '';
    // CHECKED BEFORE ANYTHING IS RENDERED. A page that collects a sign-in and
    // then discovers it cannot send the result anywhere has wasted somebody's
    // credentials on a screen that was never going to work.
    if (req.query.get('code_challenge_method') !== 'S256') {
      return { status: 400, html: authorizePage.error('This client asked for a sign-in without PKCE, which this fleet does not allow.') };
    }
    if (!isSafeRedirect(redirectUri)) {
      return { status: 400, html: authorizePage.error('That client asked to be sent back to an address this fleet will not use.') };
    }
    // THE SAME ARGUMENT, ONE STEP EARLIER. issueCode already refuses an
    // unregistered client — but by then somebody has signed in, and being told
    // afterwards that the client was never known is the wasted sign-in this page
    // exists to avoid. A client whose registration this coordinator has
    // forgotten re-registers on a 400 and tries again.
    if (!deps.authorizations.knows(clientId)) {
      return {
        status: 400,
        html: authorizePage.error('This fleet does not know that client. Remove it and add it again — it will register itself.'),
      };
    }
    return {
      status: 200,
      html: authorizePage.render({ clientId, redirectUri, challenge, state, origin, signIn: deps.signIn }),
    };
  }

  // The page posts the ID token here. This is where Apple and Google stop and
  // the fleet's own rules begin.
  if (method === 'POST' && path === '/oauth/authorize') {
    const who = await deps.verifyIdentity(String(req.body?.idToken || ''));
    if (!who.ok) return { status: who.status, json: { error: 'access_denied', error_description: who.text } };

    const issued = deps.authorizations.issueCode({
      email: who.email,
      name: who.name,
      appleSub: who.appleSub ?? null,
      clientId: String(req.body?.clientId || ''),
      redirectUri: String(req.body?.redirectUri || ''),
      challenge: String(req.body?.challenge || ''),
    });
    if (!issued.ok) return { status: 400, json: { error: issued.error } };
    deps.save();
    return { status: 200, json: { code: issued.code } };
  }

  if (method === 'POST' && path === '/oauth/token') {
    const form = req.body || {};
    if (String(form.grant_type) !== 'authorization_code') {
      return { status: 400, json: { error: 'unsupported_grant_type' } };
    }
    const spent = await deps.authorizations.redeem({
      code: String(form.code || ''),
      clientId: String(form.client_id || ''),
      redirectUri: String(form.redirect_uri || ''),
      verifier: String(form.code_verifier || ''),
    });
    if (!spent.ok) return { status: 400, json: { error: spent.error } };

    // STILL IN THE FLEET. The allow decision was made at /oauth/authorize,
    // and the code it issued lived five minutes past it: a member un-invited
    // and revoked in between spent it afterwards for a working credential,
    // and with it minted the pins and runner tokens their removal had just
    // taken back (fourth Workers audit). So it is asked again here, the same
    // question identify() asks, before anything is issued. Removal also drops
    // the person's codes (core.js #forgetPerson); this is the half that holds
    // for somebody taken off the list while a credential of theirs still works.
    if (!deps.mayStillSignIn(spent.email)) {
      return {
        status: 400,
        headers: { 'cache-control': 'no-store' },
        json: { error: 'invalid_grant', error_description: `${spent.email} is no longer on this fleet's list.` },
      };
    }

    // THE ACCESS TOKEN IS A DEVICE CREDENTIAL. Named so a person looking at
    // their device list can tell what it is and revoke it without guessing.
    const issued = await deps.issueCredential(
      { email: spent.email, name: spent.name ?? null, appleSub: spent.appleSub ?? null },
      'an MCP client',
    );
    // A FULL CREDENTIAL STORE REFUSES THE EXCHANGE. The ID token has already
    // been spent by this point, so the only honest thing left is to say why
    // rather than hand back a token that was never persisted — which is the
    // fleet-wide sign-in failure the ceiling exists to prevent (#351).
    //
    // `server_error` rather than `invalid_grant`: RFC 6749 reserves the latter
    // for a grant that was bad, and this one was fine. A client that retries an
    // invalid_grant by re-authenticating would spend another token to reach the
    // same full store.
    if ('ok' in issued && issued.ok === false) {
      return {
        status: 507,
        headers: { 'cache-control': 'no-store' },
        json: { error: 'server_error', error_description: issued.error || 'this fleet cannot store another credential' },
      };
    }
    const { token } = /** @type {{ token: string }} */ (issued);
    deps.save();
    return {
      status: 200,
      headers: { 'cache-control': 'no-store' },
      json: { access_token: token, token_type: 'Bearer', scope: 'fleet' },
    };
  }

  if (path === '/mcp') {
    if (method !== 'POST') {
      // No SSE stream. GET is how a client opens one, and answering 405 says
      // there is none rather than leaving it waiting for events. In the
      // modern revision there is no GET stream at all, so this is right in
      // both.
      return { status: 405, json: { error: 'this endpoint takes POST' } };
    }
    const header = (/** @type {string} */ name) => req.headers?.get(name) ?? null;
    // ORIGIN FIRST, before anything is believed: see originAllowed.
    if (!originAllowed(header('origin'), [origin, deps.selfOrigin])) {
      return { status: 403, json: { jsonrpc: '2.0', id: null, error: { code: CODES.invalidRequest, message: 'Forbidden: this endpoint does not take requests from that origin' } } };
    }
    const token = bearer(req.authorization);
    const client = token ? await deps.verifyCredential(token) : null;
    if (!client?.email) {
      // THE 401 IS THE ENTRY POINT. Without this header a client has no way to
      // discover that signing in is even possible, and reports the endpoint as
      // broken rather than as protected.
      return {
        status: 401,
        headers: {
          'www-authenticate': `Bearer realm="fleetwright", resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
        },
        json: { error: 'invalid_token' },
      };
    }
    const refused = headerRefusal(req.body, header);
    if (refused) return refused;
    const { status, body } = await handleMcpRequest({
      body: req.body,
      credential: /** @type {string} */ (token),
      // NOT `origin`. See the note above the function.
      coordinator: deps.selfOrigin,
      // AND ON THE WORKER, NOT OVER THE NETWORK AT ALL.
      //
      // The MCP server speaks to the fleet over HTTP so the same code can run
      // as a stdio binary on a laptop. Served in-process that means the
      // coordinator calls itself — and on Cloudflare "itself" is its own public
      // hostname, so every tool call became a subrequest that re-entered the
      // Worker from the outside.
      //
      // That is the one path the Node coordinator does not have, and it is
      // where a beta tester's `error code: 1101` — Cloudflare for "the Worker
      // threw" — appeared. Unproven: the deployed Worker answers /api/intent
      // and /mcp cleanly for every unauthenticated probe, and the authenticated
      // path needs a credential nobody has handed this session.
      //
      // Proven or not, a Worker fetching its own hostname to reach code it is
      // already running is worth removing on its own terms: it spends a
      // subrequest, doubles the latency of every tool call, and is the reason
      // there was an SSRF surface to fix here at all.
      ...(deps.localFetch ? { fetch: deps.localFetch } : {}),
      notice: deps.notice ?? null,
    });
    return { status: status === 200 ? modernStatus(req.body, body) : status, json: body };
  }

  return null;
}
