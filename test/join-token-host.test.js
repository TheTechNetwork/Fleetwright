// A permanent box joining with a join token, from the box's side (#357).
//
//   node --test test/join-token-host.test.js
//
// The coordinator makes the token and holds it to one name and one spend
// (src/fleet/coordinator/join-tokens.js). What the box has to get right is
// here: the sidecar and `fleetwright join` take a token where they take a
// pin; the first boot keeps asking until the fleet answers, and spends it on
// any answer; it dials as the machine it is about to be; and the installer
// never prints the token, which a token install's whole output is searched
// for below, run through the real sidecar against a coordinator on loopback.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { enrol, readAssignedName, isJoinToken } from '../src/fleet/host/identity.js';
import { enrolVmOnce, keepEnrolling, pendingJoinName } from '../src/fleet/host/vm-join.js';
import { runJoin, joinPlan } from '../src/core/join.js';
import { generateKeyPair } from '../src/fleet/crypto.js';

const TOKEN = `fwj_${'0a'.repeat(6)}_${'5c'.repeat(24)}`;
const ROOT = new URL('..', import.meta.url).pathname;

/** @param {import('node:test').TestContext} t */
function scratch(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'join-token-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** @param {import('node:test').TestContext} t @param {object} body */
function joinFile(t, body) {
  const dir = scratch(t);
  const file = path.join(dir, 'join.json');
  writeFileSync(file, `${JSON.stringify(body)}\n`, { mode: 0o600 });
  return { file, hostKeyFile: path.join(dir, 'host-key.json') };
}

test('a pin and a join token are told apart by shape, and a token is spent at its own route without the hostname', async () => {
  assert.equal(isJoinToken(TOKEN), true);
  for (const not of ['123456', `${TOKEN}0`, TOKEN.toUpperCase(), 'fwt_0a0a0a0a0a0a_' + '5c'.repeat(24), '']) assert.equal(isJoinToken(not), false, not);
  /** @type {any[]} */
  const sent = [];
  const fetchImpl = /** @type {any} */ (async (/** @type {string} */ url, /** @type {any} */ init) => {
    sent.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true, hostId: 'build-3' }), { status: 200 });
  });
  const { publicJwk } = await generateKeyPair();
  const body = await enrol({ origin: 'https://fleet.test/', code: TOKEN, hostId: 'some-hostname', publicJwk, fetchImpl });
  assert.equal(body.hostId, 'build-3');
  assert.equal(sent[0].url, 'https://fleet.test/api/enroll/join');
  assert.deepEqual(Object.keys(sent[0].body).sort(), ['publicJwk', 'token'], 'the hostname went with the token, which the coordinator would refuse');
  await enrol({ origin: 'https://fleet.test', code: TOKEN, joinName: 'build-3', publicJwk, fetchImpl });
  assert.equal(sent[1].body.hostId, 'build-3');
  // A pin is unchanged.
  await enrol({ origin: 'https://fleet.test', code: '123 456', hostId: 'pi', publicJwk, fetchImpl });
  assert.equal(sent[2].url, 'https://fleet.test/api/enroll/host');
  assert.deepEqual(sent[2].body.code, '123456');
});

test('a first boot with no network keeps its token, dials as its name, and asks again less often until an answer', async (t) => {
  const { file, hostKeyFile } = joinFile(t, { v: 1, coordinator: 'https://fleet.test', token: TOKEN, hostId: 'build-3' });
  const { publicJwk } = await generateKeyPair();
  const offline = /** @type {any} */ (async () => { throw new TypeError('fetch failed'); });
  await assert.rejects(enrolVmOnce({ file, origin: 'https://fleet.test', hostKeyFile, publicJwk, fetchImpl: offline }), /fetch failed/);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).token, TOKEN, 'no answer spent the token');
  assert.equal(pendingJoinName(file), 'build-3', 'while it waits it does not dial as the token’s name');

  /** @type {number[]} */
  const waits = [];
  let clock = 0;
  /** @type {any[]} */
  const asked = [];
  const name = await keepEnrolling({
    file, origin: 'https://fleet.test', hostKeyFile, publicJwk,
    sleep: async (ms) => { waits.push(ms); clock += ms; },
    // HOURS PASS: a token has no minutes, and a machine's ticket would have
    // given up at sixty. It is asked about until the fleet answers.
    now: () => clock * 100,
    fetchImpl: /** @type {any} */ (async (/** @type {string} */ url, /** @type {any} */ init) => {
      asked.push({ url: String(url), body: JSON.parse(init.body) });
      if (asked.length < 6) throw new TypeError('fetch failed');
      return new Response(JSON.stringify({ ok: true, hostId: 'build-3' }), { status: 200 });
    }),
  });
  assert.equal(name, 'build-3');
  assert.deepEqual(waits, [5_000, 10_000, 20_000, 40_000, 60_000, 60_000], 'not ENROL_RETRY’s doubling to a minute');
  assert.ok(clock * 100 > 60 * 60_000, 'the test did not pass the hour a ticket gives up at');
  assert.equal(asked[0].url, 'https://fleet.test/api/enroll/join');
  assert.equal(asked[0].body.hostId, 'build-3', 'the name the token was made for was not sent with it');
  assert.equal(readAssignedName(hostKeyFile), 'build-3');
  assert.equal(existsSync(file), false, 'the spent token was left on disk');
  assert.equal(pendingJoinName(file), null);
});

test('any answer spends the token: a refusal removes the file and stops asking', async (t) => {
  const { file, hostKeyFile } = joinFile(t, { v: 1, coordinator: 'https://fleet.test', token: TOKEN, hostId: 'build-3' });
  const { publicJwk } = await generateKeyPair();
  let asked = 0;
  const refuse = /** @type {any} */ (async () => {
    asked += 1;
    return new Response(JSON.stringify({ ok: false, error: { code: 'token_reused' }, text: 'That join token was used already.' }), { status: 403 });
  });
  await assert.rejects(enrolVmOnce({ file, origin: 'https://fleet.test', hostKeyFile, publicJwk, fetchImpl: refuse }), /used already/);
  assert.equal(existsSync(file), false);
  assert.equal(await keepEnrolling({ file, origin: 'https://fleet.test', hostKeyFile, publicJwk, sleep: async () => {}, fetchImpl: refuse }), null);
  assert.equal(asked, 1, 'a refused token was presented again');
});

test('fleetwright join takes --token into the installer’s environment, never its arguments, and never repeats one', async () => {
  const plan = joinPlan({ url: 'https://fleet.test', token: TOKEN, root: '/opt/fw', node: '/usr/bin/node', env: {} });
  assert.equal(plan.env.FLEETWRIGHT_JOIN_TOKEN, TOKEN);
  assert.equal(plan.argv.join(' ').includes(TOKEN), false);
  /** @type {string[]} */
  const said = [];
  const fetchOk = /** @type {any} */ (async () => new Response('{}', { status: 200 }));
  /** @type {any[]} */
  const runs = [];
  const spawnStub = (/** @type {string} */ cmd, /** @type {string[]} */ argv, /** @type {any} */ opts) => { runs.push({ cmd, argv, opts }); return { status: 0 }; };
  const io = { out: (/** @type {string} */ s) => said.push(s), err: (/** @type {string} */ s) => said.push(s) };
  assert.equal(await runJoin(['fleet.test', '--token', TOKEN], { root: '/opt/fw', node: '/n', uid: 0, fetch: fetchOk, spawn: spawnStub, ...io }), 0);
  assert.equal(runs[0].opts.env.FLEETWRIGHT_JOIN_TOKEN, TOKEN);
  const bad = `${TOKEN.slice(0, -1)}Z`;
  assert.equal(await runJoin(['fleet.test', `--token=${bad}`], { root: '/opt/fw', node: '/n', uid: 0, fetch: fetchOk, spawn: spawnStub, ...io }), 2);
  assert.equal(await runJoin(['fleet.test', '--token', TOKEN], { root: '/opt/fw', node: '/n', uid: 1000, fetch: fetchOk, spawn: spawnStub, ...io }), 2);
  assert.equal(runs.length, 1);
  const all = said.join('\n');
  assert.equal(all.includes(TOKEN) || all.includes(bad), false, 'a token was repeated back');
  assert.match(all, /--token …/);
});

// ---------------------------------------------------------------------------
// THE INSTALLER, as the box runs it: its join_with_token and write_join_file,
// out of install.sh, under bash, with the real sidecar spending the token
// against a coordinator on loopback. Only the machine's own calls are stubbed
// (chown, install -d, the env file).

const SH = readFileSync(new URL('../install/install.sh', import.meta.url), 'utf8');

function region() {
  const from = SH.indexOf('\nwrite_join_file() {');
  const to = SH.indexOf('\n# --- joining the fleet', from);
  assert.ok(from > 0 && to > from, 'a landmark moved');
  return SH.slice(from + 1, to);
}

/** The installer's closing lines about a box that has not joined, as it prints them at its end. */
function closing() {
  const from = SH.indexOf('\n  if [ -n "$ENROL_URL" ] && [ "${ENROLLED:-0}" != 1 ]; then\n');
  const to = SH.indexOf('\n  fi\n', from);
  assert.ok(from > 0 && to > from, 'a landmark moved');
  return SH.slice(from + 1, to + '\n  fi'.length);
}

/**
 * A coordinator that answers /api/enroll/join with `status`, or none at all.
 * @param {import('node:test').TestContext} t @param {number|null} status
 */
async function coordinator(t, status) {
  if (status === null) return { url: 'http://127.0.0.1:9', seen: [] };
  /** @type {any[]} */
  const seen = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      seen.push({ path: req.url, body: JSON.parse(raw || '{}') });
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(status === 200 ? { ok: true, hostId: 'build-3', fingerprint: 'ab:cd' } : { ok: false, error: { code: 'bad_token' }, text: 'That join token is not one this fleet made.' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(null)));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`, seen };
}

/**
 * @param {import('node:test').TestContext} t
 * @param {{ status: number|null, token?: string, name?: string }} o
 */
async function install(t, { status, token = TOKEN, name = 'build-3' }) {
  const dir = scratch(t);
  const fleet = await coordinator(t, status);
  const env = path.join(dir, 'sidecar.env');
  writeFileSync(env, `FLEETWRIGHT_HOST_KEY=${dir}/state/host-key.json\nFLEETWRIGHT_JOIN_FILE=\n`);
  // EVERY PATH AND ADDRESS THROUGH THE ENVIRONMENT, read quoted: JSON quoting
  // is not shell quoting, and a checkout under a path with a \` or a $ in it
  // would run as a command (CodeQL, "shell command built from environment
  // values"). The script's own text is literals and install.sh's region.
  const script = `
set -euo pipefail
NODE_BIN="$T_NODE"
SIDECAR_ENV="$T_ENV"
SIDECAR_USER=nobody
ENROL_URL="$T_URL"
ENROLLED=0
ok()   { printf ' ok   %s\\n' "$*"; }
warn() { printf ' warn %s\\n' "$*"; }
chown() { :; }
install() { mkdir -p "\${@: -1}"; }
get_env() { sed -n "s/^$2=//p" "$1" | head -1; }
set_env() { sed -i "s|^$2=.*|$2=$3|" "$1"; }
sidecar_tree() { printf /opt/sidecar; }
sidecar_cli() {
  FLEETWRIGHT_SIDECAR_ENV_FILE=/dev/null FLEETWRIGHT_ENROL_QUIET=1 \\
  FLEETWRIGHT_COORDINATOR_URL="$ENROL_URL" \\
  FLEETWRIGHT_HOST_KEY="$(get_env "$SIDECAR_ENV" FLEETWRIGHT_HOST_KEY)" \\
  FLEETWRIGHT_JOIN_FILE="$(get_env "$SIDECAR_ENV" FLEETWRIGHT_JOIN_FILE)" \\
    "$NODE_BIN" "$T_SIDECAR" "$@" </dev/null
}
${region()}
join_with_token
echo "ENROLLED=$ENROLLED"
${closing()}
`;
  const child = spawn('bash', ['-c', script], {
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      FLEETWRIGHT_JOIN_TOKEN: token,
      FLEETWRIGHT_HOST_ID: name,
      T_NODE: process.execPath,
      T_ENV: env,
      T_URL: fleet.url,
      T_SIDECAR: path.join(ROOT, 'bin/fleetwright-sidecar'),
    },
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const code = await new Promise((r) => child.on('close', r));
  return { out, code, dir, seen: fleet.seen, file: path.join(dir, 'state', 'join.json') };
}

test('the installer spends a join token through the sidecar, and never prints it', async (t) => {
  const joined = await install(t, { status: 200 });
  assert.equal(joined.code, 0, joined.out);
  assert.match(joined.out, /ok {3}join token supplied with the command/);
  assert.match(joined.out, /enrolled build-3 at http:\/\/127\.0\.0\.1:\d+, with its join token/);
  assert.match(joined.out, /ENROLLED=1/);
  assert.deepEqual(joined.seen.map((s) => [s.path, s.body.token, s.body.hostId]), [['/api/enroll/join', TOKEN, 'build-3']]);
  assert.equal(existsSync(joined.file), false, 'a spent token was left on disk');
  assert.equal(joined.out.includes(TOKEN), false, `the install printed the token:\n${joined.out}`);
  assert.equal(joined.out.includes(TOKEN.split('_')[2]), false, 'the install printed the token’s secret');
});

test('with no answer the installer leaves the token for the service, 0600, and says it joins once the fleet answers', async (t) => {
  const waiting = await install(t, { status: null });
  assert.equal(waiting.code, 0, waiting.out);
  assert.match(waiting.out, /the fleet did not answer yet; this machine joins once it does/);
  assert.match(waiting.out, /ENROLLED=0/);
  const kept = JSON.parse(readFileSync(waiting.file, 'utf8'));
  assert.deepEqual([kept.token, kept.hostId, kept.coordinator], [TOKEN, 'build-3', 'http://127.0.0.1:9']);
  assert.equal(statSync(waiting.file).mode & 0o777, 0o600);
  assert.match(readFileSync(path.join(waiting.dir, 'sidecar.env'), 'utf8'), /^FLEETWRIGHT_JOIN_FILE=.*\/state\/join\.json$/m);
  assert.equal(waiting.out.includes(TOKEN), false, `the install printed the token:\n${waiting.out}`);
});

test('the installer’s closing lines send nobody for a pin while the sidecar still holds a join token to ask with', async (t) => {
  // "This box has not joined … With a six-digit pin from the app … Until then
  // the sidecar is refused on every try" was printed after a token the fleet
  // had not answered yet, about a box that joins by itself. A lasting
  // machine's first boot said it (scripts/lasting-smoke.mjs), three seconds
  // before its service was let in.
  const waiting = await install(t, { status: null });
  assert.match(waiting.out, /\n {2}This box has not joined http:\/\/127\.0\.0\.1:9 yet: the fleet did not answer its join token\.\n {2}The sidecar keeps the token and asks again until it does, with nobody there\.\n {2}`fleetwright-sidecar doctor` says when it has joined\.\n/);
  assert.doesNotMatch(waiting.out, /six-digit pin|refused on every try/, 'a box that joins by itself was told to get a pin');
  // A token the fleet refused is gone, and that box does need another way in.
  const refused = await install(t, { status: 403 });
  assert.match(refused.out, /This box has not joined http:\/\/127\.0\.0\.1:\d+ yet\. With a six-digit pin from the app:\n {6}sudo -u nobody \/opt\/sidecar\/bin\/fleetwright-sidecar enrol <pin>\n {2}Until then the sidecar is refused on every try\./);
  // And a box that joined is told neither.
  assert.doesNotMatch((await install(t, { status: 200 })).out, /has not joined/);
});

test('a refused or malformed token is said without being repeated', async (t) => {
  const refused = await install(t, { status: 403 });
  assert.match(refused.out, /the fleet refused the join token, so it is spent/);
  assert.equal(existsSync(refused.file), false);
  assert.equal(refused.out.includes(TOKEN), false, refused.out);
  const typo = `${TOKEN}x`;
  const malformed = await install(t, { status: 200, token: typo });
  assert.match(malformed.out, /FLEETWRIGHT_JOIN_TOKEN is not a join token/);
  assert.equal(malformed.seen.length, 0, 'a malformed token was sent');
  assert.equal(existsSync(malformed.file), false);
  assert.equal(malformed.out.includes(typo.slice(4, 30)), false, malformed.out);
});

test('an answer that is not the fleet’s keeps the token: a 502 page is no answer, and a later 200 spends it', async (t) => {
  // Cloudflare's 502 to 524 pages, a captive portal, a proxy's error: the
  // request never reached the coordinator, so the token was never spent, and
  // deleting it left a first-boot machine with nothing to join with and
  // nobody there. Only the fleet's own answer, JSON with a boolean `ok`,
  // spends it.
  const { file, hostKeyFile } = joinFile(t, { v: 1, coordinator: 'https://fleet.test', token: TOKEN, hostId: 'build-3' });
  const { publicJwk } = await generateKeyPair();
  const replies = [
    new Response('<html><body><h1>502 Bad Gateway</h1>cloudflare</body></html>', { status: 502, headers: { 'content-type': 'text/html' } }),
    new Response('{"message":"upstream timed out"}', { status: 504 }),
    new Response(JSON.stringify({ ok: true, hostId: 'build-3' }), { status: 200 }),
  ];
  await assert.rejects(enrolVmOnce({ file, origin: 'https://fleet.test', hostKeyFile, publicJwk, fetchImpl: /** @type {any} */ (async () => replies[0]) }));
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).token, TOKEN, 'a 502 page deleted the token');
  let asked = 0;
  const name = await keepEnrolling({
    file, origin: 'https://fleet.test', hostKeyFile, publicJwk, sleep: async () => {},
    fetchImpl: /** @type {any} */ (async () => replies[1 + Math.min(asked++, 1)]),
  });
  assert.equal(name, 'build-3');
  assert.equal(asked, 2, 'a body without the fleet’s `ok` was taken as an answer');
  assert.equal(existsSync(file), false, 'the spent token was left on disk');
});

test('the fleet’s own refusal is an answer: a 403 bad_token removes the token', async (t) => {
  const { file, hostKeyFile } = joinFile(t, { v: 1, coordinator: 'https://fleet.test', token: TOKEN, hostId: 'build-3' });
  const { publicJwk } = await generateKeyPair();
  const refuse = /** @type {any} */ (async () => new Response(JSON.stringify({ ok: false, error: { code: 'bad_token' }, text: 'That join token is not one this fleet made.' }), { status: 403 }));
  await assert.rejects(enrolVmOnce({ file, origin: 'https://fleet.test', hostKeyFile, publicJwk, fetchImpl: refuse }), /not one this fleet made/);
  assert.equal(existsSync(file), false);
});
