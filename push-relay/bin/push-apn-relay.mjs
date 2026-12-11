#!/usr/bin/env node
// v1's command: register a sender with the relay, once, and print what to
// set; or forget it. Registration through v1 is only for an app whose
// `senders` is `open`, which no app is any more: a sender now needs an
// owner's invite and signs every request (README.md, "Onboarding a sender").
// `forget` still removes an existing v1 sender until its app's v1Until.
//
//   push-apn-relay sender register --relay https://push.consultinc.group --app fleetwright
//   PUSH_RELAY_SENDER=… PUSH_RELAY_SECRET=… push-apn-relay sender forget --relay https://push.consultinc.group
//
// FOR A BACKEND THAT SENDS THROUGH THE RELAY over HTTPS: a self-hosted
// Fleetwright coordinator, or another app's server. A Worker on the relay's
// own Cloudflare account uses a service binding instead and registers nothing
// (README.md, "Onboarding a sender").
//
// The secret is printed once, here, and kept by the relay only as a hash, so
// put it where the backend's secrets go and nowhere it would be committed.
// `forget` reads the secret from the environment rather than an argument,
// because arguments are visible to every user of the machine.
//
// Generalised from Fleetwright's scripts/relay-register.mjs.
// That script's OAuth half stays in Fleetwright: the GitHub sign-in relay is
// not this one.

import { parseArgs } from 'node:util';

const USAGE = `Usage:
  push-apn-relay sender register --relay https://<host> --app <id>
  push-apn-relay sender forget --relay https://<host>      (PUSH_RELAY_SENDER and PUSH_RELAY_SECRET set)`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { relay: { type: 'string' }, app: { type: 'string' } },
});
const [noun, verb] = positionals;
if (noun !== 'sender' || (verb !== 'register' && verb !== 'forget')) {
  console.error(USAGE);
  process.exit(2);
}

const relay = String(values.relay ?? '').replace(/\/+$/, '');
// HTTPS, except to this machine, which is where `wrangler dev` answers.
if (!/^https:\/\/[^/\s]+$/.test(relay) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(relay)) {
  console.error('Give the relay as --relay https://<host>, the origin it answers on.');
  process.exit(2);
}

if (verb === 'register') {
  const app = String(values.app ?? '');
  if (!app) {
    console.error('Name the app this sender will send for, as --app <id>.');
    process.exit(2);
  }
  const { status, answer } = await call('POST', '/v1/senders', { app });
  if (status !== 201 || !answer?.ok) fail('register this sender', status, answer);
  console.log('Set these where the sender runs. The last one is a secret, and is shown only now.\n');
  console.log(`PUSH_RELAY_URL=${relay}`);
  console.log(`PUSH_RELAY_SENDER=${answer.sender}`);
  console.log(`PUSH_RELAY_SECRET=${answer.secret}`);
} else {
  const sender = process.env.PUSH_RELAY_SENDER ?? '';
  const secret = process.env.PUSH_RELAY_SECRET ?? '';
  if (!sender || !secret) {
    console.error('Set PUSH_RELAY_SENDER and PUSH_RELAY_SECRET to the sender to forget.');
    process.exit(2);
  }
  const { status, answer } = await call('DELETE', '/v1/senders/self', undefined, `${sender}.${secret}`);
  if (status !== 200 || !answer?.ok) fail('forget this sender', status, answer);
  console.log('Forgotten. The relay keeps nothing about this sender any more.');
}

/**
 * @param {string} method @param {string} path @param {unknown} [body] @param {string} [bearer]
 * @returns {Promise<{ status: number, answer: any }>}
 */
async function call(method, path, body, bearer) {
  try {
    const res = await fetch(`${relay}${path}`, {
      method,
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, answer: await res.json().catch(() => null) };
  } catch (err) {
    console.error(`The relay at ${relay} could not be reached: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

/** @param {string} what @param {number} status @param {any} answer @returns {never} */
function fail(what, status, answer) {
  console.error(`The relay did not ${what} (${status}): ${answer?.error?.text ?? 'no answer'}`);
  process.exit(1);
}
