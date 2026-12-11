#!/usr/bin/env node
// The relay owner's invite key, used: print its public half, or sign an invite.
//
//   PUSH_RELAY_INVITE_KEY=<PKCS#8 PEM> node scripts/invite.mjs public
//     → "<key87> <kid>": what the deploy passes as RELAY_INVITE_KEY, and its kid
//
//   PUSH_RELAY_INVITE_KEY=… INVITE_APP=fleetwright INVITE_DOMAIN=fleet.example.org \
//   INVITE_KEY=<the sender's 87-character public key> INVITE_DAYS=7 node scripts/invite.mjs mint
//     → Markdown: the invite, what it says, and one sentence for its recipient
//
// The key may instead be a file, named by PUSH_RELAY_INVITE_KEY_FILE. Run by
// GitHub Actions, in the `production` environment the owner approves
// ("Mint relay invite", and the relay's deploy for `public`): the private key
// is a secret there and nowhere else (CONTRACT.md, "Invites").
//
// IT NEVER PRINTS, LOGS OR WRITES THE PRIVATE KEY, and no error quotes what it
// was given: an input can be the key pasted into the wrong field. Inputs
// arrive only through the environment, never as arguments, which every user
// of a machine can read and a workflow could splice into a shell.
//
// `node:` built-ins only, and the relay's own src/ (signing.js, domain.js,
// invites.js and apps.json through apps.js), so a workflow runs it with no
// `npm install`. Exit 2 is an input this refuses; 1 is anything else.

import { readFileSync } from 'node:fs';
import { APPS } from '../src/apps.js';
import { domainProblem } from '../src/domain.js';
import { INVITE_DEFAULT_DAYS, mintInvite } from '../src/invites.js';
import { importPublic, kidOf, publicOf } from '../src/signing.js';

/** The most of the sender's page this reads (`shownKey`): the real one is about 150 bytes. */
const SHOWN_MAX_BYTES = 4096;

const command = process.argv[2];
if (command !== 'public' && command !== 'mint') stop(2, 'Usage: node scripts/invite.mjs public|mint, with the key in PUSH_RELAY_INVITE_KEY or PUSH_RELAY_INVITE_KEY_FILE.');

const owner = await ownerKey();

if (command === 'public') {
  console.log(`${owner.public} ${owner.kid}`);
} else {
  const appId = (process.env.INVITE_APP ?? '').trim();
  const app = APPS.get(appId);
  if (!app) stop(2, 'INVITE_APP is not an app in apps.json.');
  if (app.senders === 'open') stop(2, `${app.id} takes no invites: its senders are open, through v1 only.`);
  const domain = (process.env.INVITE_DOMAIN ?? '').trim();
  if (app.senders === 'invite+domain' && !domain) stop(2, `${app.id}'s senders prove a domain: set INVITE_DOMAIN to the sender's host.`);
  if (app.senders === 'invite' && domain) stop(2, `${app.id}'s senders prove no domain: leave INVITE_DOMAIN empty.`);
  if (domain && domainProblem(domain)) stop(2, `INVITE_DOMAIN is not a domain the relay checks. ${domainProblem(domain)}`);
  const key = (process.env.INVITE_KEY ?? '').trim();
  if (!(await importPublic(key))) stop(2, 'INVITE_KEY is not a P-256 public key: it is 87 base64url characters, from the sender\'s /.well-known/push-apn-relay page.');
  const daysText = (process.env.INVITE_DAYS ?? '').trim() || String(INVITE_DEFAULT_DAYS);
  const days = /^[0-9]{1,2}$/.test(daysText) ? Number(daysText) : NaN;
  if (!(days >= 1 && days <= 30)) stop(2, 'INVITE_DAYS is a whole number of days from 1 to 30.');

  const { invite, payload } = await mintInvite({ app: app.id, ...(domain ? { domain } : {}), key, days, now: Date.now() }, owner.privateKey, owner.public);
  const shown = domain ? await shownKey(domain) : null;

  const lines = [
    '## Relay invite',
    '',
    '```',
    invite,
    '```',
    '',
    '| | |',
    '|---|---|',
    `| App | \`${payload.app}\` |`,
    ...(payload.domain ? [`| Domain | \`${payload.domain}\` |`] : []),
    `| Sender key | \`${payload.key}\` |`,
    `| Owner key (kid) | \`${payload.kid}\` |`,
    `| Nonce | \`${payload.nonce}\` |`,
    `| Issued | ${new Date(payload.issuedAt).toISOString()} |`,
    `| Expires | ${new Date(payload.expires).toISOString()} |`,
    '',
  ];
  if (domain) {
    lines.push(shown === key
      ? `The key above is the one \`https://${domain}/.well-known/push-apn-relay\` shows.`
      : `**Warning:** \`https://${domain}/.well-known/push-apn-relay\` ${shown === null ? 'could not be read' : 'shows a different key'}. If the key above was copied by hand, check it before sending this; if that host is not deployed yet, this is expected.`, '');
  }
  lines.push(`Send the invite to the sender's operator. It is not a secret: it registers the key above, once, before ${new Date(payload.expires).toISOString()}, and nothing else can use it.`);
  console.log(lines.join('\n'));
}

/**
 * The owner's key, from PUSH_RELAY_INVITE_KEY or the file PUSH_RELAY_INVITE_KEY_FILE
 * names: its private half for signing, and its public half and kid.
 */
async function ownerKey() {
  let pem = process.env.PUSH_RELAY_INVITE_KEY ?? '';
  const file = process.env.PUSH_RELAY_INVITE_KEY_FILE ?? '';
  if (!pem.trim() && file) {
    try {
      pem = readFileSync(file, 'utf8');
    } catch {
      stop(2, 'PUSH_RELAY_INVITE_KEY_FILE names a file this cannot read.');
    }
  }
  if (!pem.trim()) stop(2, 'Set PUSH_RELAY_INVITE_KEY to the owner\'s P-256 private key, PKCS#8 PEM, or PUSH_RELAY_INVITE_KEY_FILE to a file holding it.');
  if (!/-----BEGIN PRIVATE KEY-----/.test(pem)) stop(2, 'The invite key is a PKCS#8 PEM, beginning -----BEGIN PRIVATE KEY-----.');
  try {
    const der = Buffer.from(pem.replace(/\\n/g, '\n').replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, ''), 'base64');
    const extractable = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
    const jwk = await crypto.subtle.exportKey('jwk', extractable);
    const privateKey = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    const pub = publicOf(jwk);
    return { privateKey, public: pub, kid: /** @type {string} */ (await kidOf(pub)) };
  } catch {
    return stop(2, 'The invite key is not a P-256 private key in PKCS#8 PEM.');
  }
}

/**
 * The key the sender's host shows, or null when it cannot be read. A warning
 * only: the host may not be deployed yet, so nothing here fails on it.
 *
 * READ NO FURTHER THAN 4 KiB, in five seconds for the whole exchange. This
 * runs on the runner that holds the owner's private key, and the host is
 * whatever the person asking for the invite typed: a page that never ends, or
 * ends after a gigabyte, must cost the mint a warning and nothing more.
 *
 * @param {string} domain @returns {Promise<string|null>}
 */
async function shownKey(domain) {
  try {
    const res = await fetch(`https://${domain}/.well-known/push-apn-relay`, { redirect: 'manual', signal: AbortSignal.timeout(5000), headers: { accept: 'application/json' } });
    if (res.status !== 200 || !res.body) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const reader = res.body.getReader();
    /** @type {Uint8Array[]} */
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > SHOWN_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
    const doc = /** @type {any} */ (JSON.parse(Buffer.concat(chunks).toString('utf8')));
    return typeof doc?.key === 'string' ? doc.key : null;
  } catch {
    return null;
  }
}

/** @param {number} code @param {string} text @returns {never} */
function stop(code, text) {
  console.error(text);
  process.exit(code);
}
