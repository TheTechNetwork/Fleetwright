// The HTTPS entrypoint, at push.consultinc.group: for self-hosted
// coordinators and any other app's backend, each a sender. What it answers is
// relay.js; what it keeps is state.js; what it promises is TERMS.md. This
// file reads a request, to the size cap and no further, and hands relay.js
// the parsed body and who is asking.
//
//   POST   /v2/senders         { app, invite, key, domain? }   a registration begun, for an invited key
//   POST   /v2/senders/verify  { challenge, ts, proof }        and finished
//   DELETE /v2/senders/self                         signed    this sender, forgotten
//   POST   /v2/push            { app, scope?, items }  signed  deliver
//   GET    /v2/contract.json                                   the contract
//   GET    /v2/status                                          public counts
//
//   v1, until each app's v1Until (CONTRACT.md, "v1"):
//   POST   /v1/senders         { app }                   refused unless the app is `open`, and none is
//   DELETE /v1/senders/self                              this sender, forgotten
//   POST   /v1/push            { app, scope?, items }    deliver
//   GET    /v1/contract.json                             the contract
//   POST   /v1/import          temporary; for an hour after the import run opens it
//
// A v2 SENDER SIGNS EVERY REQUEST, and holds no secret:
//
//   Authorization: Signed <sender>.<ts>.<nonce>.<signature>
//
// over the method, the path, this relay's host, the time, a nonce and the
// SHA-256 of the exact body bytes read here (`signedCaller`). So a v2 path
// takes no query string: the signed path is the whole target.
//
// The binding entrypoint, for a Worker on the same account, is sender.js, and
// the Durable Object behind both is RelayState. Both are exported from here
// because wrangler finds a script's classes on its main module.
//
// Adapted from Fleetwright's worker/src/relay.js and the request handling of
// src/fleet/relay/relay.js (`readBytes`, `tooBig`).

import contract from '../contract/v1.json' with { type: 'json' };
import contractV2 from '../contract/v2.json' with { type: 'json' };
import { MAX_BODY } from './limits.js';
import { beginSender, forgetSender, importOpen, importSenders, push, refuse, registerSender, status, tooBig, unauthorised, verifySender } from './relay.js';
import { relaySigningInput, sha256Hex } from './signing.js';
import { SECRET_RE, SENDER_RE } from './state.js';

export { RelayState } from './state.js';
export { Sender } from './sender.js';

/** @type {Record<string, string[]>} the methods each path answers */
const ROUTES = {
  '/v1/senders': ['POST'],
  '/v1/senders/self': ['DELETE'],
  '/v1/push': ['POST'],
  '/v1/contract.json': ['GET'],
  '/v1/import': ['POST'],
  '/v2/senders': ['POST'],
  '/v2/senders/verify': ['POST'],
  '/v2/senders/self': ['DELETE'],
  '/v2/push': ['POST'],
  '/v2/contract.json': ['GET'],
  '/v2/status': ['GET'],
};

/** `Signed <sender>.<ts>.<nonce>.<signature>`; base64url has no dot, so the parts cannot run together. */
const SIGNED_RE = /^Signed ([A-Za-z0-9_-]{22})\.(0|[1-9][0-9]{0,15})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{86})$/;

export default {
  /** @param {Request} request @param {any} env @param {{ waitUntil?: (p: Promise<unknown>) => void }} [ctx] @returns {Promise<Response>} */
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const methods = Object.hasOwn(ROUTES, path) ? ROUTES[path] : null;
    // The import route does not exist unless it is open (relay.js, importOpen).
    if (!methods || (path === '/v1/import' && !importOpen(env))) return answer(refuse(404, 'not_found', 'Not a path this relay answers.'));
    if (!methods.includes(request.method)) return answer(refuse(405, 'method_not_allowed', `${path} answers ${methods.join(' and ')}.`), { allow: methods.join(', ') });
    if (path.startsWith('/v2/') && (url.search !== '' || request.url.includes('?'))) {
      return answer(refuse(400, 'invalid_request', 'A v2 path takes no query string: what a sender signs is the path, and it is the whole target.'));
    }
    if (path === '/v1/contract.json' || path === '/v2/contract.json') {
      return new Response(JSON.stringify(path === '/v1/contract.json' ? contract : contractV2), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=300' } });
    }
    try {
      // READ HERE, to the cap and no further, before anybody is authorised
      // and before the one object every sender shares is asked anything.
      const bytes = await readBytes(request);
      if (bytes === undefined) return answer(tooBig());
      const body = request.method === 'POST' ? parseJson(new TextDecoder().decode(bytes)) : null;
      if (request.method === 'POST' && body === undefined) return answer(refuse(400, 'invalid_json', 'The body is not JSON.'));
      const deps = { state: env.RELAY.get(env.RELAY.idFromName('relay')), env };
      const authorization = request.headers.get('authorization') ?? '';
      if (path.startsWith('/v2/')) {
        if (path === '/v2/status') return await cachedStatus(url, deps, ctx);
        if (path === '/v2/senders') return answer(await beginSender(body, deps));
        if (path === '/v2/senders/verify') return answer(await verifySender(body, url.host, deps));
        // NO SECRET PATH IN v2. A bearer here is a v1 sender at the wrong
        // door, told so, and never looked up.
        if (/^Bearer\b/i.test(authorization)) {
          return answer(refuse(401, 'unauthorised', 'v2 senders sign every request (Authorization: Signed <sender>.<ts>.<nonce>.<signature>); there is no secret in v2.'));
        }
        const caller = await signedCaller(authorization, request.method, path, url.host, bytes);
        if (!caller) return answer(refuse(401, 'unauthorised', 'A v2 request carries Authorization: Signed <sender>.<ts>.<nonce>.<signature>.'));
        if (path === '/v2/senders/self') return answer(await forgetSender(caller, deps));
        return answer(await push(caller, body, deps));
      }
      const bearer = /^Bearer (\S+)$/.exec(authorization)?.[1] ?? '';
      if (path === '/v1/senders') return answer(await registerSender(body, deps));
      if (path === '/v1/import') return answer(await importSenders(bearer, body, deps));
      const caller = senderOf(bearer);
      if (!caller) return answer(unauthorised());
      if (path === '/v1/senders/self') return answer(await forgetSender(caller, deps));
      return answer(await push(caller, body, deps));
    } catch {
      // NOTHING ABOUT THE REQUEST IN THE LOG, including what went wrong with
      // it: an error's message can quote what it failed on.
      console.warn(`relay: ${request.method} ${path} failed`);
      return answer(refuse(500, 'failed', 'The relay could not do that. Nothing was kept.'));
    }
  },
};

/**
 * `<sender>.<secret>` from the bearer, or null when it is not shaped like
 * one. Checked here, so a bearer that could never match is refused without
 * a call to the object every sender shares; the object checks the secret
 * against its hash.
 *
 * @param {string} bearer @returns {import('./relay.js').Caller|null}
 */
function senderOf(bearer) {
  const dot = bearer.indexOf('.');
  const sender = bearer.slice(0, dot);
  const secret = bearer.slice(dot + 1);
  if (dot < 1 || !SENDER_RE.test(sender) || !SECRET_RE.test(secret)) return null;
  return { kind: 'secret', sender, secret };
}

/**
 * The v2 caller from a `Signed` header, with the exact text its signature
 * has to cover, or null when the header is not shaped like one. Built here,
 * from what this request is: its method, its path, this relay's host as it
 * was asked (so a signature for another deployment does not replay on this
 * one), and the SHA-256 of the bytes actually read, not of JSON written
 * again. The shared object checks the signature against the sender's key
 * (state.js, `admit`).
 *
 * @param {string} header @param {string} method @param {string} path @param {string} host @param {Uint8Array} bytes
 * @returns {Promise<import('./state.js').Signed|null>}
 */
async function signedCaller(header, method, path, host, bytes) {
  const m = SIGNED_RE.exec(header);
  if (!m) return null;
  const [, sender, ts, nonce, signature] = m;
  const fields = { body: await sha256Hex(bytes), host: host.toLowerCase(), method: method.toUpperCase(), nonce, path, sender, ts: Number(ts) };
  return { kind: 'signed', sender, ts: Number(ts), nonce, signature, text: relaySigningInput('request', fields) };
}

/**
 * `GET /v2/status`, from this colo's cache for its minute. Anybody may ask,
 * signed in or not, and the counts move once an hour, so asking the one
 * object every sender shares for each of a stranger's requests would let
 * anybody keep it busy for nothing. The reply says `max-age=60` and the Cache
 * API keeps it that long. Where there is no cache (a test under Node) every
 * request is answered fresh.
 *
 * @param {URL} url @param {import('./relay.js').Deps} deps @param {{ waitUntil?: (p: Promise<unknown>) => void }} [ctx]
 * @returns {Promise<Response>}
 */
async function cachedStatus(url, deps, ctx) {
  const cache = /** @type {any} */ (globalThis).caches?.default;
  // The key is the path alone, whatever headers the request came with.
  const key = new Request(`${url.origin}/v2/status`);
  const hit = cache ? await cache.match(key).catch(() => undefined) : undefined;
  if (hit) return hit;
  const res = answer(await status(deps));
  if (cache && res.status === 200) {
    const put = cache.put(key, res.clone()).catch(() => {});
    if (ctx?.waitUntil) ctx.waitUntil(put);
    else await put;
  }
  return res;
}

/** @param {import('./relay.js').Reply} reply @param {Record<string, string>} [extra] */
function answer(reply, extra = {}) {
  return new Response(JSON.stringify(reply.body), {
    status: reply.status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...reply.headers, ...extra },
  });
}

/** The body, parsed; null for none; undefined for not JSON. @param {string} text */
function parseJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The body's bytes, or undefined for more than MAX_BODY of them.
 *
 * READ NO FURTHER THAN THE CAP. This runs before anybody is authorised, so a
 * body read whole and measured afterwards is memory any stranger can spend.
 * A declared length over the cap is refused unread; anything else is read
 * until it ends or passes the cap, counted in bytes, not UTF-16 units.
 *
 * @param {Request} request @returns {Promise<Uint8Array|undefined>}
 */
export async function readBytes(request) {
  if (Number(request.headers.get('content-length')) > MAX_BODY) return undefined;
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  return bytes;
}
