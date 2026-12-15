// Every Durable Object key this coordinator writes has a ceiling.
//
// THE FAILURE THIS EXISTS FOR HAS HAPPENED THREE TIMES. Each of these stores is
// serialised into ONE Durable Object value, and DO storage refuses a value over
// 128KiB. Past that, `storage.put` throws and keeps throwing — and because
// `issueClient` mints a credential before the save that would persist it, the
// symptom is not "storage is full", it is SIGN-IN BROKEN FLEET-WIDE, appearing
// weeks after the code shipped on a box where nothing changed (#351).
//
// The event ring learned this first and bounded itself. `mcpClients` learned it
// second, from an unauthenticated caller who could cross the limit in one POST.
// `devices` learned it third. This file is the attempt to stop there being a
// fourth: a key added to `#save*` without a bound fails here rather than in
// production a month later.
//
//   node --test test/
//
// WHAT A "BOUND" MEANS is deliberately loose, because the four shapes are
// genuinely different and pretending otherwise would produce one bad rule:
//
//   a ring          events — oldest out, because an old event is worth less
//   an eviction     mcpClients, runnerTickets, spentTokens — a dropped row
//                   costs a retry nobody notices
//   a sweep         hostIds, clients, runnerTokens — REVOKED rows age out;
//                   they authenticate nothing, so dropping them removes no
//                   access, only history the event ring already keeps
//   a refusal       devices, hostIds, clients, invites, enrollment — live rows
//                   are never dropped to make room, because doing so locks
//                   somebody out silently

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (/** @type {string} */ p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const DO = read('worker/src/fleet-do.js');

/** Cloudflare's per-value limit, which is the whole reason for this file. */
const DO_VALUE_LIMIT = 128 * 1024;

/**
 * How many rows the size tests will push in before giving up.
 *
 * Generous on purpose: it is not a bound, it is the point past which a ceiling
 * is no longer meaningfully a ceiling. A store that has not refused by here has
 * a cap set so high that the DO limit arrives first, which is the bug.
 */
const FILL_CAP = 5000;

/**
 * Every key the Durable Object writes, and the file that bounds it.
 *
 * Adding a row here is the deliberate step: it is where somebody has to name
 * what stops the new store growing for ever. A key with no row fails the first
 * test, and a row with no key fails the second.
 */
const BOUNDED = {
  hostIds: 'src/fleet/coordinator/hosts.js',
  clients: 'src/fleet/coordinator/clients.js',
  // The first-admin setting that has been spent: one address, or nothing.
  firstAdminUsed: 'src/fleet/coordinator/core.js',
  runnerTokens: 'src/fleet/coordinator/clients.js',
  runnerTickets: 'src/fleet/coordinator/runner-tickets.js',
  // Each person's own runner repository: a refusal at a count that fits.
  runnerRepos: 'src/fleet/coordinator/runner-repos.js',
  // Each person's archive and templates repositories: a refusal at a count
  // that fits both in one row.
  linkedRepos: 'src/fleet/coordinator/linked-repos.js',
  // Sessions waiting for a runner to join: a window and an eviction.
  runnerStarts: 'src/fleet/coordinator/core.js',
  mcpClients: 'src/mcp/oauth.js',
  spentTokens: 'src/fleet/coordinator/spent-tokens.js',
  invites: 'src/fleet/coordinator/invites.js',
  enrollment: 'src/fleet/coordinator/enrollment.js',
  joinTokens: 'src/fleet/coordinator/join-tokens.js',
  events: 'worker/src/fleet-do.js',
  devices: 'src/fleet/coordinator/core.js',
  // Hypervisor setups: a day's window and a count, both in core.js.
  xosetups: 'src/fleet/coordinator/core.js',
  // Machines kept ready: a refusal past MAX_PEOPLE, a count per person, and a
  // window on the ones being made.
  vmStandby: 'src/fleet/coordinator/vm-standby.js',
  // A pool's own machine asking to join: a refusal past MAX_RESERVATIONS, a
  // day's window, and MAX_REQUESTS per name.
  holderJoins: 'src/fleet/coordinator/holder-joins.js',
  // The hour's pushes each person has had and the pool losses said to them:
  // a window, and MAX_PUSH_LIMIT_ROWS of each.
  pushLimits: 'src/fleet/coordinator/core.js',
  // Whether each person's Xen Orchestra has the reconnect watchdog: one row
  // per person and address, MAX_XO_WATCHDOGS of them.
  xoWatchdogs: 'src/fleet/coordinator/core.js',
  // GitHub codes handed to boxes: a ten-minute window, and a refusal past
  // MAX_BOX_SIGN_INS.
  boxSignIns: 'src/fleet/coordinator/core.js',
  // The people removed that a box has not yet said it forgot: MAX_REMOVALS_KEPT.
  removals: 'src/fleet/coordinator/core.js',
  // What people signed for the fleet to do in their name: a refusal past
  // MAX_DELEGATIONS_PER_PERSON and a byte backstop on the whole store.
  delegations: 'src/fleet/coordinator/delegations.js',
  // The decision model's day of spend and its windows: a ten-minute and an
  // hour's window, and MAX_DECIDE_WINDOW_ROWS of each.
  decide: 'src/fleet/coordinator/decide.js',
  // The number the last task was given. One integer; the rows it numbers are
  // one key each under `tasks:`, MAX_TASKS of them, each a checked record
  // (test/tasks-coordinator.test.js measures the widest).
  taskSeq: 'src/fleet/protocol/tasks.js',
  // The fleet's routing: a mode, MAX_RULES rules of two short checked
  // strings, and one day's count of asks.
  routing: 'src/fleet/protocol/routing.js',
  // What sessions started by sessions run on, and a day's count and a root
  // for each live spawn grant: swept to the grants the delegation store keeps,
  // which its own byte backstop bounds, and MAX_SPAWN_ROWS of each back from
  // storage (measured below).
  spawning: 'src/fleet/coordinator/org-spawning.js',
  // What a budget does: one mode, a flag and MAX_RISKY_WORK_TYPES slugs.
  budgetSettings: 'src/fleet/protocol/budgets.js',
  // The number the last approval was given. One integer; the rows it
  // numbers are one key each under `approvals:`, MAX_APPROVALS of them, and
  // a member's month is one key under `spend:` holding MAX_SESSIONS_SEEN
  // sessions' last figures.
  approvalSeq: 'src/fleet/protocol/budgets.js',
  // When the minter's custody list was last heard to change. One number; the
  // rows it stands for are one key each under `custody:`, MAX_CUSTODY_MEMBERS
  // of them, each MAX_CUSTODIANS addresses of a bounded length.
  custodyAt: 'src/fleet/coordinator/org-custody.js',
  // Who may sign in and the fleet's name, where it keeps its own: at most
  // MAX_ALLOW_ENTRIES entries of MAX_ALLOW_ENTRY characters and a name of
  // MAX_FLEET_NAME, about 51 KB at the widest.
  settings: 'src/fleet/coordinator/fleet-settings.js',
  // One address, or nothing: a recovery admin the operator named.
  recoveryAdmin: 'src/fleet/coordinator/operator.js',
  // The number the operator's last action was given. One integer; the rows
  // it numbers are one key each under `opaudit:`, MAX_OPAUDIT_ROWS of them,
  // or under `opauditk:` for a change the operator made that took effect,
  // MAX_OPAUDIT_KEPT of them, or `opauditg:` for a grant, a revoke or an
  // expiry, MAX_OPAUDIT_ADMIN of them, and none older than OPAUDIT_RETENTION_MS.
  opauditSeq: 'src/fleet/coordinator/operator.js',
  // How many `opauditk:` rows there are: one integer, the count that caps them.
  opauditKeptN: 'src/fleet/coordinator/operator.js',
  // How many `opauditg:` rows there are: one integer, the count that caps them.
  opauditAdminN: 'src/fleet/coordinator/operator.js',
  // This coordinator as a push relay sender: one row of fixed fields, a key,
  // an id and a challenge, and the last refusal's text cut to MAX_ERROR_TEXT.
  pushRelay: 'src/fleet/relay/registrar.js',
  // Who came by the old address and the new since the legacy fleet's move:
  // MAX_SEEN_HOSTS machines and MAX_SEEN_CLIENTS credentials, the least
  // recently seen dropped first (test/moving.test.js measures it full).
  legacySeen: 'src/fleet/coordinator/moving.js',
  // A fleet's standing: two words, three times, a request and a deletion
  // with at most MAX_CONFIRMED admins' consent (lifecycle.js).
  lifecycle: 'src/fleet/coordinator/lifecycle.js',
  // The organizations a fleet mints into: at most MAX_MIRRORED_ORGS names,
  // as the minter keeps at most that many (mint-owners.js).
  mintOwners: 'src/fleet/coordinator/mint-owners.js',
  // Operator access while it is on: one grant of fixed fields, its
  // signature and a public key (operator.js, operator-grant.js).
  operatorGrant: 'src/fleet/coordinator/operator.js',
  // The nonces of grants already used, each until its grant would have
  // ended, MAX_GRANT_NONCES of them.
  grantNonces: 'src/fleet/coordinator/operator.js',
};

/** Every `storage.put('name', …)` in the Durable Object. */
function writtenKeys() {
  return [...new Set([...DO.matchAll(/storage\.put\(\s*'([A-Za-z0-9_]+)'/g)].map((m) => m[1]))].sort();
}

test('every key the Durable Object writes has a bound somewhere', () => {
  const missing = writtenKeys().filter((k) => !(k in BOUNDED));
  assert.deepEqual(
    missing,
    [],
    `written by fleet-do.js with nothing in this file naming what bounds them:\n  ${missing.join('\n  ')}`,
  );
});

test('this file names no key the Durable Object stopped writing', () => {
  // The other direction, and it is not decoration: a row left behind after a
  // store is removed makes the list above read as complete when it is stale,
  // which is the state that let three of these ship unbounded.
  const written = new Set(writtenKeys());
  const stale = Object.keys(BOUNDED).filter((k) => !written.has(k)).sort();
  assert.deepEqual(stale, [], `named here and written nowhere:\n  ${stale.join('\n  ')}`);
});

/**
 * The shapes a bound actually takes in this repository.
 *
 * Deliberately a short list rather than "any number": a comment saying
 * "bounded" is not a bound, and the point of this check is that deleting the
 * mechanism while leaving the prose fails here. The three entries are the three
 * mechanisms in use — a named cap or window, a ring slice, and the byte
 * backstop the event ring added after a count cap turned out not to promise a
 * size. A fourth shape means editing this list, which is the visible step.
 */
const BOUND_SHAPES = [
  /(MAX_[A-Z_]+|RETENTION_MS|TTL_MS)\s*=\s*[\d_]/,  // a named cap or window
  /\.slice\(-\d/,                                    // a ring
  /\.length\s*>\s*[\d_]{4,}/,                        // a byte backstop
];

test('each bound is a mechanism in the file that owns it, not a promise in a comment', () => {
  for (const [key, file] of Object.entries(BOUNDED)) {
    const src = read(file);
    assert.ok(
      BOUND_SHAPES.some((re) => re.test(src)),
      `${file} is named as what bounds "${key}" and contains no cap, window, ring or byte backstop`,
    );
  }
});

test('a full host store still fits in one Durable Object value', async () => {
  // THE ARITHMETIC, not the sentence beside the constant. hostIds is the store
  // that grows without anybody doing anything — `ephemeralHostRetired` revokes
  // every temporary machine, and revoke marks rather than removes — so its
  // ceiling is the one most worth measuring.
  const { HostIdentities } = await import('../src/fleet/coordinator/hosts.js');
  const ids = new HostIdentities();
  const key = { kty: 'EC', crv: 'P-256', x: 'f'.repeat(43), y: 'g'.repeat(43) };
  let refused = false;
  for (let i = 0; i < FILL_CAP; i++) {
    const r = await ids.enrol({ hostId: `host-${String(i).padStart(5, '0')}`, publicJwk: key, enrolledBy: 'somebody@example.com' });
    if (r.ok === false) { refused = true; break; }
  }
  // FILLED TO THE ACTUAL CEILING, not to a number this test picked. Measuring
  // an arbitrary 400 rows passed happily with the cap raised to 20000, which
  // made this assertion decorative — it measured the test's patience rather
  // than the store's bound.
  assert.ok(refused, `the host store did not refuse within ${FILL_CAP} rows, so its ceiling is too high to be a ceiling`);
  const bytes = new TextEncoder().encode(JSON.stringify(ids.serialise())).length;
  assert.ok(bytes < DO_VALUE_LIMIT, `a full host store is ${bytes} bytes, which does not fit in a DO value`);
});

test('a full credential store still fits in one Durable Object value', async () => {
  const { ClientRegistry } = await import('../src/fleet/coordinator/clients.js');
  const reg = new ClientRegistry();
  let refused = false;
  for (let i = 0; i < FILL_CAP; i++) {
    const r = await reg.issue('x'.repeat(60));
    if (r.ok === false) { refused = true; break; }
    // The widest a row gets: an email is kept on it after sign-in.
    r.client.email = `${'e'.repeat(60)}@${'d'.repeat(60)}.example.com`;
  }
  assert.ok(refused, `the credential store did not refuse within ${FILL_CAP} rows, so its ceiling is too high to be a ceiling`);
  const bytes = new TextEncoder().encode(JSON.stringify(reg.serialise())).length;
  assert.ok(bytes < DO_VALUE_LIMIT, `a full credential store is ${bytes} bytes, which does not fit in a DO value`);
});

test('a full runner repository store still fits in one Durable Object value', async () => {
  // A MEMBER can add a row here, which is what makes it worth measuring: the
  // widest email a sign-in can carry, the longest name the shape admits, and
  // larger machines allowed, which a member can also say.
  const { RunnerRepos } = await import('../src/fleet/coordinator/runner-repos.js');
  const repos = new RunnerRepos();
  let refused = false;
  for (let i = 0; i < FILL_CAP; i++) {
    const email = `${String(i).padStart(5, '0')}${'e'.repeat(59)}@${'d'.repeat(63)}.${'d'.repeat(63)}.${'d'.repeat(57)}.com`;
    const r = repos.set(email, `${'o'.repeat(39)}/${'r'.repeat(100)}`);
    if (r.ok === false) { refused = true; break; }
    repos.setLarge(email, true);
  }
  assert.ok(refused, `the runner repository store did not refuse within ${FILL_CAP} rows`);
  const bytes = new TextEncoder().encode(JSON.stringify(repos.serialise())).length;
  assert.ok(bytes < DO_VALUE_LIMIT, `a full runner repository store is ${bytes} bytes, which does not fit in a DO value`);
});

test('a full linked-repository store still fits in one Durable Object value', async () => {
  // A member adds a row here too, and each row holds two roles: both at the
  // longest name the shape admits, under the widest email a sign-in carries.
  const { LinkedRepos } = await import('../src/fleet/coordinator/linked-repos.js');
  const links = new LinkedRepos();
  let refused = false;
  for (let i = 0; i < FILL_CAP; i++) {
    const email = `${String(i).padStart(5, '0')}${'e'.repeat(59)}@${'d'.repeat(63)}.${'d'.repeat(63)}.${'d'.repeat(57)}.com`;
    const name = `${'o'.repeat(39)}/${'r'.repeat(100)}`;
    if (links.set(email, 'archive', name).ok === false) { refused = true; break; }
    links.set(email, 'templates', name);
  }
  assert.ok(refused, `the linked-repository store did not refuse within ${FILL_CAP} rows`);
  const bytes = new TextEncoder().encode(JSON.stringify(links.serialise())).length;
  assert.ok(bytes < DO_VALUE_LIMIT, `a full linked-repository store is ${bytes} bytes, which does not fit in a DO value`);
});

test('a full hypervisor setup store still fits in one Durable Object value', async () => {
  // Every row as wide as it can get: four Live Activity tokens at the longest
  // the route accepts, and progress text at its cap.
  const { CoordinatorCore } = await import('../src/fleet/coordinator/core.js');
  const core = new CoordinatorCore({});
  const rows = [];
  for (let i = 0; i < FILL_CAP; i++) {
    rows.push([i.toString(16).padStart(12, '0'), {
      hostId: 'h'.repeat(64),
      owner: `${'e'.repeat(64)}@${'d'.repeat(180)}.com`,
      startedAt: Date.now(),
      last: { step: 1, of: 8, phase: 'user', state: 'running', text: 'x'.repeat(200), at: Date.now() },
      activities: ['a', 'b', 'c', 'd'].map((c) => c.repeat(400)),
    }]);
  }
  core.restoreSetups(rows);
  const kept = core.serialiseSetups();
  assert.ok(kept.length < FILL_CAP, 'the setup store took every row it was given, so it has no ceiling');
  const bytes = new TextEncoder().encode(JSON.stringify(kept)).length;
  assert.ok(bytes < DO_VALUE_LIMIT, `a full setup store is ${bytes} bytes, which does not fit in a DO value`);
});

test('a full store of machines kept ready still fits in one Durable Object value', async () => {
  // Every address as long as one can be, every person at the most they may
  // keep, and every machine with a network: the widest the rows get.
  const { VmStandby, MAX_PEOPLE, MAX_READY } = await import('../src/fleet/coordinator/vm-standby.js');
  const kept = new VmStandby({});
  const uuid = '0b1e8c2a-3f4d-4e5a-9b6c-7d8e9f0a1b2c';
  let refused = false;
  for (let i = 0; i < FILL_CAP && !refused; i++) {
    const owner = `${String(i).padStart(64, 'e')}@${'d'.repeat(185)}.com`;
    refused = !kept.set(owner, { template: uuid, count: MAX_READY, network: uuid }).ok;
    for (let n = 0; n < MAX_READY * 3; n++) kept.noteMade(`vm-${i.toString(16).padStart(6, '0')}${n.toString(16).padStart(6, '0')}`, { owner, template: uuid, network: uuid });
  }
  assert.ok(refused, 'the store took every person it was given, so it has no ceiling');
  assert.equal(kept.wishes.size, MAX_PEOPLE);
  const bytes = new TextEncoder().encode(JSON.stringify(kept.serialise())).length;
  assert.ok(bytes < DO_VALUE_LIMIT, `a full store of machines kept ready is ${bytes} bytes, which does not fit in a DO value`);
});

test('a full store of spent push allowances still fits in one Durable Object value', async () => {
  // Every row as wide as restore admits, every person at a full hour of
  // pushes, and more rows than are kept.
  const { CoordinatorCore } = await import('../src/fleet/coordinator/core.js');
  const core = new CoordinatorCore({});
  const now = Date.now();
  const hour = Array.from({ length: 60 }, (_, i) => now - i * 1000);
  core.restorePushLimits({
    pushes: Array.from({ length: FILL_CAP }, (_, i) => [String(i).padStart(260, 'e'), hour]),
    poolsLost: Array.from({ length: FILL_CAP }, (_, i) => [`${String(i).padStart(254, 'e')}\n${'a'.repeat(265)}`, now]),
    storageLost: Array.from({ length: FILL_CAP }, (_, i) => [
      `${String(i).padStart(254, 'e')}\n${'a'.repeat(279)}\n${'s'.repeat(65)}`,
      { at: now, name: 'n'.repeat(80), open: true, hosts: Array.from({ length: 4 }, (_, h) => String(h).padStart(64, 'h')) },
    ]),
  });
  const kept = core.serialisePushLimits();
  assert.ok(kept.pushes.length < FILL_CAP && kept.poolsLost.length < FILL_CAP && kept.storageLost.length < FILL_CAP, 'the store took every row it was given, so it has no ceiling');
  const bytes = new TextEncoder().encode(JSON.stringify(kept)).length;
  assert.ok(bytes < DO_VALUE_LIMIT, `a full store of push allowances is ${bytes} bytes, which does not fit in a DO value`);
});

test('a full store of decision-model windows still fits in one Durable Object value', async () => {
  // Every id as long as restore admits, every host at its full hour, and more
  // rows than are kept.
  const { DecideLimits, DECIDE_HOST_EACH } = await import('../src/fleet/coordinator/decide.js');
  const now = Date.now();
  const limits = new DecideLimits({ now: () => now });
  limits.restore({
    spend: { day: new Date(now).toISOString().slice(0, 10), neurons: 7999.99, calls: 1e6, refused: 1e6, warned: true },
    sessions: Array.from({ length: FILL_CAP }, (_, i) => [String(i).padStart(300, 'e'), now - 1]),
    hosts: Array.from({ length: FILL_CAP }, (_, i) => [String(i).padStart(128, 'e'), Array.from({ length: DECIDE_HOST_EACH * 2 }, (_, j) => now - j)]),
  });
  const kept = limits.serialise();
  assert.ok(kept.sessions.length < FILL_CAP && kept.hosts.length < FILL_CAP, 'the store took every row it was given, so it has no ceiling');
  const bytes = new TextEncoder().encode(JSON.stringify(kept)).length;
  assert.ok(bytes < DO_VALUE_LIMIT, `a full store of decide windows is ${bytes} bytes, which does not fit in a DO value`);
});

test('a full store of watchdog answers still fits in one Durable Object value', async () => {
  // Every key as wide as restore admits, and more rows than are kept.
  const { CoordinatorCore } = await import('../src/fleet/coordinator/core.js');
  const core = new CoordinatorCore({});
  const now = Date.now();
  core.restoreXoWatchdogs(Array.from({ length: FILL_CAP }, (_, i) => [`${String(i).padStart(254, 'e')}\n${'a'.repeat(265)}`, { watchdog: 'loaded', at: now - i, hostId: 'h'.repeat(64) }]));
  const kept = core.serialiseXoWatchdogs();
  assert.ok(kept.length < FILL_CAP, 'the store took every row it was given, so it has no ceiling');
  const bytes = new TextEncoder().encode(JSON.stringify(kept)).length;
  assert.ok(bytes < DO_VALUE_LIMIT, `a full store of watchdog answers is ${bytes} bytes, which does not fit in a DO value`);
});

test('a full list of removals still fits in one Durable Object value', async () => {
  // Every address as wide as restore admits, and more rows than are kept.
  const { CoordinatorCore } = await import('../src/fleet/coordinator/core.js');
  const core = new CoordinatorCore({});
  core.restoreRemovals(Array.from({ length: FILL_CAP }, (_, i) => ({ email: `${String(i).padStart(300, 'e')}@d.example`, at: i })));
  const kept = core.serialiseRemovals();
  assert.ok(kept.length < FILL_CAP, 'the list took every row it was given, so it has no ceiling');
  const bytes = new TextEncoder().encode(JSON.stringify(kept)).length;
  assert.ok(bytes < DO_VALUE_LIMIT, `a full list of removals is ${bytes} bytes, which does not fit in a DO value`);
});

test('a full spawn record still fits in one Durable Object value', async () => {
  // AT ITS WIDEST, which is what the delegation store lets live at once: as
  // many spawn grants as it keeps before its byte backstop refuses, each with
  // the longest tree, a root at the longest machine and session names a
  // parent may have, and a count. Short ids and addresses, so the most
  // grants fit and each carries the most record for its bytes.
  const { Delegations } = await import('../src/fleet/coordinator/delegations.js');
  const { OrgSpawning } = await import('../src/fleet/coordinator/org-spawning.js');
  const store = new Delegations();
  const spawning = new OrgSpawning();
  let refused = false;
  for (let i = 0; i < FILL_CAP && !refused; i++) {
    const actor = `p${i}@e.t`;
    for (let g = 0; g < 8 && !refused; g++) {
      const id = `g${String(i * 8 + g).padStart(15, '0')}`;
      const tree = `${String(i * 8 + g).padStart(8, '0')}${'t'.repeat(56)}`;
      const grant = { v: 1, id, actor, verbs: ['start'], hosts: ['*'], match: {}, spawn: { tree, depth: 3, perDay: 50, mode: 'dangerous', engines: '' }, issuedAt: Date.now(), expires: Date.now() + 86_400_000 };
      const kept = store.put(actor, { grant, sig: 's'.repeat(86), kid: 'a'.repeat(64) });
      if (kept.ok === false) { refused = true; break; }
      spawning.noteRoot(actor, tree, 'h'.repeat(128), 'n'.repeat(128));
      for (let n = 0; n < 50; n++) spawning.admit(actor, id, 50);
    }
  }
  assert.ok(refused, 'the delegation store did not refuse, so nothing bounds the spawn record');
  spawning.sweep(store.liveSpawns());
  assert.ok(spawning.roots.size > 100, `only ${spawning.roots.size} roots were kept, so this measured too little`);
  const bytes = new TextEncoder().encode(JSON.stringify(spawning.serialise())).length;
  assert.ok(bytes < DO_VALUE_LIMIT, `a full spawn record is ${bytes} bytes, which does not fit in a DO value`);
});

test('a full join-token store, waiting and spent, still fits in one Durable Object value', async () => {
  // Both halves share one key (join-tokens.js serialise), and both are
  // filled here at their widest: the longest name, a long address and an
  // account on every waiting one, and as many spent ones as are remembered.
  const { JoinTokens } = await import('../src/fleet/coordinator/join-tokens.js');
  const store = new JoinTokens();
  const actor = (/** @type {number} */ i) => `${'e'.repeat(50)}${i}@${'d'.repeat(60)}.example.com`;
  let refused = false;
  for (let i = 0; i < FILL_CAP; i++) {
    const made = await store.mint({ hostId: `${'h'.repeat(58)}${String(i).padStart(5, '0')}`, actor: actor(Math.floor(i / 20)), hours: 168, runAs: 'a'.repeat(32) });
    if (!made.ok) { refused = true; break; }
    if (i < 150) await store.redeem(made.token);
  }
  assert.ok(refused, `the join-token store did not refuse within ${FILL_CAP} rows, so its ceiling is too high to be a ceiling`);
  assert.ok(store.spent.size > 0 && store.tokens.size > 0);
  const bytes = new TextEncoder().encode(JSON.stringify(store.serialise())).length;
  assert.ok(bytes < DO_VALUE_LIMIT, `a full join-token store is ${bytes} bytes, which does not fit in a DO value`);
});
