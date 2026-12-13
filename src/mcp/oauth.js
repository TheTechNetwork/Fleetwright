// OAuth 2.1 for the remote MCP endpoint, delegating identity to Apple and Google.
//
// WHY THERE IS AN AUTHORIZATION SERVER HERE AT ALL, when the coordinator already
// turns an Apple or Google ID token into a device credential: because a CLIENT
// cannot do that. `/api/session` is for an app that has already run Sign in with
// Apple itself and holds an ID token. An MCP client has no relationship with
// Apple, does not know this fleet exists until it is pointed at it, and cannot
// be given a credential except by a person copying one. OAuth is the standard
// way to say "send them to a page, and give me back a token" — and following it
// is what makes this reachable from a client nobody has configured.
//
// APPLE AND GOOGLE STAY THE IDENTITY. Nothing here decides who anybody is: the
// authorize page runs their sign-in, `verifyIdToken` checks the result against
// the same issuers and audiences the apps use, and the same two allowlists
// decide admission. This layer only carries that answer to a client in the
// shape a client understands.
//
// WHAT AN ACCESS TOKEN IS: a device credential. The same `fwk_…` an app gets,
// from the same registry, revocable in the same list. A remote MCP client is
// one more device belonging to a person — which is the whole reason the
// visibility rules already work for it.

// WebCrypto directly, rather than the coordinator's helpers. `hashSecret` there
// returns HEX; PKCE requires BASE64URL, and reusing it would reject every valid
// verifier — a mistake that looks like a client bug from both ends.

/** How long an authorization code lives. Short: it is exchanged immediately. */
export const CODE_TTL_MS = 5 * 60_000;

/**
 * The protected-resource document.
 *
 * A client that gets a 401 from `/mcp` reads `WWW-Authenticate`, fetches this,
 * and learns which authorization server to talk to. It is the entry point to
 * everything below, and the reason a client needs no configuration beyond a URL.
 *
 * @param {string} origin
 */
export function protectedResourceMetadata(origin) {
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    bearer_methods_supported: ['header'],
    scopes_supported: ['fleet'],
  };
}

/**
 * The authorization-server document.
 *
 * `registration_endpoint` is not optional in practice. A client that has never
 * seen this fleet has no client_id and no way to be given one by hand — dynamic
 * registration is what makes "paste a URL" the whole setup.
 *
 * SERVED AT TWO PATHS, AND IT IS ONE DOCUMENT. RFC 8414 puts this at
 * `/.well-known/oauth-authorization-server`; OpenID Connect puts a superset of
 * it at `/.well-known/openid-configuration`, and clients differ in which they
 * ask for first — the MCP SDK tries the RFC 8414 path and falls back to the
 * OIDC one, and other clients read only the OIDC one. routes.js answers both
 * with THIS, byte for byte, and that is a decision rather than an oversight:
 * this server issues no id_token, so the OIDC-only claims (`jwks_uri`,
 * `userinfo_endpoint`, `subject_types_supported`, the id_token algorithms)
 * have nothing true to say, and a document at the OIDC path that carried them
 * would be a promise the token endpoint does not keep. `scopes_supported`
 * stays `fleet` alone, without `openid`, for the same reason. The keys here
 * are all in both specifications, so a client reading either path sees a
 * valid document and asks for nothing this server cannot give.
 * test/mcp-discovery.test.js holds both halves of that.
 *
 * @param {string} origin
 */
export function authorizationServerMetadata(origin) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code'],
    // PKCE ONLY, and S256 only. A public client without it is an authorization
    // code anybody who can see the redirect can spend.
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['fleet'],
    // RFC 9207. The authorize page puts `iss` on every redirect it sends back
    // with a code, and this is how a client knows to expect it, and so to
    // refuse a callback without it. RFC 9207 registers it in the IANA
    // metadata registry that RFC 8414 and OIDC discovery both draw on, so the
    // one-document rule above still holds.
    authorization_response_iss_parameter_supported: true,
  };
}

/**
 * Pending authorizations: one per person who has started signing in.
 *
 * Deliberately not persisted. A code lives five minutes and is spent once; a
 * coordinator that restarts mid-sign-in costs somebody one retry, and keeping
 * them at rest would mean a store of live credentials-in-waiting for no gain.
 */
/**
 * What one client registration may carry, and how many may exist.
 *
 * These are STORAGE BOUNDS. The whole registry is serialised into a single
 * Durable Object value and DO storage refuses one over 128KiB, so an unbounded
 * registry is a value that eventually cannot be written — and `/oauth/register`
 * takes no credential, which makes "eventually" somebody else's choice.
 *
 * The same failure has already happened once in this file's neighbour: the
 * event ring crossed the limit "weeks after the code shipped, on a box where
 * nothing changed", and was bounded by serialised size at its serialiser. This
 * is that lesson applied to the key an anonymous caller can grow.
 *
 * 200 clients at ~600 bytes each is ~120KB, so the count cap and the size cap
 * agree rather than one quietly doing nothing.
 */
const MAX_REDIRECT_URIS = 10;
const MAX_REDIRECT_URI_LENGTH = 512;
const MAX_CLIENTS = 200;

export class Authorizations {
  /** @param {{ now?: () => number }} [opts] */
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    /** @type {Map<string, { email: string, name: string|null, appleSub?: string|null, clientId: string, redirectUri: string, challenge: string, expiresAt: number }>} */
    this.codes = new Map();
    /** @type {Map<string, { redirectUris: string[], name: string, usedAt?: number|null }>} */
    this.clients = new Map();
  }

  /**
   * Register a client that has never been seen.
   *
   * RFC 7591, and open by design: registration grants nothing. The client_id it
   * returns cannot read anything, cannot start anything, and is useless without
   * a person completing a sign-in against an allowlist. Refusing to register is
   * refusing to be discoverable, which is the one thing this endpoint is for.
   *
   * @param {{ redirect_uris?: string[], client_name?: string }} request
   * @returns {{ ok: true, clientId: string, redirectUris: string[] } | { ok: false, error: string }}
   */
  register(request) {
    const redirectUris = (request?.redirect_uris || []).map(String).filter(Boolean);
    if (!redirectUris.length) return { ok: false, error: 'invalid_redirect_uri' };
    // HOW MUCH ONE REGISTRATION MAY WEIGH, and this is a storage bound wearing
    // a validation coat.
    //
    // Every client here is serialised into ONE Durable Object value, and DO
    // storage refuses a value over 128KiB. Nothing capped the number of
    // redirect URIs or their length, so a single unauthenticated POST carrying
    // a large `redirect_uris` array could push that value past the limit — at
    // which point `storage.put('mcpClients', …)` throws, and keeps throwing.
    //
    // A real client registers one or two URIs. Ten of 512 characters is far
    // past generous and nowhere near the cliff.
    if (redirectUris.length > MAX_REDIRECT_URIS) return { ok: false, error: 'invalid_redirect_uri' };
    for (const uri of redirectUris) {
      if (uri.length > MAX_REDIRECT_URI_LENGTH) return { ok: false, error: 'invalid_redirect_uri' };
      // Every redirect must be something a browser can be sent back to safely.
      if (!isSafeRedirect(uri)) return { ok: false, error: 'invalid_redirect_uri' };
    }
    const clientId = `mcp_${randomHex(16)}`;
    this.clients.set(clientId, { redirectUris, name: String(request?.client_name || 'an MCP client').slice(0, 80) });
    // AND HOW MANY MAY ACCUMULATE. Capping one registration does not bound the
    // map: the endpoint is open by design, so anybody may register as often as
    // they like. Oldest out first — a Map keeps insertion order, and the client
    // nobody has used since is the one whose loss costs least.
    //
    // EVICTION IS SAFE HERE AND WOULD NOT BE ELSEWHERE. A client_id grants
    // nothing on its own; a client whose registration is gone gets
    // `invalid_client` and registers again, which is the same round trip it
    // makes the first time. That is why this key can be bounded by dropping
    // and `hostIds` cannot.
    //
    // BUT NOT A CLIENT SOMEBODY HAS SIGNED IN WITH. The round trip is not
    // free in practice: the refusal is an HTML page in a person's browser, or
    // comes after they have signed in, and two hundred anonymous POSTs did it
    // to every client in the fleet in the second Workers audit. A client that
    // has had a code issued (`usedAt`) had a person on the allowlist sign in
    // for it, which an anonymous caller cannot arrange, so a flood only ever
    // displaces other registrations nobody has used. Only when every row has
    // been used does the one used longest ago go, and never the one just made.
    while (this.clients.size > MAX_CLIENTS) {
      /** @type {string|undefined} */
      let victim;
      /** @type {number} */
      let oldestUse = Infinity;
      for (const [id, c] of this.clients) {
        if (id === clientId) continue;
        if (c.usedAt == null) {
          victim = id;
          break;
        }
        if (/** @type {number} */ (c.usedAt) < oldestUse) {
          oldestUse = c.usedAt;
          victim = id;
        }
      }
      if (victim === undefined) break;
      this.clients.delete(victim);
    }
    return { ok: true, clientId, redirectUris };
  }

  /**
   * Start an authorization: the person has signed in and been allowed.
   *
   * @param {{ email: string, name?: string|null, appleSub?: string|null, clientId: string, redirectUri: string, challenge: string }} spec
   * @returns {{ ok: true, code: string } | { ok: false, error: string }}
   */
  issueCode({ email, name = null, appleSub = null, clientId, redirectUri, challenge }) {
    const client = this.clients.get(clientId);
    // THE REDIRECT IS CHECKED AGAINST WHAT WAS REGISTERED, not merely for
    // being a URL. Without this, anybody who knows a client_id can send the
    // code to themselves.
    if (!client || !client.redirectUris.includes(redirectUri)) return { ok: false, error: 'invalid_redirect_uri' };
    if (!challenge) return { ok: false, error: 'invalid_request' };
    // Somebody signed in for this client: it is in use, and register() keeps it.
    client.usedAt = this.now();
    const code = randomHex(24);
    this.codes.set(code, { email, name, ...(appleSub ? { appleSub } : {}), clientId, redirectUri, challenge, expiresAt: this.now() + CODE_TTL_MS });
    return { ok: true, code };
  }

  /**
   * Spend a code.
   *
   * SINGLE USE, and deleted before anything else can fail — a code that
   * survives a failed exchange is one somebody can retry.
   *
   * @param {{ code: string, clientId: string, redirectUri: string, verifier: string }} spec
   * @returns {Promise<{ ok: true, email: string, name: string|null, appleSub: string|null } | { ok: false, error: string }>}
   */
  async redeem({ code, clientId, redirectUri, verifier }) {
    const entry = this.codes.get(code);
    this.codes.delete(code);
    if (!entry) return { ok: false, error: 'invalid_grant' };
    if (entry.expiresAt < this.now()) return { ok: false, error: 'invalid_grant' };
    if (entry.clientId !== clientId || entry.redirectUri !== redirectUri) return { ok: false, error: 'invalid_grant' };
    // PKCE. The verifier proves the caller is the one that started the flow,
    // which is what stops a stolen code being spent by whoever stole it.
    // Compared in constant time like every other secret in this repository.
    // The challenge is a hash the client chose and the verifier is the secret
    // behind it; a compare that returns early on the first differing byte
    // leaks how much of a guess was right.
    const expected = await s256(verifier);
    if (!constantTimeEqual(expected, entry.challenge)) return { ok: false, error: 'invalid_grant' };
    return { ok: true, email: entry.email, name: entry.name, appleSub: entry.appleSub ?? null };
  }

  /** Is this a client we have seen register? @param {string} clientId */
  knows(clientId) {
    return this.clients.has(clientId);
  }

  /** Drop what has expired. Called on write, so it needs no timer. */
  sweep() {
    const now = this.now();
    for (const [code, entry] of this.codes) if (entry.expiresAt < now) this.codes.delete(code);
  }

  /**
   * REGISTRATIONS PERSIST; CODES DO NOT, and the asymmetry is the point.
   *
   * A code lives five minutes and losing one costs somebody a second tap — the
   * same reasoning as `pendingGithub` in core.js. A registration is what a
   * client stored in its own config, possibly weeks ago: forget it and the next
   * sign-in fails at `issueCode`, AFTER a person has already handed their
   * password to Apple or Google. A wasted sign-in is the one failure this flow
   * must not have, and a Durable Object is evicted between messages as a matter
   * of course.
   */
  serialise() {
    const rows = [...this.clients.entries()].map(([clientId, c]) => ({ clientId, ...c }));
    // BOUNDED AT THE SERIALISER, which is where the events ring learned to put
    // it: "one number, owned by the serialiser". register() caps what it
    // admits, and this is the backstop for rows that arrived some other way —
    // a restore() from a value written before those caps existed, most
    // obviously. The same order as above: registrations nobody has used,
    // oldest first, then the ones used longest ago. Halving from the front
    // threw clients in use out with the anonymous ones in front of them.
    const order = [...rows].sort((a, b) => Number(a.usedAt != null) - Number(b.usedAt != null) || (a.usedAt ?? 0) - (b.usedAt ?? 0));
    let size = JSON.stringify(rows).length;
    const dropped = new Set();
    for (const row of order) {
      if (size <= 100_000 || rows.length - dropped.size <= 1) break;
      dropped.add(row);
      size -= JSON.stringify(row).length + 1;
    }
    return rows.filter((row) => !dropped.has(row));
  }

  /** @param {any[]} rows */
  restore(rows) {
    for (const row of rows || []) {
      if (!row?.clientId || !Array.isArray(row.redirectUris)) continue;
      // Re-checked on the way in rather than trusted. State outlives the rule
      // that admitted it, and isSafeRedirect is the rule.
      const redirectUris = row.redirectUris.map(String).filter((/** @type {string} */ u) => isSafeRedirect(u));
      if (!redirectUris.length) continue;
      this.clients.set(String(row.clientId), {
        redirectUris,
        name: String(row.name || 'an MCP client'),
        usedAt: Number.isFinite(row.usedAt) ? Number(row.usedAt) : null,
      });
    }
  }
}

/**
 * A redirect a browser may be sent to.
 *
 * `http://127.0.0.1:<port>/…` is how every local client receives a code, and
 * refusing it would refuse the ordinary case. Anything else must be https —
 * an authorization code on a cleartext hop is one anybody on the path can read,
 * which is SEC-NET-1 in another costume.
 *
 * @param {string} uri
 */
export function isSafeRedirect(uri) {
  let url;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') return url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
  // A custom scheme, which is how a desktop app receives one. No host to
  // reason about, so the shape of the scheme is the only check there can be.
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) && !NEVER_NAVIGATE.has(url.protocol);
}

/**
 * Schemes this must never hand to a browser.
 *
 * THE CODE IS DELIVERED BY NAVIGATING TO THE REDIRECT — authorize-page.js sets
 * `location.href` to it. So a `javascript:` or `vbscript:` redirect_uri does not
 * redirect anywhere: it RUNS, in the coordinator's own origin, on a page that
 * has just handled somebody's ID token. Registration is open by design, so
 * anybody can put one there.
 *
 * This started as two exclusions, `javascript:` and `data:`, which is the shape
 * CodeQL calls an incomplete scheme check and it was right to: the set was
 * chosen by what came to mind. It is now every scheme a browser executes or that
 * addresses local content.
 *
 * A DENYLIST IS THE WEAKER SHAPE and it is deliberate. The strong rule is
 * RFC 8252 §7.1 — a private-use scheme must be reverse-DNS, `com.example.app:`
 * — and every scheme here fails a dot test, so it would be a clean allowlist.
 * It also refuses `vscode://` and `cursor://`, which are real clients that
 * register real single-label schemes. Refusing them to satisfy a rule they were
 * never going to follow trades a working integration for a tidier check.
 */
const NEVER_NAVIGATE = new Set([
  'javascript:',
  'vbscript:',
  'data:',
  'blob:',
  'file:',
  'filesystem:',
  'about:',
  'view-source:',
]);

/**
 * The PKCE challenge for a verifier: base64url(SHA-256(verifier)), unpadded.
 *
 * RFC 7636 is specific about the encoding, and hex — which is what this
 * repository's other hash helper returns — would never match a client's
 * challenge. The failure would look like a wrong verifier from both ends.
 *
 * @param {string} verifier
 */
export async function s256(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(verifier || '')));
  return base64url(new Uint8Array(digest));
}

/** @param {string} a @param {string} b */
function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** @param {Uint8Array} bytes */
function base64url(bytes) {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** @param {number} n */
function randomHex(n) {
  return [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
}
