#!/usr/bin/env node
// Register a coordinator with the relays, once, and print what to set.
//
//   node scripts/relay-register.mjs
//   node scripts/relay-register.mjs --relay https://fleet.thetech.network --callback https://your.coordinator
//
// FOR A COORDINATOR THAT IS NOT OURS: one that has no APNs key or Firebase
// account to wake the apps with, and no GitHub App secret to finish a
// sign-in with. There are two relays for those, and this registers with
// either or both. docs/relay-terms.md says what each is told and keeps.
//
// THE PUSH RELAY is push-apn-relay, https://push.consultinc.group (--push to
// name another address, --no-push to skip it). Nothing is registered there
// from here any more. Until 10 December 2026 this made a v1 sender with one
// call, `POST /v1/senders`; the relay has refused that for Fleetwright since,
// `403 registration_closed`. Since contract v2 a sender is the coordinator's
// own key, which the coordinator makes and keeps itself, and the relay takes
// it only with an invite its owner mints for that key and the coordinator's
// host. So this prints where to read the key,
// https://<host>/.well-known/push-apn-relay (on the --callback host, when the
// sign-in relay is registered too), and the two values to set once the owner
// has sent the invite. The coordinator registers by itself after that.
//
// THE SIGN-IN RELAY is the one on our coordinator's address (--relay), for a
// coordinator that signs people in to GitHub with our App. With --callback,
// this makes a P-256 key here, on this machine, registers its public half and
// the coordinator's callback with the relay, and prints the four values the
// coordinator needs. The private half is printed and kept nowhere else, so put
// it where the coordinator's secrets go (`wrangler secret put`) and nowhere it
// would be committed.

import { webcrypto as crypto } from 'node:crypto';
import { parseArgs } from 'node:util';

const PUSH_RELAY = 'https://push.consultinc.group';
const { values } = parseArgs({
  options: {
    push: { type: 'string', default: PUSH_RELAY },
    'no-push': { type: 'boolean', default: false },
    relay: { type: 'string' },
    callback: { type: 'string' },
  },
});

/** @param {unknown} value */
const origin = (value) => String(value || '').replace(/\/+$/, '');
const isOrigin = (/** @type {string} */ value) => /^https:\/\/[^/\s]+$/.test(value);
/** @param {Uint8Array} bytes */
const b64url = (bytes) => Buffer.from(bytes).toString('base64url');

const push = values['no-push'] ? '' : origin(values.push);
const relay = origin(values.relay);
if (push && !isOrigin(push)) fail(2, 'Give the push relay as --push https://<host>, the origin it answers on.');
if (Boolean(relay) !== Boolean(values.callback)) fail(2, 'The sign-in relay needs both --relay https://<host> and --callback https://<your coordinator>.');
if (relay && !isOrigin(relay)) fail(2, 'Give the sign-in relay as --relay https://<host>, the origin it answers on.');
if (!push && !relay) fail(2, 'Nothing to register: --no-push and no --relay.');

/** @type {string[]} */
const lines = [];

/** @type {string[]} */
const pushSteps = [];
if (push) {
  const page = values.callback ? `${origin(values.callback)}/.well-known/push-apn-relay` : 'https://<your coordinator>/.well-known/push-apn-relay';
  pushSteps.push(
    'The push relay takes a sender only with an invite from its owner, for the',
    "coordinator's own key and its host. The coordinator makes that key the first",
    'time it starts with FLEETWRIGHT_PUSH=1, and shows it at',
    '',
    `  ${page}`,
    '',
    "Send that page's key and your coordinator's host to the relay's owner. The",
    'owner mints the invite and sends it back; it is not a secret. Then set',
    '',
    `  FLEETWRIGHT_PUSH_RELAY_URL=${push}`,
    '  FLEETWRIGHT_PUSH_RELAY_INVITE=<the invite1.… the owner sent>',
    '',
    'and deploy. The coordinator registers by itself (docs/push.md).',
  );
}

if (relay) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const key = b64url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
  const answer = await post(`${relay}/relay/v1/fleets`, { key, callback: `${origin(values.callback)}/oauth/github/relayed` });
  if (!answer.ok) fail(1, `The sign-in relay did not register this fleet (${answer.status}): ${answer.body?.text ?? 'no answer'}`);
  lines.push(
    `FLEETWRIGHT_RELAY_URL=${relay}`,
    `FLEETWRIGHT_RELAY_FLEET=${answer.body.fleet}`,
    `FLEETWRIGHT_RELAY_SECRET=${answer.body.secret}`,
    `FLEETWRIGHT_RELAY_KEY=${JSON.stringify({ kty: 'EC', crv: 'P-256', x: privateJwk.x, y: privateJwk.y, d: privateJwk.d })}`,
  );
}

if (lines.length) {
  console.log('Set these on the coordinator. Every _SECRET and _KEY is a secret.\n');
  for (const line of lines) console.log(line);
  console.log('\nAnd FLEETWRIGHT_GITHUB_CLIENT_ID to the App\'s public client id, with no client secret.');
}
if (pushSteps.length) {
  if (lines.length) console.log('');
  for (const line of pushSteps) console.log(line);
  console.log('\nPush also needs FLEETWRIGHT_PUSH=1, as it does with credentials of your own.');
}

/** @param {string} url @param {unknown} body */
async function post(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const parsed = /** @type {any} */ (await res.json().catch(() => null));
  return { ok: res.ok && parsed?.ok === true, status: res.status, body: parsed };
}

/** @param {number} code @param {string} text @returns {never} */
function fail(code, text) {
  console.error(text);
  process.exit(code);
}
