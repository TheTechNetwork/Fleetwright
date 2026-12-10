// The domain check: for an app whose senders are `invite+domain`, the relay
// asks the host the owner's invite names to show the key being registered,
// under a challenge only the relay knows, once, at registration
// (CONTRACT.md, "Registering a sender"). The same rules for a domain are used
// by scripts/invite.mjs before the owner signs one.
//
//   GET https://<domain>/.well-known/push-apn-relay/<challenge>
//   → 200, exactly canonical({ challenge, key, v: 1 })
//
// AT THE ORIGIN'S ROOT, because RFC 8615 reserves /.well-known/ for the
// origin's owner: somebody who controls only a path on a shared host cannot
// publish there on a host that is run properly. An invite names a host and
// never a path, so a sender cannot steer the check under a path it controls.
//
// WHAT THIS FETCHES, AND WHY THAT IS BOUNDED. Only a host the relay's owner
// signed into an invite, never one a stranger names. Not an address, not a
// name that only resolves inside somebody's network (`domainProblem`), and not
// a name whose DNS answers include a private address. Over HTTPS, with no
// redirect followed to any host, the same host included, for at most five
// seconds and 1,024 bytes. And the answer is reduced to pass or fail: nothing
// from the response is kept, logged or returned. DNS rebinding stays possible,
// since the check's lookup and the address `fetch` connects to are two
// lookups; the relay has no Tunnel, VPC, binding or private network behind it
// (test/config.test.js refuses any binding but RELAY), so a rebind reaches
// nothing.
//
// The deadlines are timers rather than AbortSignal.timeout so that one clock
// covers the whole exchange, a body that never ends included, and a test can
// move that clock.

import { canonical } from './signing.js';

/** The resolver asked for A and AAAA. */
export const DOH = 'https://cloudflare-dns.com/dns-query';
export const DOH_TIMEOUT = 3000;
export const CHECK_TIMEOUT = 5000;
export const CHECK_MAX_BYTES = 1024;

/** The relay's own zone: it never fetches itself. */
const OWN_ZONE = 'consultinc.group';
/** Last labels that are not public names: they resolve inside somebody's network, or nowhere. */
const PRIVATE_TLDS = new Set(['localhost', 'local', 'internal', 'lan', 'home', 'arpa', 'test', 'example', 'invalid', 'onion']);
const LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * @typedef {'private_address'|'unresolvable'|'redirect'|'status'|'too_large'|'timeout'|'mismatch'|'tls'} Reason
 * @typedef {{ ok: true } | { ok: false, reason: Reason, text: string }} Checked
 */

/**
 * What is wrong with a domain as the relay would fetch it, in words that do
 * not quote it, or null. One spelling per host: lower-case ASCII, A-labels
 * for anything else, no trailing dot and no port, since the port is always
 * 443.
 *
 * @param {unknown} domain @returns {string|null}
 */
export function domainProblem(domain) {
  if (typeof domain !== 'string' || !domain) return 'A domain is a host name.';
  if (domain.length > 253) return 'A domain is at most 253 characters.';
  if (isIpLiteral(domain)) return 'A domain is a name, not an address.';
  const labels = domain.split('.');
  if (labels.length < 2) return 'A domain has at least two labels.';
  if (!labels.every((l) => LABEL_RE.test(l))) {
    return 'A domain is lower-case letters, digits and hyphens (IDNA A-labels for anything else), in labels of 1 to 63 that neither start nor end with a hyphen, with no port and no trailing dot.';
  }
  if (PRIVATE_TLDS.has(/** @type {string} */ (labels.at(-1)))) return 'That name resolves only inside somebody\'s network, or nowhere.';
  if (domain === OWN_ZONE || domain.endsWith(`.${OWN_ZONE}`)) return 'The relay does not check a domain of its own.';
  return null;
}

/**
 * Whether the host at `domain` shows `key` under `challenge`, now.
 *
 * @param {string} domain checked by `domainProblem` already
 * @param {string} challenge @param {string} key
 * @returns {Promise<Checked>}
 */
export async function checkDomain(domain, challenge, key) {
  const url = `https://${domain}/.well-known/push-apn-relay/${challenge}`;
  const resolved = await resolve(domain);
  if (resolved) return refused(resolved, url);

  const controller = new AbortController();
  const clock = deadline(CHECK_TIMEOUT, () => controller.abort());
  /** @type {ReadableStreamDefaultReader<Uint8Array>|null} */
  let reader = null;
  try {
    /** @type {Response} */
    let res;
    try {
      res = await clock.race(fetch(url, {
        method: 'GET',
        redirect: 'manual',
        credentials: 'omit',
        signal: controller.signal,
        headers: { accept: 'application/json', 'user-agent': 'push-apn-relay domain check' },
      }));
    } catch (err) {
      return refused(err === TIMED_OUT ? 'timeout' : 'tls', url);
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      return refused('redirect', url);
    }
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      return refused('status', url);
    }
    if (Number(res.headers.get('content-length')) > CHECK_MAX_BYTES) {
      await res.body?.cancel().catch(() => {});
      return refused('too_large', url);
    }
    // READ NO FURTHER THAN THE CAP, as worker.js reads a request.
    /** @type {Uint8Array[]} */
    const chunks = [];
    let size = 0;
    if (res.body) {
      reader = res.body.getReader();
      for (;;) {
        const { done, value } = await clock.race(reader.read());
        if (done) break;
        size += value.byteLength;
        if (size > CHECK_MAX_BYTES) {
          await reader.cancel().catch(() => {});
          return refused('too_large', url);
        }
        chunks.push(value);
      }
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) {
      bytes.set(c, at);
      at += c.byteLength;
    }
    let text = '';
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return refused('mismatch', url);
    }
    return text === canonical({ challenge, key, v: 1 }) ? { ok: true } : refused('mismatch', url);
  } catch (err) {
    if (err === TIMED_OUT) {
      await reader?.cancel().catch(() => {});
      return refused('timeout', url);
    }
    return refused('tls', url);
  } finally {
    clock.stop();
  }
}

/**
 * The name's A and AAAA answers, through DNS over HTTPS: a reason when any is
 * a private address or there is none, or null when every one is public.
 *
 * @param {string} domain @returns {Promise<Reason|null>}
 */
async function resolve(domain) {
  const controller = new AbortController();
  const clock = deadline(DOH_TIMEOUT, () => controller.abort());
  try {
    const answers = (await clock.race(Promise.all(['A', 'AAAA'].map(async (type) => {
      const res = await fetch(`${DOH}?name=${encodeURIComponent(domain)}&type=${type}`, {
        redirect: 'manual',
        signal: controller.signal,
        headers: { accept: 'application/dns-json' },
      });
      if (res.status !== 200) throw new Error('the resolver refused');
      const body = /** @type {any} */ (await res.json());
      if (!Array.isArray(body?.Answer)) return [];
      // Type 1 is A and 28 is AAAA; a CNAME on the way is a name, not an address.
      return body.Answer.filter((/** @type {any} */ a) => a?.type === 1 || a?.type === 28).map((/** @type {any} */ a) => String(a.data));
    })))).flat();
    if (!answers.length) return 'unresolvable';
    return answers.some(isPrivate) ? 'private_address' : null;
  } catch {
    return 'unresolvable';
  } finally {
    clock.stop();
  }
}

/** @param {Reason} reason @param {string} url @returns {Checked} */
function refused(reason, url) {
  const why = {
    private_address: 'its name resolves to a private address',
    unresolvable: 'its name has no public address',
    redirect: 'it answered with a redirect, and the relay follows none',
    status: 'it did not answer 200',
    too_large: `its answer was over ${CHECK_MAX_BYTES} bytes`,
    timeout: `it did not answer within ${CHECK_TIMEOUT / 1000} seconds`,
    mismatch: 'its answer was not exactly the document for this challenge and key',
    tls: 'no HTTPS connection with a valid certificate for that name could be made',
  }[reason];
  return { ok: false, reason, text: `The relay asked ${url} and ${why}. The registration is still pending: fix that and verify again before it expires.` };
}

/**
 * Whether an address is one this relay must not be pointed at: loopback,
 * private, link-local, shared, benchmarking, multicast, reserved, unspecified,
 * or an IPv4-mapped IPv6 address of any of those. Anything it cannot parse
 * counts as private, so a resolver answer in an odd spelling fails closed.
 *
 * @param {string} address
 */
export function isPrivate(address) {
  const v4 = ipv4(address);
  if (v4) return privateV4(v4);
  const v6 = ipv6(address);
  if (!v6) return true;
  // ::ffff:a.b.c.d, an IPv4 address in IPv6 clothing.
  if (v6.slice(0, 10).every((b) => b === 0) && v6[10] === 0xff && v6[11] === 0xff) return privateV4(v6.slice(12));
  if (v6.every((b) => b === 0)) return true; // ::
  if (v6.slice(0, 15).every((b) => b === 0) && v6[15] === 1) return true; // ::1
  if ((v6[0] & 0xfe) === 0xfc) return true; // fc00::/7
  if (v6[0] === 0xfe && (v6[1] & 0xc0) === 0x80) return true; // fe80::/10
  if (v6[0] === 0xff) return true; // ff00::/8
  return false;
}

/** @param {number[]} a four octets */
function privateV4([a, b, c]) {
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 0 && c === 0)
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19));
}

/** Four octets, or null. @param {string} text @returns {number[]|null} */
function ipv4(text) {
  const parts = text.split('.');
  if (parts.length !== 4 || !parts.every((p) => /^(0|[1-9][0-9]{0,2})$/.test(p) && Number(p) <= 255)) return null;
  return parts.map(Number);
}

/** Sixteen bytes, or null. @param {string} text @returns {number[]|null} */
function ipv6(text) {
  let s = text.replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  /** @type {number[]} */
  let tail = [];
  const lastColon = s.lastIndexOf(':');
  if (s.includes('.') && lastColon >= 0) {
    const v4 = ipv4(s.slice(lastColon + 1));
    if (!v4) return null;
    tail = v4;
    s = `${s.slice(0, lastColon + 1)}0:0`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const groups = (/** @type {string} */ h) => (h ? h.split(':') : []);
  const head = groups(halves[0]);
  const rest = halves.length === 2 ? groups(halves[1]) : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null;
  const all = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...rest];
  if (!all.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  const bytes = all.flatMap((g) => [parseInt(g, 16) >> 8, parseInt(g, 16) & 0xff]);
  if (tail.length) bytes.splice(12, 4, ...tail);
  return bytes;
}

/** Whether a host is written as an address rather than a name. @param {string} host */
function isIpLiteral(host) {
  return ipv4(host) !== null || host.includes(':') || host.startsWith('[') || /^[0-9.]+$/.test(host) || /^0x/i.test(host);
}

const TIMED_OUT = Symbol('timed out');

/**
 * One clock for a whole exchange: `race` settles with what it is given, or
 * rejects with TIMED_OUT once `ms` have passed since the clock started, and
 * `onTimeout` runs then (to abort the fetch).
 *
 * @param {number} ms @param {() => void} onTimeout
 */
function deadline(ms, onTimeout) {
  /** @type {(reason: unknown) => void} */
  let expire = () => {};
  const expired = new Promise((_, reject) => { expire = reject; });
  expired.catch(() => {});
  const timer = setTimeout(() => {
    onTimeout();
    expire(TIMED_OUT);
  }, ms);
  return {
    /** @template T @param {Promise<T>} p @returns {Promise<T>} */
    race: (p) => /** @type {Promise<T>} */ (Promise.race([p, expired])),
    stop: () => clearTimeout(timer),
  };
}
