// push-apn-relay as its contracts describe it, for the coordinator's tests: v2
// registration and signed requests, and v1's push and forget, answering only
// what push-relay/contract/v1.json and v2.json allow it to.
//
// NOT THE RELAY. The coordinator never imports push-relay/ (it deploys apart
// and moves out), so this is an independent reading of the contract that
// checks what the coordinator sends with the coordinator's own key: an
// invite's signature against the owner key, a proof against the key it
// registers, a request's signature against the key the sender registered and
// the digest of the bytes that arrived. The domain check fetches the
// coordinator's challenge page through `coordinator`, which a test points at
// the registrar or at the Durable Object.
//
// Every request body is validated against its contract before anything else,
// and every answer against the reply schema of its status, so a test that
// passes has held both sides to the published words.

import { readFileSync } from 'node:fs';

import { canonicalJson, sign, verify } from '../../src/fleet/crypto.js';
import { toBase64Url, fromBase64 } from '../../src/fleet/push-crypto.js';
import { violations } from './json-schema.js';

export const CONTRACT_V1 = JSON.parse(readFileSync(new URL('../../push-relay/contract/v1.json', import.meta.url), 'utf8'));
export const CONTRACT_V2 = JSON.parse(readFileSync(new URL('../../push-relay/contract/v2.json', import.meta.url), 'utf8'));

/** The shared signing fixture: fixed test keys, published, that sign nothing real. */
export const SIGNING = JSON.parse(readFileSync(new URL('../fixtures/push-apn-relay/v2/signing.json', import.meta.url), 'utf8')).signing;

const SIGNED_RE = /^Signed ([A-Za-z0-9_-]{22})\.(0|[1-9][0-9]{0,15})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{86})$/;

/** A key's public JWK from its 87-character form. @param {string} key87 */
export function jwkOf(key87) {
  const raw = fromBase64(key87);
  return { kty: 'EC', crv: 'P-256', x: toBase64Url(raw.subarray(1, 33)), y: toBase64Url(raw.subarray(33)) };
}

/**
 * An invite as the owner's mint makes one, signed with the fixture's owner key.
 *
 * @param {{ key: string, domain?: string, app?: string, issuedAt: number, expires?: number, nonce?: string }} fields
 */
export async function mintInvite({ key, domain, app = 'fleetwright', issuedAt, expires = issuedAt + 7 * 86_400_000, nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(16))) }) {
  const payload = canonicalJson({ v: 1, app, domain, key, kid: SIGNING.keys.owner.kid, nonce, issuedAt, expires });
  const signature = await sign(SIGNING.keys.owner.privateJwk, `push-apn-relay/v1/invite\n${payload}`);
  return `invite1.${toBase64Url(new TextEncoder().encode(payload))}.${signature}`;
}

/** @param {Uint8Array} bytes */
async function sha256Hex(bytes) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', /** @type {BufferSource} */ (bytes)))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * @param {object} opts
 * @param {(url: string) => Promise<Response>} [opts.coordinator]  how the domain check reaches the coordinator
 * @param {() => number} [opts.now]
 * @param {string} [opts.host]  the relay's own host, as the coordinator asks it
 */
export function fakeRelay({ coordinator, now = () => Date.now(), host = 'push.consultinc.group' } = {}) {
  /** @type {Map<string, { app: string, key: string, domain?: string, invite: string, expires: number, done?: string }>} */
  const pending = new Map();
  /** @type {Map<string, string>} sender → key */
  const senders = new Map();
  /** @type {Map<string, string>} v1 sender → secret */
  const v1 = new Map();
  /** @type {Set<string>} */
  const used = new Set();
  /** @type {Set<string>} */
  const nonces = new Set();
  /** @type {any[]} */
  const requests = [];
  const relay = {
    pending, senders, v1, used, requests,
    /** Invites off, as a relay deployed without its owner's key. */
    invitesOff: false,
    /** When the next challenge expires; ten minutes from now unless a test says otherwise. */
    expiresIn: 10 * 60_000,
    fetch: /** @type {typeof fetch} */ (/** @type {any} */ (handle)),
  };

  /**
   * @param {string} path @param {string} method @param {number} status @param {any} body
   */
  function answer(path, method, status, body) {
    const contract = path.startsWith('/v2/') ? CONTRACT_V2 : CONTRACT_V1;
    let reply = contract.paths[path]?.[method.toLowerCase()]?.responses?.[String(status)];
    if (reply?.$ref) reply = String(reply.$ref).replace(/^#\//, '').split('/').reduce((/** @type {any} */ at, k) => at?.[k], contract);
    const schema = reply?.content?.['application/json']?.schema;
    if (!schema) throw new Error(`the fake relay answered ${method} ${path} with ${status}, which the contract does not list`);
    const broken = violations(contract, schema, body);
    if (broken.length) throw new Error(`the fake relay's ${status} to ${method} ${path} is not what the contract allows: ${broken.join('; ')}`);
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }
  const refuse = (/** @type {string} */ path, /** @type {string} */ method, /** @type {number} */ status, /** @type {string} */ code, extra = {}) =>
    answer(path, method, status, { ok: false, error: { code, text: `refused: ${code}`, ...extra } });

  /**
   * The sender a signed request names, when its signature is that sender's
   * key's over this exact request; or the code the relay refuses it with, in
   * the contract's order: `unauthorised` for a header that does not parse,
   * `unknown_sender` for an id it has no sender for, `stale`, `unauthorised`
   * for a signature that is not the key's, and `replayed`.
   *
   * @param {string} authorization @param {string} method @param {string} path @param {Uint8Array} bytes
   * @returns {Promise<{ sender: string } | { code: string }>}
   */
  async function signedBy(authorization, method, path, bytes) {
    const m = SIGNED_RE.exec(authorization);
    if (!m) return { code: 'unauthorised' };
    const [, sender, ts, nonce, signature] = m;
    const key = senders.get(sender);
    if (!key) return { code: 'unknown_sender' };
    if (Math.abs(now() - Number(ts)) > 300_000) return { code: 'stale' };
    const text = `push-apn-relay/v1/request\n${canonicalJson({ body: await sha256Hex(bytes), host, method, nonce, path, sender, ts: Number(ts) })}`;
    if (!(await verify(jwkOf(key), signature, text))) return { code: 'unauthorised' };
    if (nonces.has(nonce)) return { code: 'replayed' };
    nonces.add(nonce);
    return { sender };
  }

  /**
   * One request, recorded with what it was answered.
   *
   * @param {string} input @param {RequestInit} [init]
   */
  async function handle(input, init = {}) {
    /** @type {any} */
    const entry = {};
    const res = await respond(entry, input, init);
    entry.response = { status: res.status, body: await res.clone().json() };
    return res;
  }

  /** @param {any} entry @param {string} input @param {RequestInit} init */
  async function respond(entry, input, init) {
    const url = new URL(String(input));
    const method = String(init.method || 'GET').toUpperCase();
    const path = url.pathname;
    const raw = init.body;
    const bytes = raw === undefined || raw === null ? new Uint8Array(0) : typeof raw === 'string' ? new TextEncoder().encode(raw) : new Uint8Array(/** @type {any} */ (raw));
    const headers = /** @type {Record<string, string>} */ (init.headers || {});
    const authorization = headers.authorization ?? '';
    const body = bytes.length ? JSON.parse(new TextDecoder().decode(bytes)) : undefined;
    Object.assign(entry, { method, path, url: String(input), headers: { ...headers }, bytes, body });
    requests.push(entry);
    if (url.host !== host) throw new Error(`the fake relay is ${host}, and was asked at ${url.host}`);

    // THE CONTRACT FIRST: a body it refuses is a request the relay would refuse.
    const contract = path.startsWith('/v2/') ? CONTRACT_V2 : CONTRACT_V1;
    const ref = contract.paths[path]?.[method.toLowerCase()]?.requestBody?.content?.['application/json']?.schema;
    if (ref) {
      const broken = violations(contract, ref, body);
      if (broken.length) return refuse(path, method, 400, 'invalid_request');
    }

    if (path === '/v2/senders' && method === 'POST') {
      if (relay.invitesOff) return refuse(path, method, 503, 'invites_not_configured');
      const [, p, s] = /^invite1\.([^.]+)\.(.+)$/.exec(body.invite) ?? [];
      const payloadText = new TextDecoder().decode(fromBase64(p));
      const invite = JSON.parse(payloadText);
      if (payloadText !== canonicalJson(invite) || !(await verify(jwkOf(SIGNING.keys.owner.public), s, `push-apn-relay/v1/invite\n${payloadText}`))) return refuse(path, method, 403, 'invite_invalid');
      if (!(invite.issuedAt <= now() + 300_000 && now() < invite.expires)) return refuse(path, method, 403, 'invite_expired');
      if (invite.app !== body.app) return refuse(path, method, 403, 'invite_wrong_app');
      if (invite.key !== body.key) return refuse(path, method, 403, 'invite_wrong_key');
      if (invite.domain === undefined || invite.domain !== body.domain) return refuse(path, method, 403, 'invite_wrong_domain');
      if (used.has(invite.nonce)) return refuse(path, method, 409, 'invite_used');
      const challenge = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
      const expires = now() + relay.expiresIn;
      pending.set(challenge, { app: body.app, key: body.key, domain: body.domain, invite: invite.nonce, expires });
      return answer(path, method, 202, { ok: true, challenge, expiresAt: expires });
    }

    if (path === '/v2/senders/verify' && method === 'POST') {
      const p = pending.get(body.challenge);
      if (!p || now() >= p.expires) return refuse(path, method, 404, 'challenge_unknown');
      if (Math.abs(now() - body.ts) > 300_000) return refuse(path, method, 401, 'stale');
      const text = `push-apn-relay/v1/register\n${canonicalJson({ app: p.app, challenge: body.challenge, domain: p.domain, host, invite: p.invite, key: p.key, ts: body.ts })}`;
      if (!(await verify(jwkOf(p.key), body.proof, text))) return refuse(path, method, 401, 'proof_invalid');
      // FINISHED ALREADY: the same answer again, nothing checked or made twice.
      if (p.done) return answer(path, method, 201, { ok: true, sender: p.done });
      // THE DOMAIN CHECK, as the relay makes it: the root of the host the
      // invite named, under this challenge, answered exactly.
      const page = await coordinator?.(`https://${p.domain}/.well-known/push-apn-relay/${body.challenge}`);
      const said = page ? await page.text() : '';
      if (!page || page.status !== 200) return refuse(path, method, 422, 'domain_check_failed', { reason: 'status' });
      if (said !== canonicalJson({ challenge: body.challenge, key: p.key, v: 1 })) return refuse(path, method, 422, 'domain_check_failed', { reason: 'mismatch' });
      if (used.has(p.invite)) return refuse(path, method, 409, 'invite_used');
      used.add(p.invite);
      const sender = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
      p.done = sender;
      senders.set(sender, p.key);
      return answer(path, method, 201, { ok: true, sender });
    }

    if (path === '/v2/push' || path === '/v2/senders/self') {
      if (/^Bearer\b/i.test(authorization)) return refuse(path, method, 401, 'unauthorised');
      const signed = await signedBy(authorization, method, path, bytes);
      if (!('sender' in signed)) return refuse(path, method, 401, signed.code);
      const { sender } = signed;
      if (path === '/v2/senders/self') {
        senders.delete(sender);
        return answer(path, method, 200, { ok: true, text: 'Forgotten.' });
      }
      return answer(path, method, 200, { ok: true, sent: body.items.length, dead: [] });
    }

    if (path === '/v1/push' || path === '/v1/senders/self') {
      const [, sender, secret] = /^Bearer ([^.]+)\.(.+)$/.exec(authorization) ?? [];
      if (!sender || v1.get(sender) !== secret) return refuse(path, method, 401, 'unauthorised');
      if (path === '/v1/senders/self') {
        v1.delete(sender);
        return answer(path, method, 200, { ok: true, text: 'Forgotten.' });
      }
      return answer(path, method, 200, { ok: true, sent: body.items.length, dead: [] });
    }
    return refuse(path, method, 404, 'not_found');
  }

  return relay;
}
