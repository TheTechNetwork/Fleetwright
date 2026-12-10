// The HTTPS entrypoint, at push.consultinc.group: for self-hosted
// coordinators and any other app's backend, each a sender holding a secret.
// What it answers is relay.js; what it keeps is state.js; what it promises is
// TERMS.md. This file reads a request, to the size cap and no further, and
// hands relay.js the parsed body and who is asking.
//
//   POST   /v1/senders         { app }                   a new sender
//   DELETE /v1/senders/self                              this sender, forgotten
//   POST   /v1/push            { app, scope?, items }    deliver
//   GET    /v1/contract.json                             the contract
//   POST   /v1/import          temporary; for an hour after the import run opens it
//
// The binding entrypoint, for a Worker on the same account, is sender.js, and
// the Durable Object behind both is RelayState. Both are exported from here
// because wrangler finds a script's classes on its main module.
//
// Adapted from Fleetwright's worker/src/relay.js and the request handling of
// src/fleet/relay/relay.js (`readBytes`, `tooBig`).

import contract from '../contract/v1.json' with { type: 'json' };
import { MAX_BODY } from './limits.js';
import { forgetSender, importOpen, importSenders, push, refuse, registerSender, tooBig, unauthorised } from './relay.js';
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
};

export default {
  /** @param {Request} request @param {any} env @returns {Promise<Response>} */
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    const methods = Object.hasOwn(ROUTES, path) ? ROUTES[path] : null;
    // The import route does not exist unless it is open (relay.js, importOpen).
    if (!methods || (path === '/v1/import' && !importOpen(env))) return answer(refuse(404, 'not_found', 'Not a path this relay answers.'));
    if (!methods.includes(request.method)) return answer(refuse(405, 'method_not_allowed', `${path} answers ${methods.join(' and ')}.`), { allow: methods.join(', ') });
    if (path === '/v1/contract.json') {
      return new Response(JSON.stringify(contract), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=300' } });
    }
    try {
      // READ HERE, to the cap and no further, before anybody is authorised
      // and before the one object every sender shares is asked anything.
      const bytes = await readBytes(request);
      if (bytes === undefined) return answer(tooBig());
      const body = request.method === 'POST' ? parseJson(new TextDecoder().decode(bytes)) : null;
      if (request.method === 'POST' && body === undefined) return answer(refuse(400, 'invalid_json', 'The body is not JSON.'));
      const deps = { state: env.RELAY.get(env.RELAY.idFromName('relay')), env };
      const bearer = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';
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
