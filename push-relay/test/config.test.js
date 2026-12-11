// The configuration the terms depend on, read as it is committed: the
// Worker's observability is off and it has no binding but its one Durable
// Object; the job that tests it deploys nothing and holds no secret; the
// deploy runs only from main, only once the owner has turned it on, and puts
// exactly the app's secrets, from stdin.
//
// THE WORKFLOW IS FLEETWRIGHT'S while this relay lives in its push-relay/
// directory: .github/workflows/worker.yml, two directories up. When it moves
// to a repository of its own, these tests move back to its own workflows.
//
//   npm test -- test/config.test.js
//
// Read as text, because these are the bytes Cloudflare and GitHub act on, and
// a rename that keeps them is no change to what is promised.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { load } from 'js-yaml';

import { APPS, loadApps } from '../src/apps.js';

const read = (/** @type {string} */ path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
/** A file without its comment lines, which name the things it must not have. @param {string} path */
const code = (path) => read(path).split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
const settings = code('wrangler.toml');
const workflow = /** @type {any} */ (load(read('../.github/workflows/worker.yml')));
/** Every step of a job, as written. @param {string} job @returns {any[]} */
const steps = (job) => workflow.jobs[job].steps;
/** The deploy job's step that deploys this relay. */
const deployStep = steps('deploy').find((s) => s.name === 'Deploy push-apn-relay');
/** And the one before it that derives the owner's public key, the only step the private one reaches. */
const inviteStep = steps('deploy').find((s) => s.id === 'invite');

test('observability is off, so no request URL or log line is kept by the platform', () => {
  assert.match(settings, /^\[observability\]\nenabled = false$/m);
});

test('the Worker has its one Durable Object and no other binding, and is reachable only at its domain', () => {
  // A new table here is a new place something could be kept: TERMS.md first.
  const tables = [...settings.matchAll(/^\[\[?([^\]]+)\]\]?$/gm)].map((m) => m[1]).sort();
  assert.deepEqual(tables, ['durable_objects.bindings', 'migrations', 'observability']);
  assert.match(settings, /^name = "RELAY"\nclass_name = "RelayState"$/m);
  assert.match(settings, /^workers_dev = false$/m);
  assert.match(settings, /^preview_urls = false$/m);
  assert.match(settings, /^routes = \[ \{ pattern = "push\.consultinc\.group", custom_domain = true \} \]$/m);
  const keys = [...settings.split(/^\[/m)[0].matchAll(/^([a-z_]+) =/gm)].map((m) => m[1]).sort();
  assert.deepEqual(keys, ['compatibility_date', 'main', 'name', 'preview_urls', 'routes', 'workers_dev'], 'a top-level setting such as vars was added');
});

test('the job that tests it deploys nothing and holds no secret', () => {
  const job = workflow.jobs['push-relay'];
  assert.equal(job.defaults?.run?.['working-directory'], 'push-relay');
  assert.doesNotMatch(JSON.stringify(job), /secrets\./, 'the test job reads a secret');
  for (const step of job.steps) {
    if (typeof step.run !== 'string') continue;
    assert.doesNotMatch(step.run, /wrangler (deploy|secret|versions|rollback)/, step.run);
    if (/\bnpm (ci|install)\b/.test(step.run)) assert.match(step.run, /--ignore-scripts/, step.run);
  }
  // And the deploy waits on it, so what is deployed is what passed.
  assert.deepEqual([workflow.jobs.deploy.needs].flat().sort(), ['check', 'push-relay']);
});

test('it is deployed only from main, only once the owner turns it on, and installs without packages\' scripts', () => {
  assert.equal(workflow.jobs.deploy.if, "github.ref == 'refs/heads/main' && github.event_name != 'pull_request'");
  assert.equal(workflow.jobs.deploy.environment, 'production');
  assert.ok(deployStep, 'no deploy step works in push-relay/');
  assert.equal(deployStep['working-directory'], 'push-relay');
  assert.match(deployStep.if, /vars\.FLEETWRIGHT_PUSH_RELAY == '1'/, 'deployed without the owner turning it on');
  assert.match(deployStep.run, /npm ci --ignore-scripts/);
  // No other step of the workflow touches this Worker.
  for (const [name, job] of Object.entries(workflow.jobs)) {
    for (const step of /** @type {any} */ (job).steps) {
      if (step === deployStep) continue;
      if (step['working-directory'] === 'push-relay' || (name === 'push-relay')) {
        assert.doesNotMatch(String(step.run ?? ''), /wrangler (deploy(?! --dry-run)|secret)/, `${name}: ${step.run}`);
      }
    }
  }
});

test('a failed deploy of it is said and does not stop the coordinator\'s deploy after it', () => {
  // On every push to main: a step that failed would skip the coordinator,
  // its secrets and the sign-in relay behind it.
  assert.equal(deployStep['continue-on-error'], true);
  assert.match(deployStep.run, /trap '[^']*' ERR/);
  assert.match(deployStep.run, /::warning::push-apn-relay was not deployed/);
  assert.match(deployStep.run, /GITHUB_STEP_SUMMARY/);
  const all = steps('deploy');
  assert.ok(all.indexOf(deployStep) < all.findIndex((s) => s.name === 'Deploy'), 'the relay has to be deployed before the coordinator that binds to it');
});

test('the deploy puts exactly the app\'s four secrets, each from stdin', () => {
  const names = /for name in ([A-Z_ ]+); do/.exec(deployStep.run)?.[1].trim().split(/\s+/);
  assert.deepEqual(names, ['FLEETWRIGHT_APNS_KEY', 'FLEETWRIGHT_APNS_KEY_ID', 'FLEETWRIGHT_APNS_TEAM_ID', 'FLEETWRIGHT_FCM_SERVICE_ACCOUNT']);
  assert.match(deployStep.run, /printf '%s' "\$\{!name\}" \| npx wrangler secret put "\$name"/);
  assert.doesNotMatch(deployStep.run, /set -x|echo "\$\{!name/);
  // Each named secret reaches the step, and nothing else of the repository's.
  // Not the owner's invite key: a step before derives its public half, the
  // only thing the Worker gets (--var RELAY_INVITE_KEY), so the private key
  // never meets `npm ci`, wrangler or this loop.
  const handed = Object.entries(deployStep.env).filter(([, v]) => /secrets\./.test(String(v))).map(([k]) => k).sort();
  assert.deepEqual(handed, ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN', ...names.filter((n) => n !== 'FLEETWRIGHT_APNS_TEAM_ID')].sort());
  assert.equal(deployStep.env.RELAY_INVITE_KEY, '${{ steps.invite.outputs.pub }}');
  assert.deepEqual(Object.entries(inviteStep.env).filter(([, v]) => /secrets\./.test(String(v))), [['PUSH_RELAY_INVITE_KEY', '${{ secrets.PUSH_RELAY_INVITE_KEY }}']]);
  // The team id is public: the variable the iOS build signs with.
  assert.equal(deployStep.env.FLEETWRIGHT_APNS_TEAM_ID, '${{ vars.APPLE_TEAM_ID }}');
  assert.doesNotMatch(deployStep.run, /RELAY_IMPORT_KEY/, 'the deploy puts the import key');
});

test('the import runs only when dispatched, from main, with a key made for the run, and closes what it opened', () => {
  const job = workflow.jobs['push-relay-import'];
  // Only once both Workers are meant to exist, and only once they do: a
  // secret put to a Worker that is not there makes an empty one of its name.
  assert.equal(job.if, "github.ref == 'refs/heads/main' && github.event_name == 'workflow_dispatch' && inputs.push_relay_import && vars.FLEETWRIGHT_PUSH_RELAY == '1' && vars.FLEETWRIGHT_RELAY == '1'");
  assert.equal(job.environment, 'production');
  const run = job.steps.map((/** @type {any} */ s) => s.run ?? '').join('\n');
  assert.match(run, /for worker in fleetwright-relay push-apn-relay; do/);
  assert.ok(run.indexOf('grep -qx "$worker"') > 0 && run.indexOf('grep -qx "$worker"') < run.indexOf('wrangler secret put'), 'a secret is put before both Workers are known to be there');
  // No stored key: one made for the run and masked, never echoed.
  assert.match(run, /key=\$\(openssl rand -hex 32\)/);
  assert.match(run, /::add-mask::\$key/);
  assert.doesNotMatch(JSON.stringify(job), /secrets\.RELAY_IMPORT_KEY/);
  // Opened with the time it was opened, so the code closes it after an hour,
  // and deleted on the way out whatever happened.
  assert.match(run, /printf '%s' "\$key" \| npx wrangler secret put RELAY_IMPORT_KEY/);
  assert.match(run, /npx wrangler secret put RELAY_IMPORT_OPENED_AT/);
  assert.match(run, /trap close EXIT/);
  assert.match(run, /wrangler secret delete RELAY_IMPORT_KEY/);
  assert.match(run, /wrangler secret delete RELAY_IMPORT_OPENED_AT/);
  for (const s of job.steps.filter((/** @type {any} */ s) => /\bnpm (ci|install)\b/.test(s.run ?? ''))) {
    for (const line of s.run.split('\n').filter((/** @type {string} */ l) => /\bnpm (ci|install)\b/.test(l))) assert.match(line, /--ignore-scripts/, line);
  }
});

test('apps.json is a registry the relay can load, and refuses one it cannot', () => {
  const fleetwright = APPS.get('fleetwright');
  assert.equal(fleetwright?.ios?.bundle, 'network.thetech.fleetwright');
  assert.equal(fleetwright?.android?.package, 'network.thetech.fleetwright');
  const app = { id: 'one', ios: { bundle: 'com.example.one', apnsEnvironment: 'production' }, senders: 'open' };
  assert.throws(() => loadApps({ apps: [app, app] }), /listed twice/);
  assert.throws(() => loadApps({ apps: [{ ...app, ios: { bundle: 'com.example.one', apnsEnvironment: 'staging' } }] }), /apnsEnvironment/);
  assert.throws(() => loadApps({ apps: [{ ...app, senders: 'anybody' }] }), /open, invite or invite\+domain/);
  // A malformed v1Until or revoked key stops the Worker loading, rather than
  // closing v1 on the wrong day or leaving a revoked sender able to send.
  for (const v1Until of ['2027-3-10', '2027-02-30', '10 March 2027', 20270310]) {
    assert.throws(() => loadApps({ apps: [{ ...app, v1Until }] }), /v1Until is a day/, String(v1Until));
  }
  assert.equal(loadApps({ apps: [{ ...app, v1Until: '2027-03-10' }] }).get('one')?.v1Until, '2027-03-10');
  assert.throws(() => loadApps({ apps: [{ ...app, revokedKeys: ['not-a-key'] }] }), /revokedKeys/);
  assert.equal(fleetwright?.senders, 'invite+domain', 'Fleetwright\'s senders prove a domain (CONTRACT.md, "Who may be a sender")');
  // A binding sender bound to two apps would be bound to neither.
  const bound = { 'central': { push: 1, activity: 1 } };
  assert.throws(() => loadApps({ apps: [{ ...app, bindingSenders: bound }, { ...app, id: 'two', bindingSenders: bound }] }), /already one's/);
  // A binding sender's per-scope cap stops the Worker loading when it is not
  // one: a misspelt or impossible one would otherwise hold every fleet behind
  // the sender to LIMITS, or to a number its own cap reaches first.
  const sender = (/** @type {any} */ caps) => loadApps({ apps: [{ ...app, bindingSenders: { central: caps } }] });
  const totals = { push: 20000, activity: 40000 };
  for (const [scope, why] of /** @type {Array<[any, RegExp]>} */ ([
    [{ push: 20001, activity: 12000 }, /scope's push cap of 20001 is above the sender's own 20000/],
    [{ push: 6000, activity: 40001 }, /scope's activity cap of 40001 is above the sender's own 40000/],
    [{ push: 0, activity: 12000 }, /scope needs a push cap/],
    [{ push: 6000.5, activity: 12000 }, /scope needs a push cap/],
    [{ push: '6000', activity: 12000 }, /scope needs a push cap/],
    [{ push: 6000 }, /scope needs a activity cap/],
    [{ push: 6000, activity: 12000, register: 5 }, /scope\.register is not a cap/],
    [[6000, 12000], /scope is \{ push, activity \}/],
    [6000, /scope is \{ push, activity \}/],
    [null, /scope is \{ push, activity \}/],
  ])) assert.throws(() => sender({ ...totals, scope }), why, JSON.stringify(scope));
  assert.throws(() => sender({ ...totals, scopes: { push: 6000, activity: 12000 } }), /binding sender central: scopes is not a cap/);
  assert.deepEqual(sender({ ...totals, scope: { push: 6000, activity: 12000 } }).get('one')?.bindingSenders.central, { ...totals, scope: { push: 6000, activity: 12000 } });
  assert.deepEqual(sender(totals).get('one')?.bindingSenders.central, totals, 'a sender with no scope caps was given some');
});
