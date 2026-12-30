// Where the deploy puts each Worker, run as the workflow runs it.
//
//   node --test test/deploy-hosts.test.js
//
// The deploy found the fleet's hostname with a regex over the first
// `custom_domain = true` route in the coordinator's config, and routed the
// minter's key path and the relays there. Once the coordinator answers its
// fleets on a wildcard route, that regex finds nothing, and both routes would
// silently not deploy: boxes in signers mode then refuse every intent for want
// of a key list (CONTRACT-T §12, risk 4). So production names its legacy host
// in FLEETWRIGHT_LEGACY_HOST, the tenant domain's routes are added only when
// Cloudflare holds the zone, and a check after the deploy asks for the key
// where boxes ask for it.
//
// THE STEPS THEMSELVES, NOT A COPY. Each test takes a step's `run:` out of
// .github/workflows/worker.yml and runs it under the shell GitHub uses, in a
// directory holding copies of worker/'s configs, with `npx`, `npm`, `curl` and
// `sleep` stubbed on PATH. The stubs answer what Cloudflare would and write
// down every call, and the `npx wrangler deploy` stub keeps the config it was
// handed, so what is asserted is the routes each Worker was deployed with.
// Nothing here reaches Cloudflare: CLOUDFLARE_API_TOKEN is a placeholder and
// curl is the stub.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { readSettingDate } from '../src/fleet/coordinator/tenants.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WORKFLOW = /** @type {any} */ (load(readFileSync(path.join(ROOT, '.github/workflows/worker.yml'), 'utf8')));
const CONFIGS = ['wrangler.toml', 'wrangler.production.toml', 'wrangler.minter.toml', 'wrangler.relay.toml', 'wrangler.demo.toml'];

/** @param {string} name */
function stepRun(name) {
  const step = WORKFLOW.jobs.deploy.steps.find((/** @type {any} */ s) => s.name === name);
  assert.ok(step, `worker.yml's deploy job has no step named "${name}"`);
  assert.ok(!String(step.run).includes('${{'), `"${name}" puts an expression in its script; this runner would not expand it`);
  return String(step.run);
}

// Stubs, in Node so they parse what they are handed rather than guess.
const NPX = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const at = args.indexOf('--config');
const config = at >= 0 ? args[at + 1] : 'wrangler.toml';
let text = null;
try { text = fs.readFileSync(config, 'utf8'); } catch {}
if (args.includes('put')) fs.readFileSync(0);
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ tool: 'npx', args, config, text }) + '\\n');
// A deploy that fails, for the config whose text names STUB_FAIL.
if (process.env.STUB_FAIL && args.includes('deploy') && String(text).includes(process.env.STUB_FAIL)) process.exit(1);
`;
const CURL = `#!/usr/bin/env node
const fs = require('fs');
const url = process.argv.slice(2).find((a) => a.startsWith('https://'));
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ tool: 'curl', url, args: process.argv.slice(2) }) + '\\n');
const u = new URL(url);
const say = (body) => { process.stdout.write(typeof body === 'string' ? body : JSON.stringify(body)); process.exit(0); };
if (u.hostname === 'api.cloudflare.com' && u.pathname.endsWith('/zones')) {
  const status = JSON.parse(process.env.STUB_ZONES || '{}')[u.searchParams.get('name')];
  say({ success: true, result: status ? [{ name: u.searchParams.get('name'), status }] : [] });
}
if (u.hostname === 'api.cloudflare.com' && u.pathname.endsWith('/workers/scripts')) {
  say({ success: true, result: ['fleetwright-minter', 'push-apn-relay', 'fleetwright-relay'].map((id) => ({ id })) });
}
if (u.hostname === 'push.consultinc.group') say({ info: { title: 'push-apn-relay' } });
if (u.pathname === '/.well-known/fleetwright-minter') {
  const body = JSON.parse(process.env.STUB_KEYS || '{}')[u.hostname];
  if (body) say(body);
}
process.stderr.write('curl: (22) The requested URL returned error: 404\\n');
process.exit(22);
`;

/**
 * One step of the deploy job, in a fresh copy of worker/'s configs.
 *
 * @param {string} name the step's name in worker.yml
 * @param {{ config?: string, write?: Record<string, string>, zones?: Record<string, string>,
 *   keys?: Record<string, object>, env?: Record<string, string> }} o
 *   `write` puts configs of the test's own beside the committed ones;
 *   `zones` is what Cloudflare lists, by name, with each zone's status;
 *   `keys` is what each host answers at the minter's key path
 */
function run(name, o = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'deploy-hosts-'));
  try {
    const work = path.join(dir, 'worker');
    const bin = path.join(dir, 'bin');
    mkdirSync(work);
    mkdirSync(bin);
    for (const c of CONFIGS) copyFileSync(path.join(ROOT, 'worker', c), path.join(work, c));
    for (const [file, text] of Object.entries(o.write ?? {})) writeFileSync(path.join(work, file), text);
    for (const [tool, body] of [['npx', NPX], ['curl', CURL], ['npm', '#!/bin/sh\nexit 0\n'], ['sleep', '#!/bin/sh\nexit 0\n']]) {
      writeFileSync(path.join(bin, tool), body);
      chmodSync(path.join(bin, tool), 0o755);
    }
    const log = path.join(dir, 'calls.jsonl');
    writeFileSync(log, '');
    writeFileSync(path.join(dir, 'step.sh'), stepRun(name));
    const res = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', path.join(dir, 'step.sh')], {
      cwd: work,
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: dir,
        GITHUB_WORKSPACE: ROOT,
        GITHUB_OUTPUT: path.join(dir, 'output'),
        GITHUB_STEP_SUMMARY: path.join(dir, 'summary'),
        CLOUDFLARE_API_TOKEN: 'placeholder-not-a-token',
        CLOUDFLARE_ACCOUNT_ID: 'placeholder-account',
        WRANGLER_CONFIG: o.config ?? 'wrangler.production.toml',
        STUB_LOG: log,
        STUB_ZONES: JSON.stringify(o.zones ?? {}),
        STUB_KEYS: JSON.stringify(o.keys ?? {}),
        ...o.env,
      },
    });
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    // The copies a step makes of the configs, which it is meant to remove.
    const leftover = readdirSync(work).filter((f) => f.startsWith('.wrangler.'));
    return { status: res.status, out: `${res.stdout}${res.stderr}`, calls, leftover };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Is this, the inside of a `routes = [...]` block, a list of inline tables
 * the way wrangler will read it: commas between, one allowed after the last,
 * and nothing else but space between them? Anything else is a config the
 * deploy would refuse.
 *
 * IN ONE PASS. It was /^\s*(\{[^{}]*\}\s*,?\s*)*$/, whose optional comma
 * left two runs of space side by side inside a repeated group, so a long run
 * of tables could be split every way before the match failed (CodeQL,
 * "Inefficient regular expression", alert 86). Then each table was made the
 * letter T and held to /^(?:T,?)*$/, which also took a T written between the
 * tables. Now the text between tables is cut out whole, and each piece, space
 * taken out, must be nothing, or a comma after a table.
 *
 * @param {string} inside
 */
function inlineTables(inside) {
  const [before, ...between] = inside.split(/\{[^{}]*\}/);
  const bare = (/** @type {string} */ s) => s.replace(/\s+/g, '');
  return bare(before) === '' && between.every((s) => bare(s) === '' || bare(s) === ',');
}

/**
 * Every Worker deployed, by script name, and the routes its config carried,
 * each as `pattern [zone]` or `pattern (custom domain)`.
 *
 * @param {any[]} calls
 */
function deployed(calls) {
  /** @type {Record<string, string[]>} */
  const out = {};
  for (const c of calls) {
    if (c.tool !== 'npx' || c.args[1] !== 'deploy') continue;
    const script = /^name = "([^"]+)"/m.exec(c.text)?.[1];
    assert.ok(script, `wrangler deploy was handed ${c.config}, which names no script`);
    const block = /^routes = \[([\s\S]*?)\]/m.exec(c.text);
    const routes = [];
    if (block) {
      // TOML THE WAY WRANGLER WILL READ IT (`inlineTables`).
      assert.ok(inlineTables(block[1]), `${c.config}'s routes are not a list of inline tables:\n${block[1]}`);
      for (const [, table] of block[1].matchAll(/\{([^{}]*)\}/g)) {
        const pattern = /pattern = "([^"]+)"/.exec(table)?.[1];
        const zone = /zone_name = "([^"]+)"/.exec(table)?.[1];
        routes.push(/custom_domain = true/.test(table) ? `${pattern} (custom domain)` : `${pattern} [${zone}]`);
      }
    }
    out[script] = routes.sort();
  }
  return out;
}

/** The `--var` values one script was deployed with. @param {any[]} calls @param {string} script */
function varsOf(calls, script) {
  const c = calls.find((x) => x.tool === 'npx' && x.args[1] === 'deploy' && new RegExp(`^name = "${script}"`, 'm').test(x.text));
  return (c?.args ?? []).filter((/** @type {string} */ a, /** @type {number} */ i, /** @type {string[]} */ all) => all[i - 1] === '--var');
}

const PRODUCTION = readFileSync(path.join(ROOT, 'worker/wrangler.production.toml'), 'utf8');
/** Production's config with its custom domain gone, so a regex over the routes finds nothing. */
const NO_CUSTOM_DOMAIN = { 'wrangler.nodomain.toml': PRODUCTION.replace(/^routes = \[\n[^\]]*\]\n/m, '') };
/** The fork-safe config, given a domain of the fork's own the way its comment says to. */
const FORK_DOMAIN = {
  'wrangler.toml': readFileSync(path.join(ROOT, 'worker/wrangler.toml'), 'utf8')
    .replace(/^(main = .*)$/m, '$1\nroutes = [\n  { pattern = "fleet.example.org", custom_domain = true }\n]'),
};

/** Production's config in tenant mode with no legacy fleet named at all. */
const NO_LEGACY = { 'wrangler.nolegacy.toml': PRODUCTION.replace(/^FLEETWRIGHT_LEGACY_(HOST|TENANT|OBJECT) = .*\n/gm, '') };

const LEGACY_ZONE = { 'thetech.network': 'active' };
const BOTH_ZONES = { 'thetech.network': 'active', 'fltwrt.com': 'active' };

test('production routes the minter and the relays on its legacy host from the setting, not from a custom_domain line', () => {
  assert.notEqual(NO_CUSTOM_DOMAIN['wrangler.nodomain.toml'], PRODUCTION, 'production no longer has the routes block this cuts');
  for (const o of [{ config: 'wrangler.production.toml' }, { config: 'wrangler.nodomain.toml', write: NO_CUSTOM_DOMAIN }]) {
    const deploy = run('Deploy', { ...o, zones: LEGACY_ZONE });
    assert.equal(deploy.status, 0, `${o.config}: ${deploy.out}`);
    assert.deepEqual(deployed(deploy.calls)['fleetwright-minter'], ['fleet.thetech.network/.well-known/fleetwright-minter [thetech.network]'], o.config);
    // And told which fleet FLEETWRIGHT_GITHUB_MINT_OWNERS is the list of, so
    // that list stays the legacy fleet's and no other's (src/fleet/minter/answer.js).
    assert.ok(varsOf(deploy.calls, 'fleetwright-minter').includes('FLEETWRIGHT_LEGACY_TENANT:bbb'), o.config);

    const relays = run('Deploy the relays', { ...o, zones: LEGACY_ZONE });
    assert.equal(relays.status, 0, `${o.config}: ${relays.out}`);
    assert.deepEqual(deployed(relays.calls)['fleetwright-relay'], ['fleet.thetech.network/relay/* [thetech.network]'], o.config);
  }
});

test('until fltwrt.com is an active zone in the account, every Worker keeps exactly the routes it had, and says why', () => {
  for (const zones of [LEGACY_ZONE, { ...LEGACY_ZONE, 'fltwrt.com': 'pending' }]) {
    const deploy = run('Deploy', { zones, env: { SIGNING_HOST: 'sign.fltwrt.com' } });
    assert.equal(deploy.status, 0, deploy.out);
    assert.deepEqual(deployed(deploy.calls), {
      'fleetwright-minter': ['fleet.thetech.network/.well-known/fleetwright-minter [thetech.network]'],
      'agent-fleet-coordinator': ['fleet.thetech.network (custom domain)'],
      'fleetwright-demo': ['fleetdemo.thetech.network (custom domain)'],
    });
    assert.match(deploy.out, /::notice::fltwrt\.com is (not a zone|in this Cloudflare account but pending)/);
    // A signing page under a zone the account does not hold yet would fail the
    // minter's routed deploy, and the fallback deploys it with no route at
    // all, key path included. So it waits, and says so.
    assert.match(deploy.out, /::notice::FLEETWRIGHT_SIGNING_HOST is sign\.fltwrt\.com/);
    assert.ok(!varsOf(deploy.calls, 'fleetwright-minter').some((v) => v.startsWith('FLEETWRIGHT_SIGNING_HOST:')));
    // Nor a domain a fleet may move to, so the minter signs no move.
    assert.ok(!varsOf(deploy.calls, 'fleetwright-minter').some((v) => v.startsWith('FLEETWRIGHT_TENANT_DOMAIN:')));
    assert.deepEqual(deploy.leftover, [], 'the copies of the configs are left behind');

    const relays = run('Deploy the relays', { zones });
    assert.equal(relays.status, 0, relays.out);
    assert.deepEqual(deployed(relays.calls)['fleetwright-relay'], ['fleet.thetech.network/relay/* [thetech.network]']);
    // Not told the domain, so its auth host's paths are not found.
    assert.ok(!varsOf(relays.calls, 'fleetwright-relay').some((v) => v.startsWith('FLEETWRIGHT_TENANT_DOMAIN:')));
  }
});

test('the bare fltwrt.com goes on the demo Worker only when the owner turns it on, because it takes the name over', () => {
  // OFF: what a deploy has always done, and nothing is put on the bare name.
  const off = run('Deploy', { zones: BOTH_ZONES, env: { SIGNING_HOST: 'sign.fltwrt.com' } });
  assert.equal(off.status, 0, off.out);
  assert.ok(!deployed(off.calls)['fleetwright-demo'].includes('fltwrt.com (custom domain)'), 'the bare name was taken over unasked');
  // ON (FLEETWRIGHT_APEX_DEMO=1): the product page and /privacy answer there.
  const on = run('Deploy', { zones: BOTH_ZONES, env: { SIGNING_HOST: 'sign.fltwrt.com', FLEETWRIGHT_APEX_DEMO: '1' } });
  assert.equal(on.status, 0, on.out);
  assert.deepEqual(deployed(on.calls)['fleetwright-demo'], ['demo.fltwrt.com/* [fltwrt.com]', 'fleetdemo.thetech.network (custom domain)', 'fltwrt.com (custom domain)']);
  // And told it is there, so it answers its pages on it and nothing else.
  assert.ok(varsOf(on.calls, 'fleetwright-demo').includes('FLEETWRIGHT_PAGES_HOST:fltwrt.com'));
  assert.deepEqual(varsOf(off.calls, 'fleetwright-demo'), []);
});

test('the demo Worker is told to count visits only for a key the owner set, and the coordinator never is', () => {
  const KEY = 'pub_01MB25J2ASCQYENXJTEFDXRFZW';
  const on = run('Deploy', { zones: BOTH_ZONES, env: { SIGNING_HOST: 'sign.fltwrt.com', FLEETWRIGHT_APEX_DEMO: '1', FLEETWRIGHT_EYEBALLED_KEY: KEY } });
  assert.equal(on.status, 0, on.out);
  assert.deepEqual(varsOf(on.calls, 'fleetwright-demo'), ['FLEETWRIGHT_PAGES_HOST:fltwrt.com', `FLEETWRIGHT_EYEBALLED_KEY:${KEY}`]);
  assert.ok(!varsOf(on.calls, 'agent-fleet-coordinator').some((v) => v.includes('EYEBALLED')));
  // A value that is no key is said, and the page is deployed without it.
  const wrong = run('Deploy', { zones: BOTH_ZONES, env: { SIGNING_HOST: 'sign.fltwrt.com', FLEETWRIGHT_EYEBALLED_KEY: 'prj_01MB25J2ASCQYENXJTEFDXRFZW' } });
  assert.equal(wrong.status, 0, wrong.out);
  assert.deepEqual(varsOf(wrong.calls, 'fleetwright-demo'), []);
  assert.match(wrong.out, /::warning::FLEETWRIGHT_EYEBALLED_KEY is not/);
});

test('a demo deploy that fails names the bare domain only when FLEETWRIGHT_APEX_DEMO is 1, as the deploy itself does', () => {
  const said = (/** @type {string} */ value) => {
    const r = run('Deploy', { zones: BOTH_ZONES, env: { SIGNING_HOST: 'sign.fltwrt.com', FLEETWRIGHT_APEX_DEMO: value, STUB_FAIL: 'fleetwright-demo' } });
    const line = r.out.split('\n').find((l) => l.startsWith('::error::The demo Worker did not deploy'));
    assert.ok(line, r.out);
    return line;
  };
  assert.match(said('1'), /did not deploy, with the bare fltwrt\.com as its Custom Domain\./);
  // "0" is off, here as in the deploy: it said "with the bare fltwrt.com" for it.
  for (const off of ['0', '']) assert.doesNotMatch(said(off), /Custom Domain/, JSON.stringify(off));
});

test('with fltwrt.com active, the Workers get the routes CONTRACT-T §2.2 lists, beside the legacy ones', () => {
  const deploy = run('Deploy', { zones: BOTH_ZONES, env: { SIGNING_HOST: 'sign.fltwrt.com' } });
  assert.equal(deploy.status, 0, deploy.out);
  const relays = run('Deploy the relays', { zones: BOTH_ZONES });
  assert.equal(relays.status, 0, relays.out);
  assert.deepEqual({ ...deployed(deploy.calls), ...deployed(relays.calls) }, {
    'agent-fleet-coordinator': [
      '*.fltwrt.com/* [fltwrt.com]',
      'fleet.thetech.network (custom domain)',
      'ops.fltwrt.com/* [fltwrt.com]',
    ],
    'fleetwright-minter': [
      '*.fltwrt.com/.well-known/fleetwright-minter [fltwrt.com]',
      'fleet.thetech.network/.well-known/fleetwright-minter [thetech.network]',
      'sign.fltwrt.com (custom domain)',
      // The route that keeps the coordinator's wildcard off the signing page.
      'sign.fltwrt.com/* [fltwrt.com]',
    ],
    'fleetwright-demo': [
      'demo.fltwrt.com/* [fltwrt.com]',
      'fleetdemo.thetech.network (custom domain)',
    ],
    'fleetwright-relay': [
      'auth.fltwrt.com/* [fltwrt.com]',
      'fleet.thetech.network/relay/* [thetech.network]',
    ],
  });
  // The signing page is told whose fleets may open it: the legacy origin
  // first, and every fleet's own address under the domain (the tenant
  // suffix rule, sign-page.js). Production names the auth host, and the
  // minter's signing page follows it there.
  const minterVars = varsOf(deploy.calls, 'fleetwright-minter');
  assert.ok(minterVars.includes('FLEETWRIGHT_FLEET_ORIGIN:https://fleet.thetech.network,https://*.fltwrt.com'), minterVars.join(' '));
  assert.deepEqual(minterVars.filter((v) => v.startsWith('FLEETWRIGHT_AUTH_HOST:')), ['FLEETWRIGHT_AUTH_HOST:auth.fltwrt.com'], minterVars.join(' '));
  // The auth host's half forwards into the domain it is routed under.
  assert.ok(varsOf(relays.calls, 'fleetwright-relay').includes('FLEETWRIGHT_TENANT_DOMAIN:fltwrt.com'));
  // And the minter signs a fleet's move only to its own address under it.
  assert.ok(minterVars.includes('FLEETWRIGHT_TENANT_DOMAIN:fltwrt.com'), minterVars.join(' '));
  assert.deepEqual(deploy.leftover, [], 'the copies of the configs are left behind');

  // The rollback is that one line deleted, and the minter's signing page
  // follows it back to every fleet's own address.
  const switched = run('Deploy', {
    zones: BOTH_ZONES,
    env: { SIGNING_HOST: 'sign.fltwrt.com' },
    write: { 'wrangler.production.toml': PRODUCTION.replace(/^FLEETWRIGHT_AUTH_HOST = .*\n/m, '') },
  });
  assert.equal(switched.status, 0, switched.out);
  assert.ok(!varsOf(switched.calls, 'fleetwright-minter').some((v) => v.startsWith('FLEETWRIGHT_AUTH_HOST:')), 'the minter was told an auth host the config no longer sets');

  // Any name but auth.<domain> is one nothing answers: not passed on, and said.
  const misnamed = run('Deploy', {
    zones: BOTH_ZONES,
    env: { SIGNING_HOST: 'sign.fltwrt.com' },
    write: { 'wrangler.production.toml': PRODUCTION.replace(/^FLEETWRIGHT_AUTH_HOST = .*$/m, 'FLEETWRIGHT_AUTH_HOST = "login.fltwrt.com"') },
  });
  assert.equal(misnamed.status, 0, misnamed.out);
  assert.ok(!varsOf(misnamed.calls, 'fleetwright-minter').some((v) => v.startsWith('FLEETWRIGHT_AUTH_HOST:')), 'the minter was told an auth host nothing answers');
  assert.match(misnamed.out, /::warning::FLEETWRIGHT_AUTH_HOST is login\.fltwrt\.com, but the only auth host this coordinator answers is auth\.fltwrt\.com/);

  // Read as the coordinator reads it (tenants.js, authHostOf): case and
  // trailing dots are the same name, and it is passed on as the one name.
  const spelled = run('Deploy', {
    zones: BOTH_ZONES,
    env: { SIGNING_HOST: 'sign.fltwrt.com' },
    write: { 'wrangler.production.toml': PRODUCTION.replace(/^FLEETWRIGHT_AUTH_HOST = .*$/m, 'FLEETWRIGHT_AUTH_HOST = "AUTH.fltwrt.com.."') },
  });
  assert.equal(spelled.status, 0, spelled.out);
  assert.deepEqual(varsOf(spelled.calls, 'fleetwright-minter').filter((v) => v.startsWith('FLEETWRIGHT_AUTH_HOST:')), ['FLEETWRIGHT_AUTH_HOST:auth.fltwrt.com']);
  assert.doesNotMatch(spelled.out, /::warning::FLEETWRIGHT_AUTH_HOST/);
});

test('a fork still finds its own host in its custom_domain line, and never asks about fltwrt.com', () => {
  const zones = { 'example.org': 'active', 'fltwrt.com': 'active' };
  const deploy = run('Deploy', { config: 'wrangler.toml', write: FORK_DOMAIN, zones });
  assert.equal(deploy.status, 0, deploy.out);
  assert.deepEqual(deployed(deploy.calls), {
    'fleetwright-minter': ['fleet.example.org/.well-known/fleetwright-minter [example.org]'],
    'agent-fleet-coordinator': ['fleet.example.org (custom domain)'],
    'fleetwright-demo': ['fleetdemo.thetech.network (custom domain)'],
  });
  const relays = run('Deploy the relays', { config: 'wrangler.toml', write: FORK_DOMAIN, zones });
  assert.equal(relays.status, 0, relays.out);
  assert.deepEqual(deployed(relays.calls)['fleetwright-relay'], ['fleet.example.org/relay/* [example.org]']);
  for (const { calls } of [deploy, relays]) {
    assert.ok(!calls.some((c) => c.tool === 'curl' && /fltwrt/.test(c.url)), 'a fork asked Cloudflare about our tenant domain');
  }

  // A fork holds one fleet, and its minter is told no legacy one.
  assert.ok(!varsOf(deploy.calls, 'fleetwright-minter').some((v) => v.startsWith('FLEETWRIGHT_LEGACY_TENANT:')));

  // And the fork config as committed, which names no host: the minter gets no
  // route, as before, and the relays are not deployed at all.
  const bare = run('Deploy', { config: 'wrangler.toml', zones });
  assert.equal(bare.status, 0, bare.out);
  assert.deepEqual(deployed(bare.calls)['fleetwright-minter'], []);
  const bareRelays = run('Deploy the relays', { config: 'wrangler.toml', zones });
  assert.equal(bareRelays.status, 0, bareRelays.out);
  assert.deepEqual(deployed(bareRelays.calls), {});
});

test('after the deploy, the job fails unless the minter\'s key answers on the legacy host and, with the zone, on bbb.fltwrt.com', () => {
  const KEY = { ok: true, v: 1, key: 'deposit-public-half' };
  const step = "The minter's key answers on the fleet's addresses";
  const asked = (/** @type {any[]} */ calls) => [...new Set(calls.filter((c) => c.tool === 'curl' && c.url.endsWith('/.well-known/fleetwright-minter')).map((c) => new URL(c.url).hostname))];
  /** @type {[string, Parameters<typeof run>[1], number, string[], RegExp|null][]} */
  const cases = [
    ['no zone yet, the legacy host answers', { zones: LEGACY_ZONE, keys: { 'fleet.thetech.network': KEY } }, 0, ['fleet.thetech.network'], null],
    ['no zone yet, the coordinator answers the legacy host instead', { zones: LEGACY_ZONE, keys: {} }, 1, ['fleet.thetech.network'], /::error::https:\/\/fleet\.thetech\.network\/\.well-known\/fleetwright-minter does not answer/],
    ['zone, both answer the same key', { zones: BOTH_ZONES, keys: { 'fleet.thetech.network': KEY, 'bbb.fltwrt.com': KEY } }, 0, ['fleet.thetech.network', 'bbb.fltwrt.com'], null],
    ['zone, the tenant address has no minter route', { zones: BOTH_ZONES, keys: { 'fleet.thetech.network': KEY } }, 1, ['fleet.thetech.network', 'bbb.fltwrt.com'], /::error::https:\/\/bbb\.fltwrt\.com\/\.well-known\/fleetwright-minter does not answer/],
    ['zone, a different key on the tenant address', { zones: BOTH_ZONES, keys: { 'fleet.thetech.network': KEY, 'bbb.fltwrt.com': { ...KEY, key: 'another' } } }, 1, ['fleet.thetech.network', 'bbb.fltwrt.com'], /::error::https:\/\/bbb\.fltwrt\.com\/\S+ answers a different key/],
    ['an error from the minter is not its key', { zones: LEGACY_ZONE, keys: { 'fleet.thetech.network': { ok: false, error: { code: 'no_deposit_key' } } } }, 1, ['fleet.thetech.network'], /::error::https:\/\/fleet\.thetech\.network\/\S+ does not answer/],
    ['a fork with one fleet is not checked', { config: 'wrangler.toml', zones: LEGACY_ZONE }, 0, [], null],
    // Tenant mode with no legacy fleet: no address to ask, and the zone's
    // routes unchecked, is a failure and not a quiet pass.
    ['zone, and no legacy fleet to ask', { config: 'wrangler.nolegacy.toml', write: NO_LEGACY, zones: BOTH_ZONES }, 1, [], /::error::fltwrt\.com is active, but this config names no legacy fleet/],
    ['no zone, and no legacy fleet', { config: 'wrangler.nolegacy.toml', write: NO_LEGACY, zones: LEGACY_ZONE }, 0, [], null],
  ];
  for (const [label, o, status, hosts, error] of cases) {
    const r = run(step, o);
    assert.equal(r.status, status, `${label}: ${r.out}`);
    assert.deepEqual(asked(r.calls), hosts, label);
    if (error) assert.match(r.out, error, label);
    else assert.doesNotMatch(r.out, /::error::/, label);
  }
  // The www name is not routed by this round, and the check says so when the zone is there.
  const zone = run(step, { zones: BOTH_ZONES, keys: { 'fleet.thetech.network': KEY, 'bbb.fltwrt.com': KEY } });
  assert.match(zone.out, /::notice::www\.fltwrt\.com has no route of its own yet/);
  assert.doesNotMatch(run(step, { zones: LEGACY_ZONE, keys: { 'fleet.thetech.network': KEY } }).out, /www\./);
});

test('asking Cloudflare about a zone gives up after twenty seconds rather than holding the deploy', () => {
  const r = run('Deploy', { zones: BOTH_ZONES });
  assert.equal(r.status, 0, r.out);
  const asked = r.calls.filter((c) => c.tool === 'curl' && /\/zones\?/.test(c.url));
  assert.ok(asked.length > 0, 'no zone was asked about, so nothing was checked');
  for (const c of asked) {
    const at = c.args.indexOf('--max-time');
    assert.ok(at >= 0 && Number(c.args[at + 1]) > 0, `asked with no time limit: ${c.args.join(' ')}`);
  }
});

// THE SHAPE CHECK ITSELF. Every config above is a list it takes, so what it
// refuses is pinned here: the one-pass check that replaced the backtracking
// pattern took a literal T between the tables, which the pattern refused.
test('the routes check takes a list of inline tables and nothing else, and reads a long one in one pass', () => {
  /** @type {Array<[string, boolean]>} */
  const cases = [
    ['', true],
    ['\n  { pattern = "a", zone_name = "z" }\n', true],
    ['{ pattern = "a" }, { pattern = "b" },', true],
    ['{ pattern = "a" }\n\t{ pattern = "b" }', true],
    ['T', false],
    ['{ pattern = "a" }, T', false],
    [' T ,{ pattern = "a" }', false],
    [',{ pattern = "a" }', false],
    ['{ pattern = "a" },,{ pattern = "b" }', false],
    ['{ pattern = "a" } "b"', false],
    ['{ pattern = { "a" } }', false],
  ];
  for (const [inside, takes] of cases) assert.equal(inlineTables(inside), takes, JSON.stringify(inside));

  // A hundred thousand tables with runs of space between, refused at the
  // very end: the pattern this replaced would try every split of them.
  const long = `${Array.from({ length: 100_000 }, () => '{ pattern = "a" }').join(' \t,\t ')} \t \tx`;
  const started = performance.now();
  assert.equal(inlineTables(long), false);
  assert.equal(inlineTables(long.slice(0, -1)), true);
  assert.ok(performance.now() - started < 2_000, 'a long list of routes took seconds to check');
});

// THE LEGACY FLEET'S MOVE WAITS FOR ITS SIGN-INS (docs/tenancy.md, "Moving to
// fltwrt.com"): moved, the fleet hands out its own address, whose sign-ins
// come back through the auth host, so a config that sets one without the other
// is refused before any Worker is deployed. And a date that is not one, which
// the coordinator would read as no move at all while somebody believed it on.
test('the deploy refuses FLEETWRIGHT_LEGACY_MOVED without FLEETWRIGHT_AUTH_HOST or an active tenant zone, or with a date that is not one, before deploying anything', () => {
  // The committed config names the auth host (owner step 11, which has
  // happened); each case here says for itself whether it has one.
  const withLines = (/** @type {string} */ lines) => ({ 'wrangler.production.toml': PRODUCTION.replace(/^FLEETWRIGHT_AUTH_HOST = .*\n/m, '').replace(/^FLEETWRIGHT_LEGACY_OBJECT = .*$/m, `$&\n${lines}`) });
  const moved = run('Deploy', { zones: BOTH_ZONES, write: withLines('FLEETWRIGHT_LEGACY_MOVED = "2027-01-04"') });
  assert.notEqual(moved.status, 0, moved.out);
  assert.match(moved.out, /::error::FLEETWRIGHT_LEGACY_MOVED is set and FLEETWRIGHT_AUTH_HOST is not/);
  assert.deepEqual(deployed(moved.calls), {}, 'a Worker was deployed with the move and no auth host');

  const typo = run('Deploy', { zones: BOTH_ZONES, write: withLines('FLEETWRIGHT_AUTH_HOST = "auth.fltwrt.com"\nFLEETWRIGHT_LEGACY_MOVED = "next tuesday"') });
  assert.notEqual(typo.status, 0, typo.out);
  assert.match(typo.out, /::error::FLEETWRIGHT_LEGACY_MOVED is "next tuesday", which is not a date/);
  // Nor a day the calendar does not have, which the coordinator would not read either.
  // Each read as unset by the Worker's own reader, which the deploy runs.
  for (const day of ['2027-02-30', '2027-13-45', '2027-01-04t24:00z']) {
    assert.equal(readSettingDate(day), null, `${day} is read as a date by the Worker`);
    const impossible = run('Deploy', { zones: BOTH_ZONES, write: withLines(`FLEETWRIGHT_AUTH_HOST = "auth.fltwrt.com"\nFLEETWRIGHT_LEGACY_MOVED = "${day}"`) });
    assert.notEqual(impossible.status, 0, impossible.out);
    assert.ok(impossible.out.includes(`::error::FLEETWRIGHT_LEGACY_MOVED is "${day}", which is not a date`), impossible.out);
    assert.deepEqual(deployed(impossible.calls), {}, `a Worker was deployed moving on ${day}`);
  }

  // No active tenant zone: the minter would be told no domain and sign no move.
  const noZone = run('Deploy', { zones: { 'thetech.network': 'active', 'fltwrt.com': 'pending' }, write: withLines('FLEETWRIGHT_AUTH_HOST = "auth.fltwrt.com"\nFLEETWRIGHT_LEGACY_MOVED = "2027-01-04"') });
  assert.notEqual(noZone.status, 0, noZone.out);
  assert.match(noZone.out, /::error::FLEETWRIGHT_LEGACY_MOVED is set and fltwrt\.com is not an active zone/);
  assert.deepEqual(deployed(noZone.calls), {}, 'a Worker was deployed moving to a zone that is not active');

  const ready = run('Deploy', { zones: BOTH_ZONES, write: withLines('FLEETWRIGHT_AUTH_HOST = "auth.fltwrt.com"\nFLEETWRIGHT_LEGACY_MOVED = "2027-01-04"') });
  assert.equal(ready.status, 0, ready.out);
  assert.ok(deployed(ready.calls)['agent-fleet-coordinator'], 'the coordinator was not deployed');
});
