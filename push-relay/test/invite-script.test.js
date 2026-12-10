// The owner's mint, scripts/invite.mjs, as the "Mint relay invite" workflow
// and the relay's deploy run it: from the environment only, signing with the
// key it is given, refusing what the relay would refuse, and never printing
// the key.
//
//   npm test -- test/invite-script.test.js
//
// In a child process, as the workflow runs it, with `fetch` stood in
// (support/offline.mjs) and, for an app the committed apps.json does not
// have, a registry of the test's (support/cloudflare-workers-loader.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { inviteCurrent, inviteSigned, readInvite } from '../src/invites.js';
import { keyPair } from './support/relay.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/invite.mjs', import.meta.url));
const support = (/** @type {string} */ f) => fileURLToPath(new URL(`./support/${f}`, import.meta.url));

/** The owner's key, as `openssl genpkey` writes it: PKCS#8 PEM, and its public half. */
const owner = await (async () => {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const der = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64');
  const lines = der.match(/.{1,64}/g) ?? [];
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(String(jwk.x), 'base64url'), Buffer.from(String(jwk.y), 'base64url')]).toString('base64url');
  return { pem: `-----BEGIN PRIVATE KEY-----\n${lines.join('\n')}\n-----END PRIVATE KEY-----\n`, lines, public: raw, d: String((await crypto.subtle.exportKey('jwk', pair.privateKey)).d) };
})();

/** Every line any run printed, to hold all of them to never showing the key. */
const printed = /** @type {string[]} */ ([]);

/**
 * @param {string} command @param {Record<string, string>} env
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
function run(command, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--import', support('register.mjs'), '--import', support('offline.mjs'), SCRIPT, command], {
      env: { PATH: process.env.PATH ?? '', PUSH_RELAY_INVITE_KEY: owner.pem, ...env },
    }, (err, stdout, stderr) => {
      printed.push(...stdout.split('\n'), ...stderr.split('\n'));
      resolve({ code: err ? Number(err.code) : 0, stdout, stderr });
    });
  });
}

/** The invite line of a mint's Markdown. @param {string} stdout */
const inviteIn = (stdout) => /^invite1\.\S+$/m.exec(stdout)?.[0] ?? '';

test('public prints the owner\'s public key and kid, which is what the relay checks invites against', async () => {
  const got = await run('public', {});
  assert.equal(got.code, 0, got.stderr);
  const [key, kid] = got.stdout.trim().split(' ');
  assert.equal(key, owner.public);
  assert.match(kid, /^[0-9a-f]{16}$/);
});

test('mint signs an invite the relay verifies with the owner\'s public key, for the app, domain and key given, for seven days unless told', async () => {
  const sender = await keyPair();
  const env = { INVITE_APP: 'fleetwright', INVITE_DOMAIN: 'fleet.example.org', INVITE_KEY: sender.public, PUSH_RELAY_TEST_WELL_KNOWN: JSON.stringify({ 'fleet.example.org': sender.public }) };
  const got = await run('mint', env);
  assert.equal(got.code, 0, got.stderr);
  const read = readInvite(inviteIn(got.stdout));
  assert.ok(read.ok, inviteIn(got.stdout));
  assert.deepEqual(await inviteSigned(read, owner.public), { ok: true });
  assert.equal(read.invite.app, 'fleetwright');
  assert.equal(read.invite.domain, 'fleet.example.org');
  assert.equal(read.invite.key, sender.public);
  assert.equal(read.invite.expires - read.invite.issuedAt, 7 * 24 * 3600_000);
  assert.ok(inviteCurrent(read.invite, Date.now()));
  assert.match(got.stdout, /is the one `https:\/\/fleet\.example\.org\/\.well-known\/push-apn-relay` shows/);

  // The host shows another key: a warning, and the invite all the same.
  const other = await keyPair();
  const mismatch = await run('mint', { ...env, PUSH_RELAY_TEST_WELL_KNOWN: JSON.stringify({ 'fleet.example.org': other.public }), INVITE_DAYS: '30' });
  assert.equal(mismatch.code, 0, mismatch.stderr);
  assert.match(mismatch.stdout, /\*\*Warning:\*\* .* shows a different key/);
  const long = readInvite(inviteIn(mismatch.stdout));
  assert.ok(long.ok);
  assert.equal(long.invite.expires - long.invite.issuedAt, 30 * 24 * 3600_000);

  // A page past 4 KiB is not read to its end on the runner holding the
  // owner's key, even when the right key is at its start: a warning, and
  // the invite all the same.
  const huge = await run('mint', { ...env, PUSH_RELAY_TEST_WELL_KNOWN: JSON.stringify({ 'fleet.example.org': { key: sender.public, pad: 64 * 1024 } }) });
  assert.equal(huge.code, 0, huge.stderr);
  assert.match(huge.stdout, /\*\*Warning:\*\* .* could not be read/);
  assert.ok(readInvite(inviteIn(huge.stdout)).ok);
});

test('mint refuses, with exit 2, an invite the relay would refuse', async (t) => {
  const sender = await keyPair();
  const dir = mkdtempSync(join(tmpdir(), 'push-apn-relay-registry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const registry = join(dir, 'apps.json');
  writeFileSync(registry, JSON.stringify({ apps: [
    { id: 'fleetwright', ios: { bundle: 'network.thetech.fleetwright', apnsEnvironment: 'production' }, senders: 'invite+domain' },
    { id: 'other-app', ios: { bundle: 'com.example.other', apnsEnvironment: 'production' }, senders: 'invite' },
    { id: 'open-app', ios: { bundle: 'com.example.open', apnsEnvironment: 'production' }, senders: 'open' },
  ] }));
  const base = { INVITE_APP: 'fleetwright', INVITE_DOMAIN: 'fleet.example.org', INVITE_KEY: sender.public, PUSH_RELAY_TEST_APPS: registry };
  const refused = {
    'an invite+domain app with no domain': { INVITE_DOMAIN: '' },
    'an invite app with a domain': { INVITE_APP: 'other-app' },
    'an open app': { INVITE_APP: 'open-app', INVITE_DOMAIN: '' },
    'an app apps.json does not have': { INVITE_APP: 'nobody' },
    '31 days': { INVITE_DAYS: '31' },
    'no days': { INVITE_DAYS: '0' },
    'a domain that is an address': { INVITE_DOMAIN: '10.0.0.5' },
    'a domain inside somebody\'s network': { INVITE_DOMAIN: 'fleet.internal' },
    'a key that is not a point': { INVITE_KEY: 'A'.repeat(87) },
    'the private key pasted where the public one goes': { INVITE_KEY: owner.pem },
    'no owner key': { PUSH_RELAY_INVITE_KEY: '' },
    'an owner key that is not PKCS#8': { PUSH_RELAY_INVITE_KEY: '-----BEGIN EC PRIVATE KEY-----\nAAAA\n-----END EC PRIVATE KEY-----\n' },
  };
  for (const [name, env] of Object.entries(refused)) {
    const got = await run('mint', { ...base, ...env });
    assert.equal(got.code, 2, `${name}: ${got.stdout}${got.stderr}`);
    assert.equal(got.stdout, '', name);
  }
  // An invite app's invite names no domain.
  const plain = await run('mint', { ...base, INVITE_APP: 'other-app', INVITE_DOMAIN: '' });
  assert.equal(plain.code, 0, plain.stderr);
  const read = readInvite(inviteIn(plain.stdout));
  assert.ok(read.ok && read.invite.domain === undefined && (await inviteSigned(read, owner.public)).ok);
});

test('the key can be a file instead, and no run prints any of it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'push-apn-relay-key-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'invite-key.pem');
  writeFileSync(file, owner.pem, { mode: 0o600 });
  const got = await run('public', { PUSH_RELAY_INVITE_KEY: '', PUSH_RELAY_INVITE_KEY_FILE: file });
  assert.equal(got.stdout.trim().split(' ')[0], owner.public);
  assert.equal((await run('public', { PUSH_RELAY_INVITE_KEY: '', PUSH_RELAY_INVITE_KEY_FILE: join(dir, 'missing.pem') })).code, 2);
  // Every line of every run in this file, the refusals included.
  assert.ok(printed.length > 20, 'too little was run to say anything about what is printed');
  for (const line of printed) {
    for (const body of owner.lines.filter((l) => l.length >= 16)) assert.ok(!line.includes(body.slice(0, 40)), `a line of the key was printed: ${line}`);
    assert.ok(!line.includes(owner.d), 'the private scalar was printed');
  }
});
