// This coordinator as a push-apn-relay sender: its key, its registration, and
// the two pages the relay and the relay's owner read (CONTRACT-T §16.6).
//
// A COORDINATOR THAT IS NOT OURS sends through the relay over HTTPS, and since
// contract v2 it does so as a KEY, not as a secret. The steps, and what the
// self-hoster sees at each:
//
//   1. NO KEY YET. Push is on, there is no binding and no credentials of its
//      own, and nothing is stored: the coordinator makes a P-256 key pair and
//      keeps it in its Durable Object, one row, `pushRelay`. Every start that
//      is not registered says, once, at info:
//
//        push: this coordinator's relay key is <key>. Ask the relay's owner
//        for an invite for it and for <host>, then set
//        FLEETWRIGHT_PUSH_RELAY_INVITE (docs/push.md).
//
//      and https://<host>/.well-known/push-apn-relay shows the public half,
//      so a browser is all the self-hoster needs to send it to the owner.
//
//   2. THE OWNER MINTS AN INVITE for that key and host, in GitHub Actions, and
//      the self-hoster sets FLEETWRIGHT_PUSH_RELAY_INVITE and deploys.
//
//   3. REGISTRATION, by itself, on the first notification after a start, on a
//      test notification, and from the object's alarm at most every ten
//      minutes while an invite is set and no sender is stored. Never in the
//      way of a notification: one sent meanwhile goes on v1 if this
//      coordinator still has a v1 sender, and is logged otherwise.
//
//        POST /v2/senders { app, invite, key, domain }  → a challenge, kept
//        the relay fetches /.well-known/push-apn-relay/<challenge>, answered
//          here from the row while the challenge is current
//        POST /v2/senders/verify { challenge, ts, proof } → the sender id
//
//      Each refusal is kept as `lastError` ({ code, reason?, text, at }), said
//      at warn when it changes, and carried by the test notification's answer,
//      so a person holding a phone can see why without reading a log.
//
//   4. REGISTERED: `push: registered with push-apn-relay as sender <id>, for
//      <host>`. A v1 sender this coordinator still holds is forgotten by the
//      relay, once, so the count the owner retires v1 by goes down. From the
//      next notification every request is signed (client.js, signRequest).
//
// WHAT STARTS OVER. A relay that answers a signed call with 401 `unauthorised`
// has forgotten the sender (180 days unused): the sender is cleared, the key
// kept, and the log asks for a new invite for the same key. `revoked` is the
// owner's word against the key itself, so that one asks for a new key, made
// by setting FLEETWRIGHT_PUSH_RELAY_RESET for one deploy: it is read once per
// value, so leaving it set does not make a new key at every start.
//
// THE PRIVATE KEY NEVER LEAVES THE ROW. Nothing here that answers a request
// returns it: the public page is the key and its kid, the challenge page is
// the challenge and the key, and the test notification's answer is whether
// this is registered and the last refusal.
//
// PORTABLE AND PURE. Storage and fetch are handed in, so the same code runs in
// the Worker's Durable Object and in tests, which never touch the network.

import { canonicalJson, fingerprint, generateKeyPair } from '../crypto.js';
import { PUSH_RELAY_APP, PUSH_RELAY_V1_UNTIL, inviteFields, publicOf, registerProof, signRequest } from './client.js';

/** The page the relay's owner reads the key from, and the relay the challenge's answer: `GET` only. */
export const RELAY_PAGE_RE = /^\/\.well-known\/push-apn-relay(\/[A-Za-z0-9_-]{43})?$/;

/** The alarm tries a registration at most this often. */
export const REGISTER_EVERY_MS = 10 * 60_000;

/**
 * The most of a refusal's text the row keeps. The relay's own sentences are a
 * line or two; this is the bound on the one row this file writes, which
 * otherwise holds a key, an id and a challenge of fixed size.
 */
export const MAX_ERROR_TEXT = 300;

/** One call to the relay may take this long, its domain check included. */
const CALL_TIMEOUT_MS = 15_000;

/**
 * Refusals that the same invite will meet again however often it is tried,
 * so it is not tried again until FLEETWRIGHT_PUSH_RELAY_INVITE changes. A
 * domain check that failed is not one of them: the route can be fixed and the
 * pending registration retried while its challenge is current.
 */
const FINAL = new Set([
  'invite_invalid', 'invite_expired', 'invite_wrong_app', 'invite_wrong_key', 'invite_wrong_domain',
  'invite_used', 'registration_closed', 'unknown_app', 'revoked', 'invalid_request',
]);

/** Refusals after which the relay still holds the pending registration, so the same challenge is verified again. */
const PENDING_KEPT = new Set(['domain_check_failed', 'unreachable', 'stale', 'failed', 'limited']);

/**
 * @typedef {object} RelayRow  the `pushRelay` row
 * @property {1} v
 * @property {import('node:crypto').webcrypto.JsonWebKey} privateJwk
 * @property {string} key  the public half, 87 characters
 * @property {string} kid
 * @property {number} made
 * @property {string} [sender]  the relay's id for this key, once registered
 * @property {{ value: string, expiresAt: number }} [challenge]  a registration the relay is waiting to verify
 * @property {{ code: string, reason?: string, text: string, at: number }} [lastError]
 * @property {string} [spent]  the nonce of an invite that registered, or that the relay refused for good
 * @property {number} [triedAt]
 * @property {string} [reset]  the FLEETWRIGHT_PUSH_RELAY_RESET value this key was made for
 */

/**
 * @typedef {object} RelaySigner  what push.js signs a v2 request with
 * @property {string} sender
 * @property {(method: string, path: string, bodyBytes: Uint8Array) => Promise<string>} sign  the Authorization header
 * @property {(code: string) => Promise<void>} refused  a signed call answered 401, with the relay's code
 */

/**
 * @param {object} deps
 * @param {string} deps.url  push-apn-relay's base, `https://push.consultinc.group`
 * @param {string|null} deps.invite  FLEETWRIGHT_PUSH_RELAY_INVITE
 * @param {import('./client.js').V1Door|null} [deps.v1]  a v1 sender still held, used until registered or v1Until
 * @param {() => string|null} [deps.host]  the host this coordinator is served on, when it knows
 * @param {string} [deps.reset]  FLEETWRIGHT_PUSH_RELAY_RESET
 * @param {{ read: () => Promise<RelayRow|null|undefined>, write: (row: RelayRow) => Promise<void> }} deps.store
 * @param {typeof fetch} deps.fetchImpl
 * @param {() => number} [deps.now]
 * @param {{ info: Function, warn: Function }} [deps.logger]
 * @param {(p: Promise<unknown>) => void} [deps.defer]  keeps a registration started by a notification alive past its request
 */
export function relayRegistrar({ url, invite, v1 = null, host = () => null, reset = '', store, fetchImpl, now = () => Date.now(), logger, defer }) {
  const log = logger || { info() {}, warn() {} };
  const relayHost = new URL(url).host.toLowerCase();
  /** @type {RelayRow|null|undefined} */
  let cache;
  /** @type {Promise<RelayRow>|null} */
  let keying = null;
  /** @type {Promise<void>|null} */
  let running = null;
  let announced = false;
  let sendTried = false;

  async function load() {
    if (cache === undefined) cache = (await store.read()) ?? null;
    return cache;
  }

  /** @param {RelayRow} row */
  async function save(row) {
    cache = row;
    await store.write(row);
  }

  /** The row, made first when there is none, or when a reset asks for a new key. */
  function ensureKey() {
    keying ??= (async () => {
      let row = await load();
      if (row && reset && row.reset !== reset) {
        if (row.sender) await forgetSigned(row);
        row = null;
      }
      if (!row) {
        const { publicJwk, privateJwk } = await generateKeyPair();
        row = { v: 1, privateJwk, key: publicOf(publicJwk), kid: await fingerprint(publicJwk), made: now(), ...(reset ? { reset } : {}) };
        await save(row);
      }
      return row;
    })().finally(() => { keying = null; });
    return keying.then((row) => {
      if (!announced && !row.sender) {
        announced = true;
        log.info(`push: this coordinator's relay key is ${row.key}. Ask the relay's owner for an invite for it and for ${host() || "this coordinator's host"}, then set FLEETWRIGHT_PUSH_RELAY_INVITE (docs/push.md).`);
      }
      return row;
    });
  }

  /**
   * One call to the relay, and what it answered. Never throws: a relay that
   * cannot be reached is a refusal like any other, kept and said.
   *
   * @param {string} method @param {string} path @param {unknown} body @param {string} [authorization]
   * @returns {Promise<{ status: number, body: any, error?: string }>}
   */
  async function call(method, path, body, authorization) {
    try {
      const res = await fetchImpl(`${url}${path}`, {
        method,
        headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(authorization ? { authorization } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    } catch (err) {
      return { status: 0, body: null, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** @param {{ status: number, body: any, error?: string }} answer */
  function refusalOf(answer) {
    const e = answer.body?.error;
    return {
      code: typeof e?.code === 'string' ? e.code : answer.status ? `http_${answer.status}` : 'unreachable',
      ...(typeof e?.reason === 'string' ? { reason: e.reason } : {}),
      text: String(e?.text ?? answer.error ?? `The relay answered ${answer.status}.`),
    };
  }

  /**
   * A refusal kept and, when it is news, said.
   *
   * @param {{ code: string, reason?: string, text: string }} refusal
   * @param {{ spent?: string, keepChallenge?: boolean }} [opts]
   */
  async function fail(refusal, { spent, keepChallenge = false } = {}) {
    const row = /** @type {RelayRow} */ (await load());
    const lastError = { ...refusal, text: refusal.text.slice(0, MAX_ERROR_TEXT), at: now() };
    const was = row.lastError;
    const { challenge, ...rest } = row;
    await save({ ...rest, ...(keepChallenge && challenge ? { challenge } : {}), lastError, ...(spent ? { spent } : {}) });
    if (was?.code !== lastError.code || was?.reason !== lastError.reason || was?.text !== lastError.text) {
      log.warn(`push: not registered with push-apn-relay (${lastError.code}${lastError.reason ? `, ${lastError.reason}` : ''}): ${lastError.text}`);
    }
  }

  /** @param {'send'|'test'|'alarm'} reason */
  async function register(reason) {
    const row = await ensureKey();
    if (row.sender || !invite) return;
    if (reason === 'alarm' && row.triedAt !== undefined && now() - row.triedAt < REGISTER_EVERY_MS) return;
    const fields = inviteFields(invite);
    if (!fields || typeof fields.nonce !== 'string') {
      return fail({ code: 'invite_unreadable', text: "FLEETWRIGHT_PUSH_RELAY_INVITE is not an invite. It is invite1.<payload>.<signature>, exactly as the owner's mint printed it." });
    }
    // SAID ALREADY: this invite registered, or the relay refused it for good.
    if (row.spent === fields.nonce) return;
    // THE COORDINATOR'S OWN CHECKS, before the relay is asked anything: an
    // invite for another key or another host would be refused, and saying
    // which here is more use than the relay's code.
    if (fields.key !== row.key) {
      return fail({ code: 'invite_wrong_key', text: `The invite is for another key. This coordinator's key is ${row.key}, shown at /.well-known/push-apn-relay: ask for an invite for that one.` });
    }
    const here = host();
    const domain = typeof fields.domain === 'string' ? fields.domain : undefined;
    if (domain !== undefined && here && domain !== here) {
      return fail({ code: 'invite_wrong_domain', text: `The invite is for ${domain}, and this coordinator is served on ${here} (FLEETWRIGHT_PUBLIC_ORIGIN). Ask for an invite for ${here}.` });
    }
    await save({ ...row, triedAt: now() });

    let challenge = row.challenge && now() < row.challenge.expiresAt ? row.challenge : null;
    if (!challenge) {
      const begun = await call('POST', '/v2/senders', { app: PUSH_RELAY_APP, invite, key: row.key, ...(domain !== undefined ? { domain } : {}) });
      const c = begun.body?.challenge;
      if (begun.status !== 202 || typeof c !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(c) || !Number.isSafeInteger(begun.body?.expiresAt)) {
        const refusal = refusalOf(begun);
        return fail(refusal, FINAL.has(refusal.code) ? { spent: fields.nonce } : {});
      }
      // KEPT BEFORE THE NEXT CALL, which is the one that makes the relay
      // fetch the challenge page: it is answered from this row.
      challenge = { value: c, expiresAt: begun.body.expiresAt };
      await save({ .../** @type {RelayRow} */ (await load()), challenge });
    }

    const ts = now();
    const proof = await registerProof({ app: PUSH_RELAY_APP, challenge: challenge.value, domain, host: relayHost, invite: fields.nonce, key: row.key, ts }, row.privateJwk);
    const done = await call('POST', '/v2/senders/verify', { challenge: challenge.value, ts, proof });
    const sender = done.body?.sender;
    if (done.status !== 201 || typeof sender !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(sender)) {
      const refusal = refusalOf(done);
      return fail(refusal, { keepChallenge: PENDING_KEPT.has(refusal.code) || refusal.code.startsWith('http_5'), ...(FINAL.has(refusal.code) ? { spent: fields.nonce } : {}) });
    }
    const { challenge: _c, lastError: _e, ...rest } = /** @type {RelayRow} */ (await load());
    await save({ ...rest, sender, spent: fields.nonce });
    log.info(`push: registered with push-apn-relay as sender ${sender}, for ${domain ?? here ?? 'this coordinator'}`);
    if (v1) await forgetV1(v1);
  }

  /**
   * The v1 sender forgotten by the relay, once, when v2 registration
   * completes: it is no longer used, and the count of v1 senders is how the
   * owner knows when v1 can close. Asked of push-apn-relay itself, which holds
   * every v1 sender, the old relay's imported ones included.
   *
   * @param {import('./client.js').V1Door} door
   */
  async function forgetV1(door) {
    const answer = await call('DELETE', '/v1/senders/self', undefined, `Bearer ${door.sender}.${door.secret}`);
    if (answer.status === 200 && answer.body?.ok === true) log.info(`push: the relay has forgotten the v1 sender ${door.sender}; FLEETWRIGHT_PUSH_RELAY_SENDER and _SECRET can be deleted`);
    else log.warn(`push: the relay did not forget the v1 sender ${door.sender} (${refusalOf(answer).code}); it is no longer used either way`);
  }

  /**
   * The sender forgotten by the relay, signed with the key it was registered
   * with, before a reset replaces that key.
   *
   * @param {RelayRow} row
   */
  async function forgetSigned(row) {
    const sender = /** @type {string} */ (row.sender);
    const bytes = new Uint8Array(0);
    const authorization = await signRequest({ privateJwk: row.privateJwk, sender, method: 'DELETE', path: '/v2/senders/self', host: relayHost, bodyBytes: bytes, ts: now() });
    const answer = await call('DELETE', '/v2/senders/self', undefined, authorization);
    if (answer.status === 200) log.info(`push: FLEETWRIGHT_PUSH_RELAY_RESET: the relay has forgotten sender ${sender}, and this coordinator makes a new key`);
    else log.warn(`push: FLEETWRIGHT_PUSH_RELAY_RESET: the relay did not forget sender ${sender} (${refusalOf(answer).code}); this coordinator makes a new key all the same`);
  }

  /**
   * A signed call answered 401. `unauthorised` is a relay that no longer
   * knows the sender, and `revoked` an owner who refused its key; either way
   * the sender is cleared and the key kept. A request that was `stale` or
   * `replayed` is this request's fault, not the sender's, and changes nothing.
   *
   * @param {string} sender @param {string} code
   */
  async function refused(sender, code) {
    if (code !== 'unauthorised' && code !== 'revoked') return;
    const row = await load();
    if (!row || row.sender !== sender) return;
    const { sender: _s, ...rest } = row;
    const text = code === 'revoked'
      ? `The relay's owner revoked this coordinator's key. Set FLEETWRIGHT_PUSH_RELAY_RESET=1 for one deploy to make a new one, then ask for an invite for it.`
      : `The relay no longer knows sender ${sender}. Ask the relay's owner for a new invite for the same key, ${row.key}, and set FLEETWRIGHT_PUSH_RELAY_INVITE to it.`;
    await save({ ...rest, lastError: { code, text, at: now() } });
    log.warn(`push: ${text}`);
  }

  return {
    /** The fetch and the clock every call to the relay goes through, notifications included. */
    fetchImpl,
    now,

    ensureKey: async () => {
      await ensureKey();
    },

    /**
     * Try to register, unless that is pointless now. Never throws.
     *
     * `send` is a notification going out, and tries once per start; `test` is
     * a person asking, and always tries; `alarm` tries at most every
     * REGISTER_EVERY_MS. Concurrent asks share one attempt.
     *
     * @param {'send'|'test'|'alarm'} reason
     */
    attempt(reason) {
      if (reason === 'send') {
        if (sendTried) return Promise.resolve();
        sendTried = true;
      }
      running ??= register(reason)
        .catch((err) => log.warn(`push: registering with push-apn-relay failed: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => { running = null; });
      if (reason === 'send') defer?.(running);
      return running;
    },

    /** Whether an invite is set and nothing is registered yet, so the alarm has work. */
    async waiting() {
      return Boolean(invite) && !(await load())?.sender;
    },

    /**
     * Where a notification goes now: v2 signed when registered, the v1 sender
     * until v1Until, or nowhere.
     *
     * @returns {Promise<{ url: string, signer: RelaySigner }|import('./client.js').V1Door|null>}
     */
    async door() {
      const row = await load();
      if (row?.sender) {
        const sender = row.sender;
        const privateJwk = row.privateJwk;
        return {
          url,
          signer: {
            sender,
            sign: (method, path, bodyBytes) => signRequest({ privateJwk, sender, method, path, host: relayHost, bodyBytes, ts: now() }),
            refused: (code) => refused(sender, code),
          },
        };
      }
      return v1 && now() < PUSH_RELAY_V1_UNTIL ? v1 : null;
    },

    /** `GET /.well-known/push-apn-relay`: the public key and its kid, as canonical JSON. */
    async publicDocument() {
      const row = await ensureKey();
      return canonicalJson({ app: PUSH_RELAY_APP, key: row.key, kid: row.kid, v: 1 });
    },

    /**
     * `GET /.well-known/push-apn-relay/<challenge>`: exactly canonical
     * `{ challenge, key, v: 1 }` while that challenge is the current one, and
     * null for any other, or for it after it expires.
     *
     * @param {string} challenge
     */
    async answerChallenge(challenge) {
      const row = await load();
      const current = row?.challenge;
      if (!row || !current || current.value !== challenge || now() >= current.expiresAt) return null;
      return canonicalJson({ challenge, key: row.key, v: 1 });
    },

    /** For the test notification's answer: registered or not, and the last refusal. */
    async status() {
      const row = await load();
      return { registered: Boolean(row?.sender), lastError: row?.lastError ?? null };
    },
  };
}

/** @typedef {ReturnType<typeof relayRegistrar>} RelayRegistrar */
