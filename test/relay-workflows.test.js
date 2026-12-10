// push-apn-relay's two jobs in CI, run the way GitHub runs them: the deploy
// step in worker.yml, which derives the owner's public key and passes it to
// the Worker, and "Mint relay invite" (relay-invite.yml), which signs one
// invite with the private key. CONTRACT-T §16.4.
//
//   node --test test/relay-workflows.test.js
//
// RUN, NOT READ, where running is possible. Each step's `run:` goes to bash
// with GitHub's own flags, after `${{ }}` is replaced textually the way the
// runner replaces it before the shell sees anything, so an input written into
// `run:` would be pasted into the shell here too. `npm` and `npx` are stand-ins
// that record what they were asked and contact nothing; push-relay's own
// scripts/invite.mjs runs for real, with a P-256 key made for this file, and
// `fetch` is stood in so the mint's look at the sender's host stays offline.
//
// The expected public key and kid are worked out here from the key pair, the
// coordinator's way (src/fleet/crypto.js's fingerprint is what §16.3 names as
// the kid), not taken from the script, so what the Worker is handed is checked
// against what the coordinator will see. Nothing is imported from push-relay/:
// Fleetwright imports nothing from it (push-relay/CLAUDE.md), and runs it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { load } from 'js-yaml';

import { fingerprint } from '../src/fleet/crypto.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workflow = (/** @type {string} */ name) => /** @type {any} */ (load(readFileSync(path.join(ROOT, '.github/workflows', name), 'utf8')));
const deployStep = () => workflow('worker.yml').jobs.deploy.steps.find((/** @type {any} */ s) => s['working-directory'] === 'push-relay');

/** A P-256 key as `openssl genpkey` writes it, with its 87-character public form and kid. */
function ownerKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pem = String(privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const jwk = publicKey.export({ format: 'jwk' });
  const key87 = Buffer.concat([Buffer.from([4]), Buffer.from(String(jwk.x), 'base64url'), Buffer.from(String(jwk.y), 'base64url')]).toString('base64url');
  // The body lines of the PEM: none of them may appear anywhere a run prints.
  const body = pem.split('\n').filter((l) => l && !l.startsWith('-----'));
  return { pem, key87, jwk, body };
}

/**
 * Replace every `${{ }}` the way the runner does, before the shell sees the
 * text. Only the three contexts these steps may read; anything else fails
 * the test rather than passing as an empty string.
 *
 * @param {string} text @param {{ secrets?: Record<string,string>, vars?: Record<string,string>, inputs?: Record<string,string> }} ctx
 */
function expand(text, ctx) {
  return String(text).replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_, expr) => {
    const m = /^(secrets|vars|inputs)\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(expr);
    if (!m) throw new Error(`an expression this test does not stand in for: ${expr}`);
    return ctx[/** @type {'secrets'|'vars'|'inputs'} */ (m[1])]?.[m[2]] ?? '';
  });
}

/**
 * One step, run as `bash --noprofile --norc -eo pipefail {0}` in `cwd`, with
 * its `env:` expanded, `npm`/`npx` stood in, and its own summary file.
 *
 * @param {any} step @param {{ cwd: string, secrets?: Record<string,string>, vars?: Record<string,string>, inputs?: Record<string,string>, nodeOptions?: string }} opts
 */
function runStep(step, { cwd, nodeOptions, ...ctx }) {
  const work = mkdtempSync(path.join(tmpdir(), 'relay-wf-'));
  try {
    const bin = path.join(work, 'bin');
    mkdirSync(bin);
    // npx records its arguments, one call to a line, and drains stdin only
    // where the step pipes into it (`wrangler secret put`).
    writeFileSync(path.join(bin, 'npx'), '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$NPX_LOG"\n[ "$2" = secret ] && cat > /dev/null\nexit 0\n');
    writeFileSync(path.join(bin, 'npm'), '#!/bin/sh\nexit 0\n');
    chmodSync(path.join(bin, 'npx'), 0o755);
    chmodSync(path.join(bin, 'npm'), 0o755);
    const script = path.join(work, 'step.sh');
    writeFileSync(script, expand(step.run, ctx));
    const summary = path.join(work, 'summary.md');
    const npxLog = path.join(work, 'npx.log');
    writeFileSync(summary, '');
    writeFileSync(npxLog, '');
    const env = Object.fromEntries(Object.entries(step.env ?? {}).map(([k, v]) => [k, expand(String(v), ctx)]));
    const got = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', script], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: work,
        GITHUB_STEP_SUMMARY: summary,
        NPX_LOG: npxLog,
        ...(nodeOptions ? { NODE_OPTIONS: nodeOptions } : {}),
        ...env,
      },
    });
    return { code: got.status, stdout: got.stdout, stderr: got.stderr, summary: readFileSync(summary, 'utf8'), npx: readFileSync(npxLog, 'utf8').split('\n').filter(Boolean) };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Every stream a run leaves, for holding all of them to never showing the key. */
const everything = (/** @type {ReturnType<typeof runStep>} */ r) => [r.stdout, r.stderr, r.summary, ...r.npx].join('\n');

const DEPLOY_CTX = { secrets: { CLOUDFLARE_API_TOKEN: 'token', CLOUDFLARE_ACCOUNT_ID: 'account' }, vars: { APPLE_TEAM_ID: 'TEAM' } };

test('the relay deploy hands the Worker the owner key\'s public half as RELAY_INVITE_KEY, and names its kid', async () => {
  const owner = ownerKey();
  const r = runStep(deployStep(), { cwd: path.join(ROOT, 'push-relay'), ...DEPLOY_CTX, secrets: { ...DEPLOY_CTX.secrets, PUSH_RELAY_INVITE_KEY: owner.pem } });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.npx.find((l) => l.startsWith('wrangler deploy')), `wrangler deploy --var RELAY_INVITE_KEY:${owner.key87}`);
  assert.match(r.stdout, new RegExp(`^::notice::push-apn-relay takes invites signed by owner key ${await fingerprint(owner.jwk)}$`, 'm'));
  assert.doesNotMatch(r.stdout, /::warning::push-apn-relay was not deployed/);
  for (const line of owner.body) assert.ok(!everything(r).includes(line), 'a line of the private key was printed');
});

test('without the owner key the relay is still deployed, with invites off and said, and the step does not fail', () => {
  const r = runStep(deployStep(), { cwd: path.join(ROOT, 'push-relay'), ...DEPLOY_CTX });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  // No --var at all: a deploy without it removes the variable, which is how
  // taking the secret away turns invites off.
  assert.equal(r.npx.find((l) => l.startsWith('wrangler deploy')), 'wrangler deploy');
  assert.match(r.stdout, /^::notice::PUSH_RELAY_INVITE_KEY is not set, so push-apn-relay is deployed with invites off/m);
  assert.doesNotMatch(r.stdout, /::warning::push-apn-relay was not deployed/);
});

test('an owner key that is set but unreadable deploys nothing, so the relay keeps the key it had, and the value is not quoted', () => {
  const pasted = '-----BEGIN PRIVATE KEY-----\nTm90QUtleUF0QWxsQnV0TG9va3NMaWtlT25lUGFzdGVkSW5Ub1RoZVdyb25nRmllbGQ=\n-----END PRIVATE KEY-----\n';
  const r = runStep(deployStep(), { cwd: path.join(ROOT, 'push-relay'), ...DEPLOY_CTX, secrets: { ...DEPLOY_CTX.secrets, PUSH_RELAY_INVITE_KEY: pasted } });
  assert.notEqual(r.code, 0);
  assert.deepEqual(r.npx.filter((l) => l.startsWith('wrangler')), [], 'something was deployed or put with a key the script refused');
  assert.match(r.stdout, /::warning::push-apn-relay was not deployed \(step failed: pub=\$\(node scripts\/invite\.mjs public\)\)/);
  assert.ok(!everything(r).includes('Tm90QUtleU'), 'the refused value was printed');
});

test('Mint relay invite is run by hand only, from main, held for the owner in production, and reads nothing but the checkout', () => {
  const doc = workflow('relay-invite.yml');
  assert.deepEqual(Object.keys(doc.on), ['workflow_dispatch']);
  const inputs = doc.on.workflow_dispatch.inputs;
  assert.deepEqual(Object.keys(inputs).sort(), ['app', 'days', 'domain', 'key']);
  assert.equal(inputs.app.default, 'fleetwright');
  assert.equal(String(inputs.days.default), '7');
  assert.equal(inputs.key.required, true);

  const jobs = Object.values(doc.jobs);
  assert.equal(jobs.length, 1);
  const [job] = /** @type {any[]} */ (jobs);
  assert.equal(job.if, "github.ref == 'refs/heads/main'");
  assert.equal(typeof job.environment === 'string' ? job.environment : job.environment?.name, 'production');
  assert.deepEqual(doc.permissions, {});
  assert.deepEqual(job.permissions, { contents: 'read' });

  // An input written into `run:` is pasted into the shell of a job that holds
  // the key; through `env:` it is a value.
  for (const step of job.steps) assert.doesNotMatch(String(step.run ?? ''), /\$\{\{/, step.run);
  // The key reaches one step, the one that signs, and nothing else.
  const holding = job.steps.filter((/** @type {any} */ s) => /secrets\./.test(JSON.stringify(s)));
  assert.equal(holding.length, 1);
  assert.deepEqual(Object.entries(holding[0].env).filter(([, v]) => /secrets\./.test(String(v))), [['PUSH_RELAY_INVITE_KEY', '${{ secrets.PUSH_RELAY_INVITE_KEY }}']]);
  assert.match(holding[0].run, /\bnode push-relay\/scripts\/invite\.mjs mint\b/);
});

/** The mint job's signing step, and a `fetch` that is offline, for running it. */
function mintRun(/** @type {{ secrets?: Record<string,string>, inputs: Record<string,string> }} */ ctx) {
  const step = workflow('relay-invite.yml').jobs.mint.steps.find((/** @type {any} */ s) => /secrets\./.test(JSON.stringify(s)));
  const stub = path.join(mkdtempSync(path.join(tmpdir(), 'relay-wf-fetch-')), 'offline.mjs');
  writeFileSync(stub, 'globalThis.fetch = async () => { throw new TypeError("offline"); };\n');
  try {
    return runStep(step, { cwd: ROOT, nodeOptions: `--import=${pathToFileURL(stub).href}`, ...ctx });
  } finally {
    rmSync(path.dirname(stub), { recursive: true, force: true });
  }
}

test('the mint step, run as GitHub runs it, signs what was typed into the summary, under the kid the deploy names', async () => {
  const owner = ownerKey();
  const sender = ownerKey().key87;
  const r = mintRun({ secrets: { PUSH_RELAY_INVITE_KEY: owner.pem }, inputs: { app: 'fleetwright', domain: 'fleet.example.org', key: sender, days: '3' } });
  assert.equal(r.code, 0, r.stderr);
  const invite = /^invite1\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/m.exec(r.summary);
  assert.ok(invite, r.summary);
  const payload = JSON.parse(Buffer.from(invite[1], 'base64url').toString('utf8'));
  assert.equal(payload.app, 'fleetwright');
  assert.equal(payload.domain, 'fleet.example.org');
  assert.equal(payload.key, sender);
  assert.equal(payload.expires - payload.issuedAt, 3 * 24 * 3600_000);
  // The kid the relay will check it against: the one the deploy step names.
  assert.equal(payload.kid, await fingerprint(owner.jwk));
  for (const line of owner.body) assert.ok(!everything(r).includes(line), 'a line of the private key was printed');
});

test('a crafted input to the mint is a value the script refuses, never a command, and nothing is signed', () => {
  const owner = ownerKey();
  const marker = path.join(mkdtempSync(path.join(tmpdir(), 'relay-wf-mark-')), 'ran');
  try {
    const r = mintRun({ secrets: { PUSH_RELAY_INVITE_KEY: owner.pem }, inputs: { app: 'fleetwright', domain: `fleet.example.org$(touch ${marker})`, key: ownerKey().key87, days: '7' } });
    assert.equal(r.code, 2, r.stderr);
    assert.equal(existsSync(marker), false, 'the domain input ran as a command');
    assert.doesNotMatch(r.summary, /invite1\./);
  } finally {
    rmSync(path.dirname(marker), { recursive: true, force: true });
  }
});
