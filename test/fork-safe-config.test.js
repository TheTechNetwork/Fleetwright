// The config this repository publishes as its default must be safe to deploy.
//
// It was not. `worker/wrangler.toml` held our routes, our allowlist, our Sentry
// project, our GitHub App and our invite sender — so a fork that followed the
// README's deploy button and changed nothing got a coordinator that ADMITTED
// FOUR OF OUR ADDRESSES TO THEIR FLEET (docs/trust.md has coordinator → host as
// trusted absolutely), posted their errors to our Sentry, and served an
// installer that put our code on their machines.
//
// The code was never wrong about any of it. The comment beside the allowlist
// said "Empty ALLOW means nobody, deliberately"; sentry.js said an unset DSN
// posts nowhere. The committed VALUES defeated both — a document asserting
// something the configuration makes untrue, which is the failure app-parity.md
// exists to name.
//
// So there are two files, split by OWNERSHIP rather than capability, and this
// pins the split. Everything structural is identical in both, because a fork
// needs a Durable Object exactly as much as we do.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (/** @type {string} */ p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

const DEFAULT = read('worker/wrangler.toml');
const PRODUCTION = read('worker/wrangler.production.toml');
const DEMO = read('worker/wrangler.demo.toml');

/**
 * Settings, not prose. Every one of these files explains at length what it does
 * NOT contain, so a grep over the raw text finds our hostname in the sentence
 * promising it is absent.
 *
 * @param {string} toml
 */
const settings = (toml) => toml.replace(/^\s*#.*$/gm, '');

/** Top-level `key = value` and `[vars]` entries, which is all this needs. */
function parse(toml) {
  /** @type {{ table: string|null, key: string, value: string }[]} */
  const out = [];
  let table = null;
  for (const raw of toml.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const header = /^\[+([^\]]+)\]+$/.exec(line);
    if (header) { table = header[1]; continue; }
    const kv = /^([A-Za-z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (kv) out.push({ table, key: kv[1], value: kv[2] });
  }
  return out;
}

test('all three configs are valid TOML, which the hand parser below cannot tell', () => {
  // The `parse()` helper reads keys and ignores everything it does not
  // understand — including a table defined twice, which is exactly what a
  // generated production config produced: two `routes` blocks, both correct on
  // their own. Every assertion in this file passed and `wrangler deploy` said
  // "Invalid TOML document: trying to redefine an already defined table or
  // value".
  //
  // Node has no TOML parser, and this repository ships one runtime dependency
  // on purpose. So the check is structural rather than semantic: no top-level
  // key and no table header may appear twice in one file. That is the class of
  // error a hand parser is blind to and a real one refuses.
  const ARRAY = Symbol('inside an array of tables');
  for (const [name, toml] of [['wrangler.toml', DEFAULT], ['wrangler.production.toml', PRODUCTION], ['wrangler.demo.toml', DEMO]]) {
    /** @type {Map<string, number>} */
    const seen = new Map();
    /** @type {string|symbol|null} */
    let table = null;
    for (const raw of toml.split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const header = /^\[([^\[\]]+)\]$/.exec(line);
      if (header) {
        // `[[array]]` entries repeat legitimately; `[table]` does not.
        table = header[1];
        const at = (seen.get(`[${table}]`) || 0) + 1;
        seen.set(`[${table}]`, at);
        assert.equal(at, 1, `${name} defines [${table}] twice`);
        continue;
      }
      // `[[array]]` entries repeat by design and so do the keys inside them —
      // every `[[ratelimits]]` has its own `name`. Counting those as top-level
      // keys made the first version of this test claim wrangler.toml sets
      // `name` twice, which it does not.
      if (/^\[\[/.test(line)) { table = ARRAY; continue; }
      if (table === ARRAY) continue;
      const kv = /^([A-Za-z0-9_]+)\s*=/.exec(line);
      if (!kv) continue;
      const key = `${typeof table === 'string' ? table : ''}.${kv[1]}`;
      const at = (seen.get(key) || 0) + 1;
      seen.set(key, at);
      assert.equal(at, 1, `${name} sets ${kv[1]} twice${table ? ` in [${table}]` : ' at the top level'}`);
    }
  }
});

test('the default config names nobody, and could be deployed by anybody', () => {
  const bare = settings(DEFAULT);

  // THE ONE THAT MATTERS. An allowlist in the default config is a fork
  // admitting strangers to their own fleet.
  assert.equal(/FLEETWRIGHT_AUTH_ALLOW\s*=/.test(bare), false,
    'the default config sets an allowlist — a fork deploying it admits whoever is on it');

  // Our identifiers, none of which mean anything useful to somebody else and
  // all of which do something when inherited.
  for (const ours of [
    'thetech.network',
    'elibrody2@gmail.com',
    'sentry.io',
    'Iv23liR4EwdP1xDxLt5E',
    'fleetwright-agents',
    'testflight.apple.com',
    'play.google.com',
    'raw.githubusercontent.com',
    // Our tenant domain and our push relay's. A fork inheriting the first
    // would hold its fleet behind addresses under a domain it does not own,
    // and answer its own hostname 404.
    'fltwrt.com',
    'consultinc.group',
  ]) {
    assert.equal(bare.includes(ours), false, `the default config still names ${ours}`);
  }

  // No routes: `custom_domain` on a domain nobody else owns is a deploy that
  // fails, which is what broke the README's Deploy to Cloudflare button for
  // every fork.
  assert.equal(/^routes\s*=/m.test(bare), false, 'the default config claims a domain');

  // `[vars]` holds EXACTLY the two public sign-in identifiers, and they are
  // production's own values. Signing in is the only way into a coordinator
  // since the admin token went, so a fork deployed with neither answers 503
  // to everything; anything else in [vars] is a setting a fork inherits.
  assert.match(DEFAULT, /^\[vars\]$/m);
  const vars = (/** @type {string} */ t) => Object.fromEntries(parse(t).filter((e) => e.table === 'vars').map((e) => [e.key, e.value]));
  // A coordinator that holds several fleets is ours alone: none of the four
  // tenant settings, which together are that switch, is a fork's.
  assert.deepEqual(Object.keys(vars(DEFAULT)).sort(), ['FLEETWRIGHT_AUTH_AUDIENCES', 'FLEETWRIGHT_AUTH_ISSUERS']);
  for (const key of ['FLEETWRIGHT_AUTH_AUDIENCES', 'FLEETWRIGHT_AUTH_ISSUERS']) {
    assert.equal(vars(DEFAULT)[key], vars(PRODUCTION)[key], `${key} in wrangler.toml is not production's`);
  }
});

test('the production config is ours, says so, and is never the default', () => {
  const mine = settings(PRODUCTION);
  assert.match(mine, /^routes\s*=/m, 'our deployment has no route');
  assert.ok(mine.includes('fleet.thetech.network'));

  // TENANT MODE, ON THE SAME OBJECT (CONTRACT-T §15.8): the legacy host is
  // fleet `bbb`, whose object is the one single mode always used. Another
  // object name is a fleet with nobody in it; another slug, a fleet whose
  // phones and boxes are told a different address.
  const vars = Object.fromEntries(parse(PRODUCTION).filter((e) => e.table === 'vars').map((e) => [e.key, e.value]));
  assert.deepEqual(
    ['FLEETWRIGHT_TENANT_DOMAIN', 'FLEETWRIGHT_LEGACY_HOST', 'FLEETWRIGHT_LEGACY_TENANT', 'FLEETWRIGHT_LEGACY_OBJECT'].map((k) => vars[k]),
    ['"fltwrt.com"', '"fleet.thetech.network"', '"bbb"', '"fleet"'],
  );
  // AND ONLY THE LEGACY CUSTOM DOMAIN IS COMMITTED. The tenant domain's routes
  // are added by the deploy once Cloudflare holds the zone; committed, a route
  // in a zone the account does not hold yet fails every deploy until it does.
  assert.deepEqual([...mine.matchAll(/pattern\s*=\s*"([^"]+)"/g)].map((m) => m[1]), ['fleet.thetech.network']);
  assert.match(PRODUCTION, /OUR deployment of the coordinator, and nobody else's/);

  // Same script, so `wrangler secret put` reaches both and a deploy from either
  // file replaces the same Worker.
  const nameOf = (/** @type {string} */ t) => parse(t).find((e) => e.table === null && e.key === 'name')?.value;
  assert.equal(nameOf(PRODUCTION), nameOf(DEFAULT));
  assert.notEqual(nameOf(DEMO), nameOf(DEFAULT), 'the demo shares a script with the coordinator again');

  // AND THE ALLOWLIST IS NOT HERE EITHER. It decides who can reach a fleet and
  // does not belong in a public repository at all — the secret block in
  // wrangler.toml has listed it as a secret all along, and the [vars] entry was
  // the bug. Cloudflare keeps vars and secrets in ONE namespace, so a var of
  // that name would clobber the secret on every deploy.
  assert.equal(/FLEETWRIGHT_AUTH_ALLOW\s*=/.test(mine), false,
    'the allowlist is a var again — a deploy would clobber the secret');
});

test('the structural half is identical in both, key by key', () => {
  // A fork needs the Durable Object, the migrations and the rate limit exactly
  // as much as we do. Duplicating them is the cost of the split, and two copies
  // that must agree and are never compared is how one of them silently stops
  // matching — which for `[[migrations]]` means a deploy that cannot find its
  // class.
  const structural = (/** @type {string} */ t) =>
    parse(t)
      .filter((e) => e.table && e.table !== 'vars')
      .map((e) => `${e.table}.${e.key}=${e.value}`)
      .sort();

  // ONE DELIBERATE DIFFERENCE: the decision model's AI binding and its rate
  // limit are production's alone, so a fork deploying the default can never
  // spend on Workers AI (docs/decide.md). Cut out by name, and the next test
  // holds the default to having neither.
  const DECIDE_BLOCK = /\n\[ai\]\nbinding = "AI"\n\n\[\[ratelimits\]\]\nname = "DECIDE_RATE_LIMIT"\n[^\n]*\n[^\n]*\n/;
  assert.match(PRODUCTION, DECIDE_BLOCK, 'the decide bindings moved or were reworded; this exception has to follow them');
  // AND THE SECOND: the binding to push-apn-relay, which is in our account and
  // no fork's. Cut between the markers the deploy cuts it by (worker.yml), so
  // this exception and that one cannot disagree about where it ends.
  const PUSH_BLOCK = /\n# push-apn-relay binding: begin\n[\s\S]*?\n# push-apn-relay binding: end\n/;
  assert.match(PRODUCTION, PUSH_BLOCK, 'the push-apn-relay binding lost its markers; the deploy cuts it by them');
  assert.deepEqual(structural(PRODUCTION.replace(DECIDE_BLOCK, '\n').replace(PUSH_BLOCK, '\n')), structural(DEFAULT));
  assert.ok(!/push-apn-relay/.test(settings(DEFAULT)), 'wrangler.toml binds push-apn-relay, which no fork\'s account has');

  // Named so the list cannot quietly become empty and pass — `deepEqual([], [])`
  // is true, and two files that both stopped declaring a Durable Object would
  // agree perfectly.
  //
  // A STRING COMPARE, NOT A REGEX. This built one with
  // `required.replace(/\./g, '\\.')`, which escapes dots and not backslashes —
  // CodeQL called it incomplete escaping and was right in general even though
  // every input here is a literal on the line above. The rule is worth taking
  // seriously rather than suppressing: a half-escaped pattern is the kind of
  // thing that stays correct until somebody adds an entry with a `+` in it.
  //
  // And the string form is more precise anyway. The regex matched the key
  // ANYWHERE in the joined text, so `migrations.tag` would have been satisfied
  // by a `[vars]` entry that happened to contain it.
  const declared = structural(DEFAULT);
  for (const required of ['durable_objects.bindings.class_name', 'migrations.tag', 'ratelimits.namespace_id']) {
    assert.ok(
      declared.some((entry) => entry.startsWith(`${required}=`)),
      `neither config declares ${required} — the structural comparison above is comparing two empty lists`,
    );
  }

  // And the identity lines, which decide what gets replaced by a deploy.
  for (const key of ['name', 'main', 'compatibility_date', 'compatibility_flags']) {
    const of = (/** @type {string} */ t) => parse(t).find((e) => e.table === null && e.key === key)?.value;
    assert.equal(of(PRODUCTION), of(DEFAULT), `${key} differs between the two configs`);
  }
});

test('every Durable Object class the Worker exports is made by a migration, in order, in both configs', () => {
  // A class exported and bound with no migration that makes it is a deploy
  // Cloudflare refuses; a migration reordered or renamed after it has been
  // applied is one it refuses too, on every deployment that already ran it.
  // So the history is pinned: v1 made the fleet, v2 the directory of fleets
  // a coordinator holding several keeps (CONTRACT-T §3.2), and the next class
  // is v3. The structural comparison above holds the two files equal; this
  // holds what they say.
  const worker = read('worker/src/worker.js');
  const exported = [...worker.matchAll(/^export const (\w+) = Sentry\.instrumentDurableObjectWithSentry\(/gm)].map((m) => m[1]);
  for (const [name, toml] of [['wrangler.toml', DEFAULT], ['wrangler.production.toml', PRODUCTION]]) {
    const text = settings(toml);
    const history = [...text.matchAll(/\[\[migrations\]\]\s*\ntag = "(v\d+)"\s*\nnew_sqlite_classes = \[([^\]]*)\]/g)].map((m) => `${m[1]}:${m[2]}`);
    assert.deepEqual(history, ['v1:"Fleet"', 'v2:"Tenants"'], `${name} migrations`);
    const bound = [...text.matchAll(/\[\[durable_objects\.bindings\]\]\s*\nname = "(\w+)"\s*\nclass_name = "(\w+)"/g)].map((m) => `${m[1]}=${m[2]}`);
    assert.deepEqual(bound, ['FLEET=Fleet', 'TENANTS=Tenants'], `${name} bindings`);
    assert.deepEqual(exported, ['Fleet', 'Tenants'], 'worker.js exports a Durable Object class no migration makes, or stopped exporting one that a migration made');
  }
});

test('a fork cannot spend on the decision model: the default binds no AI and no decide rate limit', () => {
  // Both are needed before the coordinator will call the model at all
  // (fleet-do.js, `decide:`), and the switch is unset everywhere. The default
  // config is the one the deploy button ships.
  const tables = parse(DEFAULT).map((e) => `${e.table}.${e.key}=${e.value}`);
  assert.ok(!tables.some((t) => t.startsWith('ai.')), 'wrangler.toml declares an [ai] binding; a fork deploying it could spend');
  assert.ok(!/^\s*name\s*=\s*"DECIDE_RATE_LIMIT"/m.test(DEFAULT), 'wrangler.toml declares the decide rate limit');
  for (const [name, toml] of [['wrangler.toml', DEFAULT], ['wrangler.production.toml', PRODUCTION]]) {
    assert.ok(!/^\s*FLEETWRIGHT_DECIDE\s*=/m.test(toml), `${name} turns the decision model on; that is the operator's to do, not a committed default`);
    // And the same model's second question, which member a task goes to (docs/routing.md).
    assert.ok(!/^\s*FLEETWRIGHT_ROUTE_MODEL\s*=/m.test(toml), `${name} turns the routing model on; that is the operator's to do, not a committed default`);
  }
});

test('the deploy button asks who the first admin is and who may sign in, and every copy agrees', () => {
  // The Deploy to Cloudflare dialog prompts for the values declared in
  // .dev.vars.example, with the descriptions from package.json's "cloudflare"
  // field — that is what makes a button deploy come up knowing whose fleet it
  // is, now that no token can stand in for the first admin. There are two copies of the dotenv file
  // because two readers look in two places: wrangler's tooling beside the
  // config, the button's dialog at the root of the repository it was handed.
  // Two copies that must agree and are never compared is how one silently
  // stops matching, which is this file's founding complaint.
  const root = read('.dev.vars.example');
  const worker = read('worker/.dev.vars.example');
  assert.equal(root, worker, 'the two .dev.vars.example copies have drifted');

  const declared = [...root.matchAll(/^([A-Z0-9_]+)=/gm)].map((m) => m[1]).sort();
  assert.deepEqual(declared, ['FLEETWRIGHT_AUTH_ALLOW', 'FLEETWRIGHT_FIRST_ADMIN'],
    'the dialog would ask for a different set of values than the two every coordinator needs');

  // Every prompted secret carries a description, and no description names a
  // secret that is not prompted — a described-but-undeclared binding is a
  // dialog field that never appears, silently.
  const pkg = JSON.parse(read('package.json'));
  const described = Object.keys(pkg.cloudflare?.bindings ?? {}).sort();
  assert.deepEqual(described, declared,
    'package.json "cloudflare" descriptions and .dev.vars.example disagree about the secrets');

  // And both names are ones the config actually documents as secrets, so the
  // dialog cannot end up collecting a value nothing reads.
  for (const name of declared) {
    assert.ok(DEFAULT.includes(name), `wrangler.toml never mentions ${name}`);
  }
});

test('the coordinator binds to push-apn-relay only when its own code answers there, not merely its name', () => {
  // A Worker of that name can exist with no code in it: a secret put to one
  // that was never deployed makes it. Bound to that, the coordinator would
  // call a Sender that is not there, so the deploy also asks the relay's
  // address for its contract before keeping the binding.
  const yml = read('.github/workflows/worker.yml');
  const guard = yml.slice(yml.indexOf("if grep -q '^# push-apn-relay binding: begin$'"), yml.indexOf('npx wrangler deploy --config "$coordinator_config"'));
  assert.match(guard, /w\.id==="push-apn-relay"/);
  assert.match(guard, /https:\/\/push\.consultinc\.group\/v1\/contract\.json/);
  assert.match(guard, /info\?\.title==="push-apn-relay"/);
  assert.match(guard, /sed '\/\^# push-apn-relay binding: begin\$\/,\/\^# push-apn-relay binding: end\$\/d'/);
});

test('CI deploys the production config, and it is a variable rather than a constant', () => {
  // A fork running this workflow must not deploy OUR config. The path comes
  // from a repository variable that our repository sets and a fork does not, so
  // the default is the safe file.
  const yml = read('.github/workflows/worker.yml');
  assert.match(yml, /WRANGLER_CONFIG/);
  assert.match(yml, /wrangler\.toml/, 'there is no safe default config path');
});
