// The Durable Object that IS the fleet.
//
// It holds every host's WebSocket, the registry built from what they report,
// and the device registrations push goes to. One instance, so there is exactly
// one place that knows the fleet — which is also the only way the "resume is
// pinned to the box holding the volume" rule can be enforced at all.
//
// The logic is CoordinatorCore, shared verbatim with the Node coordinator. What
// is here is the parts that are genuinely Cloudflare: WebSocket hibernation,
// storage, and alarms.
//
// HIBERNATION MATTERS MORE THAN IT LOOKS. A fleet host holds its socket open
// for weeks and says almost nothing. Without `acceptWebSocket`, that idle
// socket would keep this object in memory the entire time and bill for it. With
// it, the object is evicted between messages and rebuilt on the next one —
// which is why the registry is reconstructed from what hosts report rather than
// held as the authority. That constraint and design.md §3's "the registry is a
// cache with provenance, never the authority" happen to be the same rule, which
// is a good sign the rule was right.

import { CoordinatorCore, CLAUDE_CHECK_MS, deviceStatus, deviceText, hostReported } from '../../src/fleet/coordinator/core.js';
import { pusherFromEnv } from '../../src/fleet/push.js';
import { relayFromEnv as relayEnv } from '../../src/fleet/relay/client.js';
import { relayRegistrar, RELAY_PAGE_RE, REGISTER_EVERY_MS } from '../../src/fleet/relay/registrar.js';
import { verifyActionsToken, DEFAULT_ACTIONS_AUDIENCES, verifyAppleNotification, isWithdrawal, isAllowed } from '../../src/fleet/coordinator/oidc.js';
import { sendInvite } from '../../src/fleet/coordinator/invite-email.js';
import { credentialFrom, isClientCredential, viewsAsMember } from '../../src/fleet/coordinator/credential.js';
import { RunnerTickets } from '../../src/fleet/coordinator/runner-tickets.js';
import { MEMBERS_PREFIX, membersRoute } from '../../src/fleet/coordinator/org-members.js';
import { TASKS_PREFIX, tasksRoute } from '../../src/fleet/coordinator/org-tasks.js';
import { MCP_TASKS_PREFIX, mcpTasksRoute } from '../../src/fleet/coordinator/mcp-tasks.js';
import { routingRoute } from '../../src/fleet/coordinator/org-routing.js';
import { limitKey, SINGLE_FLEET } from './limit-key.js';
import { spawningRoute } from '../../src/fleet/coordinator/org-spawning.js';
import { SPEND_PREFIX, APPROVALS_PREFIX, budgetsRoute } from '../../src/fleet/coordinator/org-budgets.js';
import { CUSTODY_PREFIX } from '../../src/fleet/coordinator/org-custody.js';
import { callbackPage } from '../../src/fleet/coordinator/oauth.js';
import { NOT_FRAMED } from './pages.js';
import { identify } from '../../src/fleet/coordinator/identity.js';
import { emailOf, installCommand, canInstall, runAsRefusal, PINS_FULL, RUN_AS_DEVICE, RUN_AS_NO_INSTALLER } from '../../src/fleet/coordinator/enrollment.js';
import { mcpRoutes, isMcpPath } from '../../src/mcp/routes.js';
import { HEARTBEAT_PING, HEARTBEAT_PONG } from '../../src/fleet/protocol/heartbeat.js';
import { decideRequest, DECIDE_MODEL, DECIDE_MODEL_FIELD } from '../../src/core/decide-questions.js';
import { FLEET_HEADER, readFleetHeader, tenantMode, legacyMove } from '../../src/fleet/coordinator/tenants.js';
import { MovingSeen, movingList, mcpNotice, reminderDue, reminderText, moveWindow, MOVE_REFRESH_MS, MOVE_RETRY_MS } from '../../src/fleet/coordinator/moving.js';
import { moveShape } from '../../src/fleet/protocol/relocate.js';
import { authRoute, pageAuthHost } from '../../src/fleet/coordinator/auth-host.js';
import { APPLE_WITHDRAWAL_HEADER, APPLE_WITHDRAWAL_PATH, readWithdrawal } from '../../src/fleet/coordinator/apple-notify.js';
import { settingsRoute } from '../../src/fleet/coordinator/fleet-settings.js';
import { OPERATOR_HEADER, OPAUDIT_PREFIX, OPAUDIT_KEPT_PREFIX, OPAUDIT_ADMIN_PREFIX, AUDIT_PREFIXES, OPAUDIT_SWEEP, OPAUDIT_COLLAPSE_MS, OPAUDIT_RETENTION_MS, OPERATOR_PER_MINUTE, MAX_GRANT_NONCES, MAX_OPAUDIT_KEPT, MAX_OPAUDIT_ADMIN, OPAUDIT_KEPT_MIN_AGE_MS, UNROUTED, auditKey, auditKind, auditResult, auditSweep, readOperatorHeader, operatorRoute, operatorRequester, operatorActor, operatorView, operatorEvents, operatorTasks, operatorApprovals, operatorMembers, operatorInvites, OPERATOR_VERBS, OPERATOR_TEXT } from '../../src/fleet/coordinator/operator.js';
import { checkGrant } from '../../src/fleet/protocol/operator-grant.js';
import { askDirectory } from './tenants-do.js';
import { exportRows, TENANT_SELF } from '../../src/fleet/coordinator/tenant-export.js';
import { Lifecycle, deletionNotice, SUSPENDED_TEXT, SUSPENDED_RETRY_AFTER_S, DELETED_TEXT, PURGING_TEXT } from '../../src/fleet/coordinator/lifecycle.js';
import { orgName, ORG_TEXT, MAX_MIRRORED_ORGS } from '../../src/fleet/coordinator/mint-owners.js';
import { FORGET_FLEET_PROTOCOL } from '../../src/fleet/protocol/intents.js';
import * as Sentry from '@sentry/cloudflare';
import { tagFleet } from './sentry.js';

/** How often to ask hosts for health if they have gone quiet. */
const ALARM_MS = 30_000;
/** The name each operator action on a fleet is written under in its record. */
const OPS_ACTIONS = Object.freeze(/** @type {Record<string, string>} */ ({
  'POST /ops/init': 'init',
  'POST /ops/status': 'status',
  'POST /ops/delete': 'delete',
  'DELETE /ops/delete': 'cancel-delete',
  'POST /ops/recovery-admin': 'recovery-admin',
}));

/** How soon a deleted fleet asks the directory again to mark it deleted. */
const DIRECTORY_RETRY_MS = 60_000;
/**
 * The longest a deleted fleet waits between asking the minter to forget it.
 * A minter that keeps refusing is asked after a minute, then two, then four,
 * and so on up to this, and never given up on: what it holds is this
 * fleet's GitHub access, which must go.
 */
const MINTER_RETRY_MAX_MS = 6 * 60 * 60_000;
/** When to ask the minter again after `tries` refusals. @param {number} tries */
const minterRetryIn = (tries) => Math.min(DIRECTORY_RETRY_MS * 2 ** Math.max(0, Math.min(tries - 1, 20)), MINTER_RETRY_MAX_MS);

/** How often a fleet in tenant mode tells the directory its counts for the operator's list (#reportSeen). */
const SEEN_EVERY_MS = 10 * 60_000;

/** The most one stored event may weigh: a host's largest is about 1,100 (#saveEvents). */
const EVENT_MAX_CHARS = 4_000;

/**
 * The most a host frame may weigh before it is parsed at all, and the most a
 * health frame may weigh before it is kept (webSocketMessage).
 *
 * A HEALTH FRAME IS KEPT AND SERVED AGAIN. recordHealth stores it whole,
 * keys nobody reads included, and GET /api/hosts hands it back to every
 * member who can see the box, so one box a member enrolled (and they may
 * enrol 25) could make this object hold and re-send whatever it liked, up to
 * the platform's own message limit, every fifteen seconds (seventh audit).
 *
 * Measured, not guessed: an ordinary frame is a few kilobytes, and the
 * heaviest honest one that could be built from sidecar.js health() — 40
 * running sessions each asking a 600-character question with six options, a
 * full bin of 100, two Xen Orchestras with 40 machines apiece and an hour of
 * their traffic — is 265 KB. 512 KiB is twice that.
 *
 * Every other frame is an answer, read once and dropped, and the largest the
 * host sends on purpose is a sealed pool page under the megabyte the fleet
 * carries in one message (xo-pools.js MAX_PAGE_BYTES). 2 MiB is twice that,
 * so the bound is only on what this object will parse, never on an answer.
 */
const HOST_FRAME_MAX = 2 * 1024 * 1024;
const HEALTH_FRAME_MAX = 512 * 1024;


/**
 * A comma or whitespace separated list from an environment variable.
 *
 * The Node coordinator has had one of these for a while; the Worker had not
 * needed one. Written out rather than imported because everything the Worker
 * shares with the Node side is deliberate, and a helper this small is not worth
 * a new coupling between them.
 *
 * @param {string|undefined} value
 */
function splitList(value) {
  return String(value || '')
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * The host of a configured origin, lower case, or null when there is none.
 *
 * @param {string|undefined} origin
 */
function hostOf(origin) {
  try {
    return origin ? new URL(String(origin)).hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * One question to the minting Worker, over its service binding.
 *
 * NAMING THIS FLEET, where the coordinator holds several: the one minter
 * mints for all of them, by a list of accounts per fleet (CONTRACT-T §3.5,
 * worker/src/minter.js). The same header the Worker hands this object, as
 * this object was told it. For a mint the minter checks it against the fleet
 * the runner's job token binds; for the rest it is this coordinator's word,
 * and none is a coordinator holding one fleet.
 *
 * @param {{ fetch: (url: string, init: RequestInit) => Promise<Response> }} minter
 * @param {string} path @param {unknown} ask
 * @param {string|null} fleet  the header's value, or null for none
 */
async function minterCall(minter, path, ask, fleet) {
  const res = await minter.fetch(`https://minter.internal${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(fleet ? { [FLEET_HEADER]: fleet } : {}) },
    body: JSON.stringify(ask),
  });
  return res.json();
}

export class Fleet {
  /**
   * @param {DurableObjectState} state
   * @param {Record<string, string|undefined>} env
   */
  constructor(state, env) {
    // The env as Cloudflare hands it, with no old name copied onto a new one:
    // the front door says why (worker.js, `guarded`), and the allowlist read
    // in #identify is the setting here that aliasing put back after it was
    // blanked.
    this.state = state;
    this.env = env;
    // WHICH FLEET THIS OBJECT HOLDS, and so the first part of every
    // rate-limit key it spends (limit-key.js). The bindings are shared by
    // every object on the deployment and count by key alone, so a key
    // without this is one allowance for every fleet. One fleet per
    // deployment today, so it is the constant; read at each call rather
    // than captured, because an object that holds one of several fleets
    // will learn which from the Worker's first request, after this has run.
    /** @type {string} */
    this.fleet = SINGLE_FLEET;
    // WHICH FLEET THIS OBJECT IS, as the Worker first told it (TENANT_SELF):
    // its id, slug and address, and the first admin a new tenant was made
    // with. Undefined until storage has been read; null in single mode, where
    // the Worker tells it nothing and it is the deployment's one fleet.
    /** @type {{ id: string, slug: string, origin: string, firstAdmin?: string, since: number }|null|undefined} */
    this.tenant = undefined;
    // A RECOVERY ADMIN THE OPERATOR NAMED, at this fleet's request, from
    // `ops.<domain>` (#operator): an address whose next verified sign-in is
    // made admin once, beside the founder and never instead of them (core.js
    // issueClient). Null when none, and again once it has been used.
    /** @type {string|null} */
    this.recoveryAdmin = null;
    // When this fleet last told the directory its counts (#reportSeen).
    this.seenReportedAt = 0;
    // WHO STILL USES THE OLD ADDRESS, for the legacy fleet after its move
    // (#noteSeen, moving.js): written at most every ten minutes, as
    // `legacySeen`. And the move the minter last signed for it (#signedMove).
    this.legacySeen = new MovingSeen();
    /** @type {{ move: any, signature: string }|null} */
    this.signedMove = null;
    // When the minter last refused or could not be asked, so a fleet whose
    // minter is down is not asking it again, and logging, on every /api/me.
    this.signedMoveFailedAt = 0;
    // Whether it has said which of two disagreeing allowlists it reads (#adopt).
    this.saidWhichSettings = false;
    // THIS FLEET'S STANDING ON A COORDINATOR THAT HOLDS SEVERAL (lifecycle.js):
    // suspended or not, a deletion an admin asked for, one the operator
    // scheduled, and when the operator made it. One row, `lifecycle`.
    this.lifecycle = new Lifecycle();
    // THE GITHUB ORGANIZATIONS THIS FLEET MINTS INTO, as the minter last took
    // them from its admins (mint-owners.js): `{ org: { by, at } }`, a copy kept
    // for the admins' list and the operator's. The minter's list is the one
    // that decides. One row, `mintOwners`.
    /** @type {Record<string, { by: string, at: number }>} */
    this.mintOwners = {};
    // OPERATOR ACCESS, as an admin last granted it (CONTRACT-T §4.3): the
    // grant their phone signed, kept as evidence, and the level and `until`
    // that every operator request is compared with. Null when off. One row,
    // `operatorGrant`.
    /** @type {{ grant: any, sig: string, kid: string, key: any, level: 'look'|'fix', from: number, until: number, grantedBy: string, usedAt: number|null }|null} */
    this.operatorGrant = null;
    /** The last row each read or refusal wrote, to count the same one again in it (#audit). @type {Map<string, { key: string, at: number }>} */
    this.auditLast = new Map();
    /** Changes the operator is making now, each holding a place in the record (#inKeptSlot). */
    this.keptReserved = 0;
    /** Operator requests answered this minute (#operatorApi). */
    this.operatorRate = { minute: 0, n: 0 };
    // Whether it has said its FLEETWRIGHT_AUTH_HOST is refused (#adopt).
    this.saidWhichAuthHost = false;
    const logger = {
      info: (/** @type {any[]} */ ...a) => console.log(...a),
      warn: (/** @type {any[]} */ ...a) => console.warn(...a),
      error: (/** @type {any[]} */ ...a) => console.error(...a),
      debug: () => {},
    };
    // The CURRENT socket per host. In-memory and rebuilt on wake, because it
    // is derived state: the truth is the attachment tags, this is the dedupe.
    /** @type {Map<string, WebSocket>} */
    this.sockets = new Map();

    // THIS COORDINATOR AS A PUSH RELAY SENDER, when push-apn-relay over HTTPS
    // is how it sends: its key, made the first time and kept in one row,
    // `pushRelay`, and its registration (src/fleet/relay/registrar.js). Null
    // with a binding, credentials of its own, or push off.
    /** @type {import('../../src/fleet/relay/registrar.js').RelayRegistrar|null} */
    this.registrar = null;

    this.core = new CoordinatorCore({
      logger,
      // THE PERSON NAMED AS THIS FLEET'S FIRST ADMIN, an address and never a
      // credential: only their verified sign-in is made admin by being first,
      // and on a fleet that has had one it recovers an admin, once
      // (CoordinatorCore#issueClient).
      firstAdmin: env.FLEETWRIGHT_FIRST_ADMIN || null,
      // WHO MAY SIGN IN AND WHAT THIS FLEET IS CALLED, as the deployment's
      // settings say. Read as they are in single mode; a fleet that is one of
      // several copies them once if it is the legacy fleet, and otherwise
      // starts with its own (#adopt, fleet-settings.js).
      settings: { allow: split(env.FLEETWRIGHT_AUTH_ALLOW), name: env.FLEETWRIGHT_NAME || null },
      // WHOSE NOTIFICATIONS THESE ARE, to the push relay: the fleet's id on a
      // coordinator that holds several, so one fleet cannot spend the
      // central sender's hour for all of them (CONTRACT-T §8.4). None with
      // one fleet: the sender is the fleet.
      push: pusherFromEnv(env, logger, {
        scope: () => this.#scope(),
        relayRegistrar: (relay) => (this.registrar = relayRegistrar({
          ...relay,
          // The host the invite has to name, when this coordinator is told
          // it. Without FLEETWRIGHT_PUBLIC_ORIGIN the relay's own domain
          // check is the only one, and a request's Host header is not asked:
          // the same object answers on workers.dev too.
          host: () => hostOf(env.FLEETWRIGHT_PUBLIC_ORIGIN),
          reset: String(env.FLEETWRIGHT_PUSH_RELAY_RESET ?? '').trim(),
          store: {
            read: () => this.state.storage.get('pushRelay'),
            // One row of fixed fields and a refusal's text cut to
            // MAX_ERROR_TEXT (registrar.js). The private key is in it, so
            // nothing that answers a request reads it but the registrar.
            write: (row) => this.state.storage.put('pushRelay', row),
          },
          fetchImpl: (input, init) => fetch(input, init),
          logger,
          defer: (p) => this.state.waitUntil?.(p),
        })),
      }),
      // A Worker request cannot outlive its invocation the way a Node process
      // can, so an intent waits far less long here than on a box.
      intentTimeoutMs: 60_000,
      // Absent is the normal case for a deployment that has not registered an
      // App, and is not an error: the paste route is first-class and a fresh
      // clone of this repo must work with no GitHub App at all.
      githubApp: {
        clientId: env.FLEETWRIGHT_GITHUB_CLIENT_ID,
        clientSecret: env.FLEETWRIGHT_GITHUB_CLIENT_SECRET,
      },
      // THE OAUTH RELAY, for a coordinator that is not ours: the App's id and
      // not its secret, and a relay registration (scripts/relay-register.mjs
      // prints these). Absent, or any part missing, is no relay.
      oauthRelay: (() => {
        const relay = relayEnv(env);
        return relay?.privateJwk ? relay : null;
      })(),
      // The Cloudflare OAuth client, same rule: absent means the paste route.
      // `scopes` is the client's registered scope list (dot-form names, plus
      // offline_access for a refresh token) and is required for the offer —
      // see offerOauth in core.js for why an unscoped authorize is worse than
      // no offer.
      cloudflareOauth: {
        clientId: env.FLEETWRIGHT_CLOUDFLARE_CLIENT_ID,
        clientSecret: env.FLEETWRIGHT_CLOUDFLARE_CLIENT_SECRET,
        scopes: env.FLEETWRIGHT_CLOUDFLARE_SCOPES,
      },
      // Where `provision` dispatches runner workflows, as owner/repo. Absent
      // means this fleet cannot start machines and says so — see
      // docs/runner-central.md.
      runnerRepo: env.FLEETWRIGHT_RUNNER_REPO || null,
      // Exactly "1": anything else, a "true" or a "yes" included, leaves the
      // fleet's repository on standard machines rather than guessing at money.
      runnerLarge: env.FLEETWRIGHT_RUNNER_LARGE === '1',
      // The browser's signing page, on the minting Worker's own hostname: where
      // a GitHub sign-in it started is sent back to (oauth.js, SIGNER_STATE_RE).
      signingOrigin: env.FLEETWRIGHT_SIGNING_ORIGIN || null,
      // THE MINTING WORKER, over its service binding. Present only where a
      // deployment binds it (wrangler.production.toml); the fork-safe config
      // binds nothing, and a runner there is minted for by a box or not at
      // all. The coordinator relays; the key is in the other Worker.
      minter: env.MINTER
        ? {
            mint: async (ask) => minterCall(env.MINTER, '/mint', ask, this.#minterFleet()),
            // People's Claude logins, for their own runners: the same Worker,
            // the same relay, never readable here (src/fleet/minter/claude.js).
            claude: async (route, ask) => minterCall(env.MINTER, `/claude/${route}`, ask, this.#minterFleet()),
            // Whether a runner can be started from a repository, asked as the
            // App, so setting your own runner repository needs no box.
            runnerRepo: async (ask) => minterCall(env.MINTER, '/runner-repo', ask, this.#minterFleet()),
            // The same for any role of a linked repository (#346).
            linkedRepo: async (ask) => minterCall(env.MINTER, '/linked-repo', ask, this.#minterFleet()),
            // A device's GitHub sign-in, finished where the client secret is.
            github: async (ask) => minterCall(env.MINTER, '/github/token', ask, this.#minterFleet()),
            // Each person's vault, and a box asking for what it was approved
            // to hold: relayed sealed both ways (src/fleet/minter/vault.js).
            vault: async (route, ask) => minterCall(env.MINTER, `/vault/${route}`, ask, this.#minterFleet()),
          }
        : null,
      // THE DECISION MODEL, only where all three are set: the switch, which
      // is exactly "1" and unset in every committed config; the AI binding
      // and the platform rate limit, which only wrangler.production.toml
      // declares. So a fork deploying wrangler.toml cannot spend, whatever it
      // sets (docs/decide.md).
      decide:
        env.FLEETWRIGHT_DECIDE === '1' && env.AI && env.DECIDE_RATE_LIMIT
          ? {
              ask: (/** @type {string} */ state) => this.#askModel(decideRequest(state)),
              rateLimit: async () => (await /** @type {any} */ (env.DECIDE_RATE_LIMIT).limit({ key: limitKey(this.fleet, 'decide', 'all') }))?.success === true,
              budget: env.DECIDE_NEURONS_PER_DAY,
              // EVERY FLEET TOGETHER, where there are several: this fleet's
              // day is its own, and DECIDE_NEURONS_PER_DAY is the
              // deployment's ceiling on the sum, kept by the directory
              // (decide.js, Ceiling; tenants-do.js, decide).
              ceiling: tenantMode(env) && env.TENANTS
                ? { spend: async (/** @type {number} */ neurons, /** @type {string} */ day) => (await askDirectory(env, 'decide', { neurons, day }))?.admitted === true }
                : null,
            }
          : null,
      // THE MODEL'S PICK AMONG MEMBERS (docs/routing.md), a switch of its own
      // on top of everything the decision model needs: exactly "1", and unset
      // in every committed config. The core uses it only where `decide` is
      // set, because the rate limit and the day's budget are that one's. The
      // same model, the same one call, a different question.
      route:
        env.FLEETWRIGHT_ROUTE_MODEL === '1' && env.FLEETWRIGHT_DECIDE === '1' && env.AI && env.DECIDE_RATE_LIMIT
          ? { pick: (/** @type {{ state: string, questions: Record<string, any> }} */ q) => this.#askModel({ model: DECIDE_MODEL_FIELD, state: q.state, questions: q.questions }) }
          : null,
    });
    // THE DECISION MODEL, as the deployment configured it, kept so #adopt can
    // take it away from every fleet but the legacy one (CONTRACT-T §3.3):
    // FLEETWRIGHT_DECIDE is the deployment's switch, and its day's budget is
    // what Eli pays for, so in v1 only his fleet's sessions are decided.
    this.decideConfigured = { decide: this.core.decide, router: this.core.router };
    // THE MOVE, for `relocate` (core.js #relocating): this object alone
    // knows which fleet it is, who came by which address, and how to ask the
    // minter.
    this.core.moving = {
      state: () => this.#move(),
      hostOn: (hostId) => {
        const move = this.#move();
        return move ? this.legacySeen.hostOn(hostId, move.since) : null;
      },
      signed: () => this.#signedMove(),
    };
    // A runner ticket is minted at dispatch and spent by a job that starts
    // minutes later — a gap this object is evicted across as a matter of
    // course, so it goes to storage the moment it is minted.
    this.core.onStateChanged = () => {
      // AND THE TWO THINGS A DISPATCH CAN NOW CHANGE: somebody's runner
      // repository, and a session waiting for its runner to join. One `put`
      // per key rather than a batch object, so test/do-key-bounds.test.js —
      // which scans for each named put — sees every key this object writes
      // and can ask what bounds it. A batch hid two of them from it.
      const write = Promise.all([
        this.state.storage.put('runnerTickets', this.core.runnerTickets.serialise()),
        this.state.storage.put('runnerRepos', this.core.runnerRepos.serialise()),
        // Each person's archive and templates repositories (linked-repos.js).
        this.state.storage.put('linkedRepos', this.core.linkedRepos.serialise()),
        // The organization's members, ONE ROW EACH under `members:<id>` and
        // only the rows that changed (org-members.js, takeChanges): a member
        // carries 4 KiB of instructions, and one value for all of them would
        // hold about a dozen. Bounded by MAX_MEMBERS rows of one checked
        // record each (test/members-coordinator.test.js measures the widest).
        this.#writeMembers(),
        // The fleet's tasks, one row each under `tasks:<id>` for the same
        // reason (org-tasks.js): a task with its brief, result and handoffs
        // is up to about 20 KiB, and MAX_TASKS of them are kept.
        this.#writeTasks(),
        // MCP tasks, one row each under `mcptasks:` (mcp-tasks.js): written
        // before a handle is given out, because the spec says one exists
        // before its id does. MCP_TASKS_KEPT rows at most, each a checked
        // record of a few hundred bytes, and none kept past a day and an hour.
        this.#writeMcpTasks(),
        // What members have spent, the approvals a start waits on, and what a
        // budget does: only the rows that changed (org-budgets.js).
        this.#writeBudgets(),
        // Who may start as each member, as the minter last signed it: one row
        // a member under `custody:<id>`, and only when the list differs from
        // the one held (org-custody.js).
        this.#writeCustody(),
        // The fleet's routing record and the day's count of asks put to a
        // model, when either moved (org-routing.js).
        ...(this.core.routing.takeChange() ? [this.state.storage.put('routing', this.core.routing.serialise())] : []),
        // Who may sign in and the fleet's name, where it keeps its own, when
        // an admin changed one (fleet-settings.js).
        ...(this.core.settings.takeChange() ? [this.state.storage.put('settings', this.core.settings.serialise())] : []),
        // What sessions started by sessions run on, and each live tree's
        // day's count and root, when any of it moved (org-spawning.js).
        ...(this.core.spawning.takeChange() ? [this.state.storage.put('spawning', this.core.spawning.serialise())] : []),
        this.state.storage.put('runnerStarts', this.core.serialiseRunnerStarts()),
        // Machines kept ready, and which were made for it.
        this.state.storage.put('vmStandby', this.core.serialiseStandby()),
        // Hypervisor setups: begun, then run a minute later, then reporting
        // for several more — every gap one this object is evicted across.
        this.state.storage.put('xosetups', this.core.serialiseSetups()),
        // A pool's own machine asking to join, waiting on its owner for a day.
        this.state.storage.put('holderJoins', this.core.serialiseHolderJoins()),
        // Enrolled machines: a temporary one retired between two connects
        // was otherwise revoked only in memory (core.js ephemeralHostRetired).
        this.state.storage.put('hostIds', this.core.hostIds.serialise()),
        // Pins, which a removed person's go with (core.js #forgetPerson) and
        // which came back from storage after a restart until this was here.
        this.state.storage.put('enrollment', this.core.enrollment.serialise()),
        // Join tokens, which a removed person's go with as their pins do, and
        // which live for days, so an eviction is certain to fall inside one.
        this.state.storage.put('joinTokens', this.core.joinTokens.serialise()),
        // The hour's pushes each person has had, and the pool losses said to
        // them: allowances that were per rebuild while they lived in memory
        // (core.js serialisePushLimits).
        this.state.storage.put('pushLimits', this.core.serialisePushLimits()),
        // Whether each person's Xen Orchestra has the reconnect watchdog, as
        // the setup that learned it said: a fact that outlives the setup and
        // the hour, read by the push about a pool it loses (core.js
        // serialiseXoWatchdogs).
        this.state.storage.put('xoWatchdogs', this.core.serialiseXoWatchdogs()),
        // GitHub codes handed to boxes, as hashes, for ten minutes: the list
        // the minter refuses a device's sign-in from, which a box waiting out
        // an eviction would otherwise find empty (core.js #rememberBoxSignIn).
        this.state.storage.put('boxSignIns', this.core.serialiseBoxSignIns()),
        // The people removed that one of the fleet's boxes has not yet said
        // it forgot, each box's debt being a moment on its enrolment above
        // (core.js #forgetOnBoxes).
        this.state.storage.put('removals', this.core.serialiseRemovals()),
        // What people signed for the fleet to send in their name while they
        // are not there, kept ready machines' for a month (delegations.js).
        this.state.storage.put('delegations', this.core.delegations.serialise()),
        // The day's spend on the decision model and its per-host and
        // per-session windows: a cap held in memory is a cap per rebuild
        // (src/fleet/coordinator/decide.js).
        this.state.storage.put('decide', this.core.decideLimits.serialise()),
      ])
        // Caught for the same reason the event ring's write is: an unhandled
        // rejection on a floating promise aborts the whole Durable Object, and
        // losing one ticket write costs an unattributed runner rather than
        // every socket in the fleet.
        .catch((e) => console.warn(`fleet: could not persist runner tickets: ${e?.message || e}`));
      this.state.waitUntil?.(write);
    };

    // Coalesced per invocation: several events can be recorded while handling
    // one message, and a DO storage write per line would be wasteful.
    let pending = null;
    this.core.onEvents = () => {
      if (pending) return;
      pending = Promise.resolve()
        .then(() => {
          pending = null;
          return this.#saveEvents();
        })
        // CAUGHT, and this line is load-bearing. `state.waitUntil?.()` below
        // guards itself into doing nothing when waitUntil is absent, so this
        // promise floats — and an unhandled rejection ABORTS THE WHOLE DURABLE
        // OBJECT: every WebSocket resets (hosts see 1006 read ECONNRESET),
        // every in-flight request dies (phones see "the network connection was
        // lost"), on every action that records an event. A fleet-wide outage,
        // caused by failing to persist a log line. The event ring is a
        // convenience; losing one write of it must never cost more than a
        // warning.
        .catch((e) => console.warn(`fleet: could not persist the event ring: ${e?.message || e}`));
      this.state.waitUntil?.(pending);
    };

    // THE HEARTBEAT, ANSWERED BY THE RUNTIME. A host asks "are you there" every
    // twenty seconds, for weeks, and with `acceptWebSocket` this object is
    // evicted between messages — so a heartbeat that reached webSocketMessage
    // would wake it (and bill for it) every twenty seconds per host, for a
    // frame whose whole answer is a constant. setWebSocketAutoResponse matches
    // the request byte for byte and replies from the runtime without waking
    // anything, which is the same cost the protocol-level ping had: none. The
    // strings are the shared constants and nothing else, because the match is
    // on bytes; see protocol/heartbeat.js. The core also answers a ping that
    // does reach it, so the Node harness and a runtime without this call
    // behave the same on the wire — this line is the cost optimisation, not
    // the behaviour.
    //
    // Guarded because the unit tests hand this class a fake state with no such
    // method, and the pair class is a workerd global.
    if (typeof this.state.setWebSocketAutoResponse === 'function' && typeof WebSocketRequestResponsePair !== 'undefined') {
      this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair(HEARTBEAT_PING, HEARTBEAT_PONG));
    }

    // Rebuilt on wake: hibernation means this object is evicted between
    // messages, and every socket that is still open comes back with the host id
    // we attached to it.
    this.state.blockConcurrencyWhile(async () => {
      // A DELETED FLEET'S OBJECT KEEPS ITS TOMBSTONE AND NOTHING ELSE
      // (#purge): it is that, and reads nothing back, so nothing it would
      // write on the way (its settings, its rows) comes back after
      // storage.deleteAll().
      const self = /** @type {any} */ (await this.state.storage.get(TENANT_SELF));
      if (self?.status === 'deleted') {
        this.tenant = self;
        return;
      }
      this.lifecycle.restore(await this.state.storage.get('lifecycle'));
      this.#restoreGrant(await this.state.storage.get('operatorGrant'));
      this.#restoreMintOwners(await this.state.storage.get('mintOwners'));
      this.core.hostIds.restore(/** @type {any[]} */ ((await this.state.storage.get('hostIds')) || []));
      this.core.clients.restore(/** @type {any[]} */ ((await this.state.storage.get('clients')) || []));
      // Which first-admin setting has already made somebody admin, so one left
      // in place does not do it again after an eviction.
      this.core.firstAdminUsed = /** @type {string|null} */ ((await this.state.storage.get('firstAdminUsed')) ?? null);
      // The fleet's own allowlist and name, when it keeps them, and a
      // recovery admin the operator named at its request: both before it
      // knows which fleet it is, because knowing reads them.
      this.core.settings.restore(await this.state.storage.get('settings'));
      this.recoveryAdmin = /** @type {string|null} */ ((await this.state.storage.get('recoveryAdmin')) ?? null);
      this.core.recoveryAdmin = this.recoveryAdmin;
      this.legacySeen.restore(await this.state.storage.get('legacySeen'));
      // Which fleet this is, when it has been told: before anything that
      // reads its first admin or spends a rate limit.
      this.#adopt((await this.state.storage.get(TENANT_SELF)) ?? null);
      await this.#saveSettings();
      // Separate store, separate key. A runner token that did not survive a
      // deploy would break every repository holding one, silently.
      this.core.runnerTokens.restore(/** @type {any[]} */ ((await this.state.storage.get('runnerTokens')) || []));
      // Minted at dispatch, spent by a job minutes later, across an eviction.
      this.core.runnerTickets.restore(/** @type {any[]} */ ((await this.state.storage.get('runnerTickets')) || []));
      // Each person's own runner repository, and sessions waiting for a runner.
      this.core.runnerRepos.restore(await this.state.storage.get('runnerRepos'));
      this.core.linkedRepos.restore(await this.state.storage.get('linkedRepos'));
      // One row a member (above). A storage with no `list` holds none.
      this.core.org.restore(this.state.storage.list ? await this.state.storage.list({ prefix: MEMBERS_PREFIX }) : []);
      // One row a task, and the counter that numbers them.
      this.core.tasks.restore(
        this.state.storage.list ? await this.state.storage.list({ prefix: TASKS_PREFIX }) : [],
        await this.state.storage.get('taskSeq'),
      );
      // One row an MCP task (mcp-tasks.js), so a client polling across an
      // eviction is answered from where it was.
      this.core.mcpTasks.restore(this.state.storage.list ? await this.state.storage.list({ prefix: MCP_TASKS_PREFIX }) : []);
      this.core.routing.restore(await this.state.storage.get('routing'));
      this.core.spawning.restore(await this.state.storage.get('spawning'));
      // One row a member's month and one an approval (org-budgets.js).
      this.core.budgets.restore({
        settings: await this.state.storage.get('budgetSettings'),
        spend: this.state.storage.list ? await this.state.storage.list({ prefix: SPEND_PREFIX }) : [],
        approvals: this.state.storage.list ? await this.state.storage.list({ prefix: APPROVALS_PREFIX }) : [],
        seq: await this.state.storage.get('approvalSeq'),
      });
      // One row a member's custodians, and when the list was last heard to
      // change. With no time kept nothing was ever heard, which is not the
      // same as a list that names nobody (org-custody.js).
      this.core.custody.restore({
        at: await this.state.storage.get('custodyAt'),
        members: this.state.storage.list ? await this.state.storage.list({ prefix: CUSTODY_PREFIX }) : [],
      });
      this.core.restoreRunnerStarts(await this.state.storage.get('runnerStarts'));
      this.core.restoreStandby(await this.state.storage.get('vmStandby'));
      this.core.restoreSetups(await this.state.storage.get('xosetups'));
      this.core.restoreHolderJoins(await this.state.storage.get('holderJoins'));
      this.core.restorePushLimits(await this.state.storage.get('pushLimits'));
      this.core.restoreXoWatchdogs(await this.state.storage.get('xoWatchdogs'));
      this.core.restoreBoxSignIns(await this.state.storage.get('boxSignIns'));
      this.core.restoreRemovals(await this.state.storage.get('removals'));
      this.core.delegations.restore(await this.state.storage.get('delegations'));
      this.core.decideLimits.restore(await this.state.storage.get('decide'));
      this.core.invites.load((await this.state.storage.get('invites')) || []);
      // The relay key, made now if this is the first start that needs one,
      // and said in the log until it is registered. With an invite waiting,
      // an alarm is armed if none is, so a fleet with no box connected still
      // tries again (alarm, below).
      if (this.registrar) {
        try {
          await this.registrar.ensureKey();
          if ((await this.registrar.waiting()) && typeof this.state.storage.getAlarm === 'function' && (await this.state.storage.getAlarm()) == null) {
            await this.state.storage.setAlarm(Date.now() + REGISTER_EVERY_MS);
          }
        } catch (e) {
          console.warn(`push: could not make or read this coordinator's relay key: ${/** @type {Error} */ (e).message || e}`);
        }
      }
      // Written straight back when a pin saved before pins had ids was given
      // one, so the id a listing shows still cancels it after the next restart.
      if (this.core.enrollment.restore(/** @type {any[]} */ ((await this.state.storage.get('enrollment')) || []))) await this.#saveEnrollment();
      // Join tokens, waiting and spent: a spending forgotten across an
      // eviction would let a copy's presentation pass for an unknown token.
      this.core.joinTokens.restore(await this.state.storage.get('joinTokens'));
      // MCP clients that registered themselves. A Durable Object is evicted
      // between messages as a matter of course, so a registration held only
      // in memory is one that expires whenever traffic goes quiet — and the
      // client finds out after a person has already signed in.
      this.core.mcpAuthorizations.restore(/** @type {any[]} */ ((await this.state.storage.get('mcpClients')) || []));
      // Tokens already exchanged for a credential. An eviction is routine
      // here, and a single-use thing that becomes reusable after one is not
      // single-use.
      this.core.spentTokens.restore(/** @type {any[]} */ ((await this.state.storage.get('spentTokens')) || []));
      // The event ring, under its OWN key. Hibernation is by design here, so a
      // RAM-only ring meant "what happened while you were asleep" was answered
      // by whatever had accumulated since the last eviction — usually nothing.
      const events = /** @type {any[]} */ ((await this.state.storage.get('events')) || []);
      if (Array.isArray(events)) this.core.events.push(...events);
      const devices = (await this.state.storage.get('devices')) || [];
      for (const device of /** @type {any[]} */ (devices)) this.core.devices.set(device.token, device);
      // One socket per host, and only one. After a reconnect storm — which is
      // what an outage is — getWebSockets() can hold SEVERAL sockets tagged
      // with the same hostId: the live one and the half-open corpses of every
      // previous connection. Registering them in a loop means last-one-wins,
      // and the last may be a corpse: sends then go into a dead socket with no
      // error and every intent waits out its full timeout. Everything logs
      // "connected"; nothing routes. So duplicates are closed as they are
      // found, and the survivor is the registered one.
      for (const socket of this.state.getWebSockets()) {
        const hostId = this.#hostIdOf(socket);
        if (!hostId) continue;
        const previous = this.sockets.get(hostId);
        if (previous && previous !== socket) {
          try { previous.close(1012, 'superseded'); } catch { /* already gone */ }
        }
        this.sockets.set(hostId, socket);
        this.core.hostConnected(hostId, (msg) => socket.send(JSON.stringify(msg)));
      }
    });
  }

  /**
   * Who is signing in, and are they allowed.
   *
   * One function for `/api/session` and for the remote MCP sign-in, and the
   * SAME function the Node coordinator calls — see identity.js.
   *
   * @param {string} idToken
   */
  #identify(idToken) {
    return identify(idToken, {
      issuers: split(this.env.FLEETWRIGHT_AUTH_ISSUERS),
      audiences: split(this.env.FLEETWRIGHT_AUTH_AUDIENCES),
      allow: this.#allowed(),
      invites: this.core.invites,
      spent: this.core.spentTokens,
    });
  }

  /**
   * Who may sign in: this fleet's allowlist, which is FLEETWRIGHT_AUTH_ALLOW
   * in single mode and the fleet's own in tenant mode (fleet-settings.js),
   * and the addresses named as first admin and as recovery admin, each
   * allowed by being named. Naming somebody the first admin and then refusing
   * their sign-in because the allowlist was left empty would make the
   * setting a trap.
   *
   * BOTH, SIDE BY SIDE. The recovery admin used to stand in for the first
   * admin, here and in the core, so naming one took the founder off the
   * list: the fleet's founder, who had not lost anything, could no longer
   * sign in to it.
   */
  #allowed() {
    const named = [this.#firstAdmin(), this.recoveryAdmin].filter((e) => typeof e === 'string' && e !== '');
    return [...this.core.settings.allow(), ...named];
  }

  /**
   * WHOSE FIRST SIGN-IN MAKES AN ADMIN HERE. A fleet made with a first admin
   * named (a new tenant's) has that address and only that address: the
   * deployment's FLEETWRIGHT_FIRST_ADMIN names the person for the fleet the
   * deployment was made for, and reading it in every tenant's object would
   * make that person the founder, or the recovered admin, of every fleet on
   * the coordinator. Every other fleet, the legacy one included, reads the
   * setting as it always did. The operator's recovery admin is not this
   * (#allowed, core.js recoveryAdmin).
   */
  #firstAdmin() {
    return this.tenant?.firstAdmin || String(this.env.FLEETWRIGHT_FIRST_ADMIN || '').toLowerCase().trim() || null;
  }

  /**
   * Become the fleet `tenant` describes: its id keys every rate limit this
   * object spends, and its first admin, when it was made with one, is the one
   * the core founds the fleet with.
   *
   * @param {{ id: string, slug: string, origin: string, firstAdmin?: string, since: number }|null} tenant
   */
  #adopt(tenant) {
    this.tenant = tenant;
    if (!tenant) return;
    this.fleet = tenant.id;
    this.core.firstAdmin = this.#firstAdmin();
    // ITS OWN ALLOWLIST AND NAME, in tenant mode only: a fleet that is one of
    // several reads nothing of the deployment's, past the legacy fleet's one
    // copy of what it had. Single mode with a stored identity (tenant mode
    // switched off again) reads the environment, as it did before.
    const mode = tenantMode(this.env);
    // ITS ID, FOR SIGNATURES (protocol 27): what a device signs beside a
    // box's name, and what a box at 27 is told it is in. In tenant mode only,
    // as the push scope is (#scope): with tenant mode switched off again this
    // is the deployment's one fleet, which signs as it did before 27.
    this.core.fleetId = mode ? tenant.id : null;
    // THE DECISION MODEL FOR THE LEGACY FLEET ALONE, in tenant mode (v1): the
    // deployment's switch and budget are Eli's, and a fleet of its own did not
    // ask for a model to read its sessions. Single mode keeps what it had.
    const decides = !mode || mode.legacy?.slug === tenant.slug;
    this.core.decide = decides ? this.decideConfigured.decide : null;
    this.core.router = decides ? this.decideConfigured.router : null;
    if (mode) this.core.settings.adopt({ slug: tenant.slug, legacy: mode.legacy?.slug === tenant.slug, now: Date.now() });
    // ITS SIGN-INS THROUGH THE AUTH HOST, when the deployment names one and
    // holds several fleets (CONTRACT-T §3.6): every provider's redirect is
    // the auth host's, and the state carries this fleet's slug so the auth
    // host knows where to hand the code. Unset, its own callbacks as before.
    // Only `auth.<domain>`: any other name is refused (tenants.js,
    // authHostOf), said once here, and this fleet signs in at its own
    // address rather than at one nothing answers.
    this.core.authRoute = mode ? authRoute({ authHost: mode.authHost, domain: mode.domain, slug: tenant.slug }) : null;
    if (mode?.authRefusal && !this.saidWhichAuthHost) {
      this.saidWhichAuthHost = true;
      console.warn(`fleet: ${mode.authRefusal}`);
    }
    // SAID ONCE, AND PLAINLY, when the copy and the environment disagree:
    // which one this fleet is reading, so an edit that seems to have
    // vanished after tenant mode was switched off or on again has a line in
    // the log that says where it went (fleet-settings.js, divergence).
    const differ = this.core.settings.divergence();
    if (differ.length && !this.saidWhichSettings) {
      this.saidWhichSettings = true;
      const names = differ.join(' and ');
      console.warn(mode
        ? `fleet: ${names} in this deployment's settings no longer match this fleet's own copy, made the first time it was one of several. Tenant mode is on, so the fleet's own copy is what it reads; the environment is not read for it, and is not changed to match.`
        : `fleet: tenant mode is off, so this fleet reads ${names} from the deployment's settings again. Its own copy, which its admins may have changed while tenant mode was on, differs and is not read, and is what will be read if tenant mode is switched on again.`);
    }
  }

  /** Write this fleet's own settings when they were made or changed (fleet-settings.js). */
  async #saveSettings() {
    if (this.core.settings.takeChange()) await this.state.storage.put('settings', this.core.settings.serialise());
  }

  /**
   * This fleet as the minting Worker is told it (minterCall): its id, name
   * and address in tenant mode, as the Worker told this object, and nothing
   * otherwise, as the push scope and the signatures' fleet are not (#scope,
   * #adopt). A string, because it is a header's value.
   */
  #minterFleet() {
    if (!tenantMode(this.env) || !this.tenant) return null;
    return JSON.stringify({ id: this.tenant.id, slug: this.tenant.slug, origin: this.tenant.origin });
  }

  /**
   * The push relay's `scope` for this fleet's notifications: its id, in
   * tenant mode, where one sender sends for every fleet on the coordinator
   * and the relay caps each scope as it capped a whole fleet. Null otherwise.
   */
  #scope() {
    return tenantMode(this.env) && this.tenant ? this.tenant.id : null;
  }

  /**
   * Tell the directory how many machines and phones this fleet has, at most
   * every ten minutes, so the operator's list (CONTRACT-T §4.1) is read from
   * the directory and never from here. Counts and a time only. Not awaited:
   * a directory that cannot be told costs a stale count, never the request.
   */
  #reportSeen(force = false) {
    if (!this.tenant || this.tenant.status === 'deleted' || !tenantMode(this.env) || !this.env.TENANTS) return;
    const now = Date.now();
    if (!force && now - this.seenReportedAt < SEEN_EVERY_MS) return;
    this.seenReportedAt = now;
    // AND WHAT THE OPERATOR'S LIST SHOWS OF ITS STANDING, said again the
    // moment it changes (`force`): a deletion scheduled and who confirmed it,
    // an admin asking for one, and the organizations it mints into, which the
    // operator may see and not set (decision 4).
    const report = askDirectory(this.env, 'seen', {
      slug: this.tenant.slug,
      hosts: this.core.hostIds.list().length,
      devices: this.core.devices.size,
      ...this.lifecycle.seen(),
      owners: this.#legacy() ? null : Object.keys(this.mintOwners).sort(),
      access: this.#liveGrant(now) ? { on: true, level: /** @type {any} */ (this.operatorGrant).level, until: /** @type {any} */ (this.operatorGrant).until } : { on: false },
    })
      .catch((/** @type {any} */ e) => console.warn(`fleet: could not tell the directory this fleet's counts: ${e?.message || e}`));
    this.state.waitUntil?.(report);
  }

  /**
   * THE LEGACY FLEET'S MOVE, once it has happened (tenants.js legacyMove):
   * from and to, since when, and when the old address retires. Null for every
   * other fleet, before FLEETWRIGHT_LEGACY_MOVED, and in single mode.
   */
  #move() {
    const mode = tenantMode(this.env);
    if (!mode?.legacy || !this.tenant || this.tenant.slug !== mode.legacy.slug) return null;
    return legacyMove(mode, Date.now());
  }

  /**
   * Which address a request came by, from what the Worker said: `legacy`
   * after the move on the old host, `canonical` for any other the Worker
   * passed, and null for one it did not (single mode, this object's own
   * calls to itself), which is nobody arriving anywhere.
   *
   * @param {Request} request @returns {'legacy'|'canonical'|null}
   */
  #via(request) {
    const raw = request.headers.get(FLEET_HEADER);
    if (raw === null) return null;
    return readFleetHeader(raw)?.via === 'legacy' ? 'legacy' : 'canonical';
  }

  /**
   * A machine or a device arriving since the move, by one address or the
   * other (moving.js MovingSeen). In memory, and written at most once every
   * ten minutes, never awaited: a lost write costs a row that reads as not
   * seen since the move, which is the honest answer to have nothing else.
   *
   * @param {'host'|'client'} kind @param {string} id @param {'legacy'|'canonical'|null} via @param {boolean} [mcp]
   */
  #noteSeen(kind, id, via, mcp = false) {
    const move = via ? this.#move() : null;
    if (!move || !via) return;
    const now = Date.now();
    if (!this.legacySeen.note(kind, id, via, move.since, now, mcp)) return;
    this.legacySeen.saved(now);
    const write = this.state.storage.put('legacySeen', this.legacySeen.serialise())
      .catch((/** @type {any} */ e) => console.warn(`fleet: could not write who still uses the old address: ${e?.message || e}`));
    this.state.waitUntil?.(write);
  }

  /**
   * The move the minter signed for this fleet (worker/src/minter.js
   * `/relocate`), asked once and kept until a week before it ends, unless it
   * already ends when the old address retires. Null when there is no move,
   * no minter, or the minter did not sign one: a phone then keeps its address
   * and a machine is not asked to move, both of which say so.
   *
   * @returns {Promise<{ move: any, signature: string }|null>}
   */
  async #signedMove() {
    const move = this.#move();
    if (!move || !this.env.MINTER || !this.tenant) return null;
    const now = Date.now();
    const kept = this.signedMove;
    // STILL GOOD is not the same as not due: a move inside its last week is
    // asked for again, and while that fails the one kept still holds until
    // its own notAfter. Null only when there is nothing valid to give.
    const valid = kept && kept.move.from === move.from && kept.move.to === move.to && kept.move.notBefore >= move.since
      && now >= kept.move.notBefore && now < kept.move.notAfter ? kept : null;
    if (valid && (valid.move.notAfter - now > MOVE_REFRESH_MS || valid.move.notAfter >= move.retiresAt)) return valid;
    if (now - this.signedMoveFailedAt < MOVE_RETRY_MS) return valid;
    try {
      /** @type {any} */
      const r = await minterCall(/** @type {any} */ (this.env.MINTER), '/relocate', { from: move.from, to: move.to, ...moveWindow(move, now) }, this.#minterFleet());
      const shaped = r?.ok ? moveShape({ move: r.move, signature: r.signature }) : null;
      if (!shaped || shaped.move.fleet !== this.tenant.id || shaped.move.to !== move.to || shaped.move.from !== move.from) {
        this.signedMoveFailedAt = now;
        console.warn(`fleet: the minter did not sign a move for this fleet: ${r?.error?.code || 'not in the shape a move takes'}; asked again in a minute`);
        return valid;
      }
      this.signedMove = shaped;
      this.signedMoveFailedAt = 0;
      return shaped;
    } catch (e) {
      this.signedMoveFailedAt = now;
      console.warn(`fleet: could not ask the minter for a move: ${/** @type {any} */ (e)?.message || e}; asked again in a minute`);
      return valid;
    }
  }

  /**
   * What GET /api/moving lists, after the move (moving.js movingList): every
   * machine enrolled for good, and every live credential.
   */
  #movingList() {
    const move = /** @type {{ from: string, to: string, since: number, retiresAt: number }} */ (this.#move());
    const hosts = this.core.hostIds.list()
      .filter((/** @type {any} */ h) => !h.ephemeral)
      .map((/** @type {any} */ h) => {
        const entry = this.core.registry.hosts.get(h.hostId);
        const protocol = entry?.health?.protocol;
        return { hostId: h.hostId, protocol: Number.isInteger(protocol) ? protocol : null, connected: entry?.connected === true };
      });
    const clients = this.core.clients.list()
      .filter((/** @type {any} */ c) => !c.revokedAt)
      .map((/** @type {any} */ c) => ({ id: c.id, name: c.name, email: c.email ?? null }));
    return movingList(move, this.legacySeen, hosts, clients);
  }

  /**
   * Each week from two weeks before the old address retires, while machines
   * or phones still use it, the admins are told how many (moving.js). Run
   * from alarm(), after the next alarm is armed.
   */
  async #remindMoving() {
    const move = this.#move();
    if (!move) return;
    const now = Date.now();
    if (!reminderDue(move, this.legacySeen.since === move.since ? this.legacySeen.toldAt : null, now)) return;
    const list = this.#movingList();
    if (!list.hosts.length && !list.devices.length) return;
    this.legacySeen.begin(move.since);
    this.legacySeen.toldAt = now;
    this.legacySeen.saved(now);
    await this.state.storage.put('legacySeen', this.legacySeen.serialise());
    const text = reminderText(move, list.hosts.length, list.devices.length);
    this.core.record({ event: 'fleet.moving', actor: null, text });
    try {
      await this.core.tellAdmins({ title: 'Still on the old address', body: text, event: 'fleet.moving' });
    } catch (e) {
      console.warn(`fleet: could not tell the admins what still uses the old address: ${/** @type {any} */ (e)?.message || e}`);
    }
  }

  /** Whether this is the legacy fleet, on a coordinator that holds several. */
  #legacy() {
    const mode = tenantMode(this.env);
    return Boolean(mode?.legacy && this.tenant && this.tenant.slug === mode.legacy.slug);
  }

  /**
   * Whether this fleet has an operator who may make, suspend and delete it,
   * and a list of organizations of its own: a fleet of its own on a
   * coordinator that holds several. Not single mode, which has no operator,
   * and not the legacy fleet, whose list is the setting and which is not
   * deleted from here.
   */
  #ownFleet() {
    return Boolean(tenantMode(this.env) && this.tenant && !this.#legacy());
  }

  /** @param {unknown} kept */
  #restoreMintOwners(kept) {
    /** @type {Record<string, { by: string, at: number }>} */
    const out = {};
    const orgs = /** @type {any} */ (kept)?.orgs;
    if (orgs && typeof orgs === 'object') {
      for (const [org, v] of Object.entries(orgs).slice(0, MAX_MIRRORED_ORGS)) {
        if (orgName(org) === org && typeof v?.by === 'string' && Number.isSafeInteger(v?.at)) out[org] = { by: v.by, at: v.at };
      }
    }
    this.mintOwners = out;
  }

  /** Write this fleet's standing (lifecycle.js). */
  async #saveLifecycle() {
    await this.state.storage.put('lifecycle', this.lifecycle.serialise());
  }

  /**
   * The answer a suspended fleet gives everything but its operator: one
   * sentence, and when to ask again, so a machine backs off rather than
   * reconnecting every few seconds.
   */
  #suspendedAnswer() {
    return new Response(JSON.stringify({ ok: false, error: { code: 'suspended' }, text: SUSPENDED_TEXT }), {
      status: 503,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'retry-after': String(SUSPENDED_RETRY_AFTER_S) },
    });
  }

  /**
   * A person who withdrew consent at Apple, or deleted their Apple account,
   * signed out of this fleet: every credential of theirs revoked, their
   * devices with them, and the boxes they hold told. Found by the Apple user
   * id their sign-ins were bought with (core.js withdrawnAtApple), since
   * Apple's notification carries that and no address.
   *
   * @param {{ sub?: string|null, email?: string|null }} who @param {string} type
   */
  async #appleWithdrawn(who, type) {
    const r = this.core.withdrawnAtApple(who, type);
    if (r.revoked) {
      await this.#saveClients();
      await this.#saveDevices();
    }
    this.#closeRevoked(r.hosts);
  }

  /** And a deleted one's, from its tombstone. Never adopted again (#knowTenant). */
  #deletedAnswer() {
    return json({ ok: false, error: { code: 'deleted' }, text: DELETED_TEXT }, 410);
  }

  /** Every host's socket closed, with why. @param {number} code @param {string} why */
  #closeAllHosts(code, why) {
    for (const socket of this.state.getWebSockets()) {
      try {
        socket.close(code, why);
      } catch {
        // already gone
      }
    }
  }

  /**
   * The alarm, armed within the slow pass's time if it is not already, so a
   * deletion scheduled on a fleet with no machine connected is still told
   * each day and still happens.
   */
  async #armSoon() {
    if (typeof this.state.storage.getAlarm !== 'function') return;
    const next = await this.state.storage.getAlarm();
    const soon = Date.now() + CLAUDE_CHECK_MS;
    if (next == null || next > soon) await this.state.storage.setAlarm(soon);
  }

  /**
   * Tell every admin something about this fleet's standing, by push, and
   * write it into the fleet's events, which is how the app shows it too.
   *
   * @param {string} event @param {string} title @param {string} body @param {string|null} [actor]
   */
  async #tellStanding(event, title, body, actor = null) {
    this.core.record({ event, actor, text: body });
    try {
      return await this.core.tellAdmins({ title, body, event });
    } catch (e) {
      console.warn(`fleet: could not tell the admins (${event}): ${/** @type {any} */ (e)?.message || e}`);
      return 0;
    }
  }

  /**
   * What the alarm owes a fleet whose deletion is scheduled: every admin told
   * once a day, and, when the date comes with nobody having cancelled, the
   * fleet deleted (#purge). Run after the next alarm is armed.
   */
  async #deletionDue() {
    if (this.tenant?.status === 'deleted') return;
    const now = Date.now();
    const due = this.lifecycle.due(now);
    if (due === 'purge') {
      await this.#purge();
      return;
    }
    if (due === 'tell') {
      this.lifecycle.told(now);
      await this.#saveLifecycle();
      const purgeAt = /** @type {NonNullable<typeof this.lifecycle.row.deleting>} */ (this.lifecycle.row.deleting).purgeAt;
      await this.#tellStanding('fleet.deleting', 'This fleet will be deleted', deletionNotice(purgeAt));
    }
  }

  /**
   * THE FLEET DELETED (CONTRACT-T §6, decision 3), seven days after the
   * operator scheduled it with no admin having cancelled. In this order:
   *
   *   0. the purge is written down as begun, so a cancel from here on is
   *      refused in words (lifecycle.js PURGING_TEXT) rather than answered
   *      "will not be deleted" over a fleet that is then deleted anyway;
   *   1. the minter forgets this fleet's organizations, its list and its
   *      agents' vaults, and signs its word that it was asked to forget the
   *      fleet (worker/src/minter.js `/fleet/forget`, forget-fleet.js);
   *   2. every machine still connected that speaks 29 is told `forgetfleet`
   *      with that word, so it stops dialling an address that no longer
   *      answers it; an older one finds that out by itself;
   *   3. the tombstone is written FIRST, `tenant:self` with status
   *      `deleted`, then every other row goes, so no moment leaves an empty
   *      object a request could make this fleet again; every socket closes,
   *      and nothing that happens to this object after writes again;
   *   4. the directory marks the row deleted. The tombstone says which of
   *      the emptying, the minter and the directory are still owed, and the
   *      alarm finishes them until each is done (#finishPurge).
   *
   * A person's own vault is not this fleet's and is not touched.
   */
  async #purge() {
    const tenant = this.tenant;
    if (!tenant || tenant.status === 'deleted' || !this.lifecycle.row.deleting) return;
    this.lifecycle.beginPurge(Date.now());
    await this.#saveLifecycle();
    const forgot = await this.#tellMinterForgotten();
    const farewell = forgot.farewell;
    const told = [];
    for (const host of this.core.registry.hosts.values()) {
      const speaks = Number(/** @type {any} */ (host)?.health?.protocol);
      if (!/** @type {any} */ (host)?.connected || !(speaks >= FORGET_FLEET_PROTOCOL)) continue;
      const params = { fleet: tenant.id, ...(farewell ? { farewell } : {}) };
      told.push(this.core.send(host, { verb: 'forgetfleet', params }, 10_000).catch(() => null));
    }
    await Promise.allSettled(told);
    // NOTHING WRITES AGAIN: a socket closed below is reported closed after
    // this returns, and its event or state change must not put a row back.
    this.core.onStateChanged = () => {};
    this.core.onEvents = () => {};
    // THE TOMBSTONE SAYS WHAT IS STILL OWED: the rows beside it emptied, the
    // minter told, the directory told. The alarm finishes each from it, so
    // an object that dies between any two steps finishes them when it wakes.
    const at = Date.now();
    const tomb = {
      id: tenant.id, slug: tenant.slug, origin: tenant.origin, since: tenant.since, status: 'deleted', deletedAt: at, emptied: false, minterTold: forgot.told, directoryTold: false,
      // HOW OFTEN THE MINTER REFUSED, and when it is asked again (minterRetryIn).
      minterTries: forgot.told ? 0 : 1, minterNextAt: forgot.told ? null : at + minterRetryIn(1),
    };
    await this.state.storage.put(TENANT_SELF, tomb);
    this.tenant = /** @type {any} */ (tomb);
    // AND THE ALARM ARMED NOW, before anything that can fail, so a step cut
    // short is taken up again even if nothing asks this object anything.
    await this.state.storage.setAlarm(Date.now() + DIRECTORY_RETRY_MS);
    this.#closeAllHosts(1000, 'this fleet was deleted');
    await this.#finishPurge();
  }

  /**
   * Ask the minter to forget this fleet (worker/src/minter.js
   * `/fleet/forget`), and whether it confirmed, with its farewell when it did.
   *
   * @returns {Promise<{ told: boolean, farewell: string|null }>}
   */
  async #tellMinterForgotten() {
    if (!this.env.MINTER) return { told: true, farewell: null };
    try {
      const r = /** @type {any} */ (await minterCall(/** @type {any} */ (this.env.MINTER), '/fleet/forget', {}, this.#minterFleet()));
      if (r?.ok === true) return { told: true, farewell: r.farewell ? JSON.stringify(r.farewell) : null };
      console.warn(`fleet: the minter did not forget this fleet: ${r?.text || r?.error?.code || 'no answer'}`);
    } catch (e) {
      console.warn(`fleet: the minter did not forget this fleet: ${/** @type {any} */ (e)?.message || e}`);
    }
    return { told: false, farewell: null };
  }

  /**
   * WHAT A PURGE STILL OWES, from its tombstone, in order: the rows beside
   * it, then the minter, then the directory; each written down as done when
   * it is. Whatever is left keeps the alarm armed: every DIRECTORY_RETRY_MS
   * while the rows or the directory are owed, and for the minter alone, at
   * the time its refusals so far have earned (minterRetryIn). The directory
   * is told how often the minter refused, so the operator's list shows a
   * deleted fleet whose GitHub access is not yet gone (#reportOwed).
   *
   * A FAREWELL THAT ARRIVES LATE is not carried to any box: every socket was
   * closed at the purge, and a deleted fleet answers no box's dial. A box
   * that guards itself and was not told at the purge keeps its pin and
   * dials as before until an admin enrols it elsewhere (docs/tenancy.md).
   */
  async #finishPurge() {
    const tomb = /** @type {any} */ (this.tenant);
    if (!tomb || tomb.status !== 'deleted') return;
    if (tomb.emptied === false && (await this.#emptyBesideTomb())) {
      tomb.emptied = true;
      await this.state.storage.put(TENANT_SELF, tomb);
    }
    if (tomb.minterTold === false && Date.now() >= (Number(tomb.minterNextAt) || 0)) {
      if ((await this.#tellMinterForgotten()).told) {
        tomb.minterTold = true;
        tomb.minterNextAt = null;
      } else {
        tomb.minterTries = (Number(tomb.minterTries) || 0) + 1;
        tomb.minterNextAt = Date.now() + minterRetryIn(tomb.minterTries);
      }
      await this.state.storage.put(TENANT_SELF, tomb);
    }
    await this.#tellDirectoryDeleted();
    await this.#reportOwed();
    const soon = Date.now() + DIRECTORY_RETRY_MS;
    if (tomb.emptied === false || !tomb.directoryTold) await this.state.storage.setAlarm(soon);
    else if (tomb.minterTold === false) await this.state.storage.setAlarm(Number(tomb.minterNextAt) || soon);
    // AND UNTIL THE DIRECTORY HAS HEARD WHAT THE TOMBSTONE KNOWS: a report
    // that failed once is sent again, rather than leaving the operator's
    // list at "not confirmed yet" for good.
    else if (this.#owedUnsaid()) await this.state.storage.setAlarm(soon);
    else await this.state.storage.deleteAlarm?.();
  }

  /** What the tombstone knows the minter owes: its refusals, or false once it confirmed. */
  #owedNow() {
    const tomb = /** @type {any} */ (this.tenant);
    return tomb.minterTold === false ? { tries: Number(tomb.minterTries) || 0, since: tomb.deletedAt, next: tomb.minterNextAt ?? null } : false;
  }

  /** Whether the directory has not yet been told what the tombstone knows (#reportOwed). */
  #owedUnsaid() {
    const tomb = /** @type {any} */ (this.tenant);
    if (!tomb || tomb.status !== 'deleted' || !tenantMode(this.env) || !this.env.TENANTS) return false;
    return tomb.owedSaid === undefined || JSON.stringify(this.#owedNow()) !== JSON.stringify(tomb.owedSaid);
  }

  /**
   * A deleted fleet's answer, after finishing what its tombstone still owes
   * the directory. A tombstone whose purge ended before it reported, or
   * before this was written, says it on the first request that reaches it
   * (ops.js asks the ones the operator's list has heard nothing from).
   */
  async #tombAnswer() {
    if (this.#owedUnsaid()) {
      try {
        await this.#finishPurge();
      } catch (e) {
        console.warn(`fleet: a deleted fleet could not finish its report: ${/** @type {any} */ (e)?.message || e}`);
      }
    }
    return this.#deletedAnswer();
  }

  /**
   * What the operator's list shows of a deleted fleet still owed by the
   * minter: how many times it refused, since when and when it is asked
   * again; `false` once it confirmed, said as plainly, so the list can tell
   * "the minter forgot it" from "nothing said yet" (null). Said to the
   * directory each time it changes, best effort: the alarm says it again on
   * the next try.
   */
  async #reportOwed() {
    const tomb = /** @type {any} */ (this.tenant);
    if (!tomb || tomb.status !== 'deleted' || !tenantMode(this.env) || !this.env.TENANTS) return;
    if (!this.#owedUnsaid()) return;
    const owed = this.#owedNow();
    try {
      const r = /** @type {any} */ (await askDirectory(this.env, 'seen', { slug: tomb.slug, tomb: true, hosts: 0, devices: 0, minterOwed: owed }));
      if (r?.ok !== true) return;
      tomb.owedSaid = owed;
      await this.state.storage.put(TENANT_SELF, tomb);
    } catch (e) {
      console.warn(`fleet: could not tell the directory what the minter still owes: ${/** @type {any} */ (e)?.message || e}`);
    }
  }

  /**
   * Every row but the tombstone, in pages, so the tombstone is never gone.
   * True only when nothing but the tombstone is left: a page that did not
   * go leaves the emptying owed, and the alarm tries it again.
   *
   * @returns {Promise<boolean>}
   */
  async #emptyBesideTomb() {
    const storage = /** @type {any} */ (this.state.storage);
    if (!storage.list || !storage.delete) {
      await storage.deleteAll?.();
      await storage.put(TENANT_SELF, this.tenant);
      return true;
    }
    /** @type {string|null} */
    let last = null;
    for (;;) {
      const keys = [...(await storage.list({ limit: 512 })).keys()].filter((k) => k !== TENANT_SELF);
      if (!keys.length) return true;
      // A page that did not go is not asked for again for ever, and is not
      // called emptied either.
      if (keys[0] === last) return false;
      last = keys[0];
      for (let i = 0; i < keys.length; i += 128) await storage.delete(keys.slice(i, i + 128));
    }
  }

  /**
   * The directory told this fleet is deleted, until it says so: the Worker
   * routes by the directory's row, and a row still active routes a request
   * here. Asked again by the alarm, from the tombstone, until it takes.
   */
  async #tellDirectoryDeleted() {
    const tomb = /** @type {any} */ (this.tenant);
    if (!tomb || tomb.status !== 'deleted' || tomb.directoryTold) return;
    let told = !this.env.TENANTS;
    if (!told) {
      try {
        const r = /** @type {any} */ (await askDirectory(this.env, 'status', { slug: tomb.slug, status: 'deleted' }));
        told = r?.ok === true || r?.code === 'deleted';
      } catch (e) {
        console.warn(`fleet: could not tell the directory this fleet was deleted: ${/** @type {any} */ (e)?.message || e}`);
      }
    }
    if (told) {
      tomb.directoryTold = true;
      await this.state.storage.put(TENANT_SELF, tomb);
    }
  }

  /** @param {unknown} kept */
  #restoreGrant(kept) {
    const k = /** @type {any} */ (kept);
    this.operatorGrant = k && (k.level === 'look' || k.level === 'fix') && Number.isSafeInteger(k.from) && Number.isSafeInteger(k.until) && typeof k.grantedBy === 'string'
      ? { grant: k.grant, sig: String(k.sig), kid: String(k.kid), key: k.key, level: k.level, from: k.from, until: k.until, grantedBy: k.grantedBy, usedAt: Number.isSafeInteger(k.usedAt) ? k.usedAt : null }
      : null;
  }

  /**
   * The grant, while it runs: from its `from` to its `until`, compared with
   * the clock every time, never cached. A grant whose `from` is still ahead,
   * which the skew a phone's clock is allowed can make, is not yet one.
   *
   * @param {number} now
   */
  #liveGrant(now) {
    const g = this.operatorGrant;
    return g && g.from <= now && g.until > now ? g : null;
  }

  /** @param {number} ms */
  #when(ms) {
    return new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  }

  /**
   * THE OPERATOR, INSIDE THE FLEET, while an admin has let them in (CONTRACT-T
   * §4.2): every request checked here, against the stored grant, on every
   * call. Off, a route outside OPERATOR_ROUTES, or a fix at Look are refused
   * with a sentence each, and every request, refused or answered, is a row
   * in this fleet's record with the grant's level. What answers is a handler
   * of its own per route, made as the operator (operatorRequester), never as
   * nobody.
   *
   * @param {Request} request @param {URL} url @param {string} email
   */
  async #operatorApi(request, url, email) {
    const now = Date.now();
    const grant = this.#liveGrant(now);
    const routed = operatorRoute(request.method, url.pathname);
    // A PATH NO ROUTE NAMES is written as one name, so three hundred made-up
    // paths are one row, counted, not three hundred.
    const name = routed?.route ?? UNROUTED;
    /** @param {number} status @param {string} code @param {string} text */
    const refuse = async (status, code, text) => {
      await this.#audit({ operator: email, route: name, target: null, result: code, level: grant?.level ?? null });
      return json({ ok: false, error: { code }, text }, status);
    };
    if (this.#operatorOver(now)) return refuse(429, 'too_many', OPERATOR_TEXT.tooMany);
    if (!grant) return refuse(403, 'operator_access_off', OPERATOR_TEXT.off);
    if (!routed) return refuse(403, 'not_for_operator', OPERATOR_TEXT.never);
    if (routed.level === 'fix' && grant.level !== 'fix') return refuse(403, 'operator_access_level', OPERATOR_TEXT.level);
    // A CHANGE NEEDS ROOM IN THE RECORD, never made by pushing out an earlier
    // one (#keptRecordFull).
    const changing = routed.level === 'fix' && request.method !== 'GET';
    if (changing && (await this.#keptRecordFull(now))) return refuse(429, 'record_full', OPERATOR_TEXT.recordFull);
    // THE FIRST REQUEST IN A GRANT is told to the admins, as the grant was.
    if (grant.usedAt === null) {
      grant.usedAt = now;
      await this.state.storage.put('operatorGrant', grant);
      await this.#tellStanding('operator.used', 'The operator is looking', `The operator (${email}) used operator access for the first time since it was turned on.`, email);
    }
    const as = operatorRequester(email);
    // The place a change holds lasts until its row is written.
    const answer = async () => {
      const res = await this.#operatorAnswer(request, url, routed, as, email);
      /** @type {any} */
      const said = await res.clone().json().catch(() => null);
      const target = routed.params.hostId ?? routed.params.id ?? (typeof said?.target === 'string' ? said.target : null);
      await this.#audit({ operator: email, route: routed.route, target, result: auditResult(res.status, said), level: grant.level, verb: typeof said?.verb === 'string' ? said.verb : null });
      return res;
    };
    return changing ? this.#inKeptSlot(answer) : answer();
  }

  /**
   * AT MOST OPERATOR_PER_MINUTE OPERATOR REQUESTS A MINUTE, for this fleet,
   * into the fleet and on it (`/ops/*`) together, refusals included:
   * whatever the operator asks, on or off, the fleet's own people are
   * answered first, and no loop of suspends and lifts writes faster than
   * this. True when this one is over.
   *
   * @param {number} now
   */
  #operatorOver(now) {
    const minute = Math.floor(now / 60_000);
    if (this.operatorRate.minute !== minute) this.operatorRate = { minute, n: 0 };
    this.operatorRate.n += 1;
    return this.operatorRate.n > OPERATOR_PER_MINUTE;
  }

  /**
   * One operator request, by the handler its table entry names.
   *
   * @param {Request} request @param {URL} url
   * @param {{ route: string, params: Record<string, string> }} routed
   * @param {{ email: string, admin: boolean }} as @param {string} email
   */
  async #operatorAnswer(request, url, routed, as, email) {
    /** @param {{ status: number, body: any }|null} a */
    const from = (a) => (a ? json(a.body, a.status) : json({ ok: false, error: { code: 'not_found' } }, 404));
    switch (routed.route) {
      case 'GET /api/hosts':
        return json({ ok: true, ...operatorView(this.core.snapshot(as)) });
      case 'GET /api/hosts/enrolled':
        return json({ ok: true, hosts: this.core.enrolledHostsFor(as) });
      case 'GET /api/events':
        return json({ ok: true, events: operatorEvents(this.core.recentEvents(as)) });
      // EVERY ANSWER BY ITS OWN LIST of what Look shows (operator.js): no
      // task's brief, title, summary or notes, no agent's instructions, no
      // start's prompt, no admin's note to an invitee.
      case 'GET /api/members':
        return json({ ok: true, members: operatorMembers(this.core.membersFor(as).members) });
      case 'GET /api/budgets':
        return from(await budgetsRoute(this.core, 'GET', url.pathname, as, async () => null));
      case 'GET /api/approvals':
        return json({ ok: true, approvals: operatorApprovals([...this.core.budgets.all()].reverse()) });
      case 'GET /api/tasks': {
        const got = this.core.tasksFor(as, { state: url.searchParams.get('state') });
        return got.ok ? json({ ok: true, tasks: operatorTasks(got.tasks) }) : json(got, 400);
      }
      case 'GET /api/operator/audit':
        return json(await this.#auditRows(url));
      case 'POST /api/intent': {
        const body = await readJson(request);
        const verb = String(body?.verb ?? '');
        if (!OPERATOR_VERBS.includes(verb)) return json({ ok: false, error: { code: 'not_for_operator' }, text: OPERATOR_TEXT.verb, target: verb || null }, 403);
        if (body?.params !== undefined && body.params !== null && (typeof body.params !== 'object' || Array.isArray(body.params))) {
          return json({ ok: false, error: { code: 'bad_params' }, text: 'params must be a JSON object' }, 400);
        }
        const reply = await this.core.dispatch({
          verb,
          params: body?.params ?? {},
          // `operator:<address>`, which no person is: a box that pins its
          // admins, or takes only what is signed, takes nothing from it.
          actor: operatorActor(email),
          requester: as,
          preferHost: typeof body?.host === 'string' ? body.host : undefined,
          reportHost: true,
        });
        // THE HOST THAT ACTED, from the reply, never the one asked for: a
        // session's verbs go to wherever it runs whatever host was named
        // (scheduler.js, PINNED), and a row naming a host nothing touched is
        // a record of something that did not happen. With the verb, so a
        // reboot and an update are two rows, never one counted twice.
        const acted = typeof reply?.hostId === 'string' ? reply.hostId
          : Array.isArray(reply?.hosts) ? reply.hosts.map((/** @type {any} */ h) => String(h?.hostId ?? '')).filter(Boolean).join(', ').slice(0, 200) || null
            : null;
        return json({ ...reply, verb, target: acted });
      }
      case 'DELETE /api/hosts/{hostId}': {
        const hostId = routed.params.hostId;
        const gone = await this.#revokeHost(hostId);
        return json({ ok: gone, text: gone ? `${hostId} is out of the fleet.` : 'No such host, or already revoked.' }, gone ? 200 : 404);
      }
      case 'GET /api/enroll':
        return json({ ok: true, codes: this.core.pinsFor(as) });
      case 'DELETE /api/enroll/{id}': {
        const gone = this.core.cancelPin(routed.params.id, as);
        if (gone) await this.#saveEnrollment();
        return json({ ok: gone, text: gone ? 'Cancelled. That pin no longer works.' : 'No such pin waiting.' }, gone ? 200 : 404);
      }
      case 'GET /api/invites':
        return json({ ok: true, invites: operatorInvites(this.core.invites.list()) });
      case 'POST /api/invites': {
        // AGAIN, NEVER NEW: the operator sends an invitation that is already
        // waiting a second time, for somebody who lost the first. Who is
        // invited is the fleet's admins' to say.
        const body = await readJson(request);
        const address = String(body?.email ?? '').trim().toLowerCase();
        const waiting = this.core.invites.list().find((/** @type {any} */ i) => i.email === address);
        if (!waiting) return json({ ok: false, error: { code: 'not_for_operator' }, text: 'The operator may send an invitation again, and never a new one.', target: address || null }, 403);
        const posted = await sendInvite(this.#mailer(), {
          email: waiting.email,
          fleet: this.core.settings.name(),
          invitedBy: waiting.invitedBy,
          note: waiting.note ?? null,
          apps: { ios: this.env.FLEETWRIGHT_APP_IOS || null, android: this.env.FLEETWRIGHT_APP_ANDROID || null },
          origin: this.tenant?.origin || this.env.FLEETWRIGHT_PUBLIC_ORIGIN || null,
        });
        return json({ ok: posted.sent, target: waiting.email, ...(posted.sent ? {} : { error: { code: 'not_sent' } }), text: posted.sent ? `The invitation to ${waiting.email} was sent again.` : `No email was sent: ${posted.why}.` }, posted.sent ? 200 : 502);
      }
      default:
        return json({ ok: false, error: { code: 'not_for_operator' }, text: OPERATOR_TEXT.never }, 403);
    }
  }

  /**
   * This fleet's record of what the operator did to it, newest first
   * (CONTRACT-T §4.4): `before` a row's number, at most `limit` (100) rows.
   *
   * @param {URL} url
   */
  async #auditRows(url) {
    const limit = Math.min(Math.max(Number.parseInt(url.searchParams.get('limit') ?? '50', 10) || 50, 1), 100);
    const before = Number.parseInt(url.searchParams.get('before') ?? '', 10);
    const below = Number.isSafeInteger(before) && before > 0 ? before : null;
    // A PAGE, NOT THE RECORD: newest first under each prefix, from `before`
    // down, one more than asked for to say whether there is more. Never
    // every row, which is thousands.
    /** @param {string} prefix */
    const page = async (prefix) => (this.state.storage.list
      ? [...(await this.state.storage.list({ prefix, reverse: true, limit: limit + 1, ...(below === null ? {} : { end: `${prefix}${String(below).padStart(10, '0')}` }) }))]
      : []);
    const rows = [...(await page(OPAUDIT_PREFIX)), ...(await page(OPAUDIT_KEPT_PREFIX)), ...(await page(OPAUDIT_ADMIN_PREFIX))]
      .map(([, v]) => /** @type {any} */ (v))
      .filter((v) => v && Number.isSafeInteger(v.seq) && (below === null || v.seq < below))
      .sort((a, b) => b.seq - a.seq);
    return {
      ok: true,
      rows: rows.slice(0, limit).map((r) => ({
        seq: r.seq, at: r.at, operator: r.operator ?? null, level: r.level ?? null, route: r.route, ...(r.verb ? { verb: r.verb } : {}), target: r.target ?? null, result: r.result,
        ...(Number(r.count) > 1 ? { count: Number(r.count), lastAt: r.lastAt ?? null } : {}),
      })),
      more: rows.length > limit,
    };
  }

  /**
   * A machine out of the fleet, and its socket closed: the same for an admin
   * and for the operator at Look and fix. True when it was enrolled and is
   * now revoked.
   *
   * @param {string} hostId
   */
  async #revokeHost(hostId) {
    const gone = this.core.revokeHost(hostId);
    if (!gone) return false;
    await this.#saveHosts();
    for (const socket of this.state.getWebSockets()) {
      if (this.#hostIdOf(socket) === hostId) {
        try {
          socket.close(1008, 'revoked');
        } catch { /* already gone */ }
      }
    }
    return true;
  }

  /**
   * OPERATOR ACCESS, as a fleet's people see it and its admins turn it on and
   * off (CONTRACT-T §4.3, §4.5): GET for any member, POST a signed grant and
   * DELETE for its admins, and the record for its admins. In single mode
   * there is no operator, and the answer says so rather than "off" (C-5).
   *
   * @param {Request} request @param {URL} url @param {{ email?: string|null, admin?: boolean }|null} client @param {boolean} isAdmin
   * @returns {Promise<Response|null>}
   */
  async #operatorRoute(request, url, client, isAdmin) {
    if (url.pathname === '/api/operator/audit' && request.method === 'GET') {
      if (!client?.admin) return json({ ok: false, error: { code: 'not_admin' }, text: 'What the operator did is for this fleet’s admins to read.' }, 403);
      return json(await this.#auditRows(url));
    }
    if (url.pathname !== '/api/operator') return null;
    const now = Date.now();
    if (request.method === 'GET') {
      if (!tenantMode(this.env) || !this.tenant) return json({ ok: true, applies: false });
      const g = this.#liveGrant(now);
      return json(g
        ? { ok: true, applies: true, on: true, level: g.level, from: g.from, until: g.until, grantedBy: g.grantedBy, admin: isAdmin }
        : { ok: true, applies: true, on: false, admin: isAdmin });
    }
    if (request.method !== 'POST' && request.method !== 'DELETE') return null;
    if (!client?.admin) return json({ ok: false, error: { code: 'not_admin' }, text: OPERATOR_TEXT.notAdmin }, 403);
    if (!tenantMode(this.env) || !this.tenant) return json({ ok: false, error: { code: 'no_operator' }, text: OPERATOR_TEXT.noOperator }, 409);
    const who = String(client.email || '').toLowerCase();
    if (request.method === 'POST') {
      const body = await readJson(request);
      const checked = await checkGrant({ grant: body?.grant, sig: body?.sig, kid: body?.kid, key: body?.key, fleetId: this.tenant.id, by: who, now });
      if (checked.ok === false) {
        await this.#audit({ operator: null, route: 'grant', target: who, result: `bad_grant:${checked.why}` });
        return json({ ok: false, error: { code: checked.code }, text: checked.text }, 400);
      }
      const g = checked.grant;
      /** @param {number} status @param {string} code @param {string} why @param {string} text */
      const no = async (status, code, why, text) => {
        await this.#audit({ operator: null, route: 'grant', target: who, result: `bad_grant:${why}` });
        return json({ ok: false, error: { code }, text }, status);
      };
      // SIGNED WITH A KEY THIS ADMIN LISTED, as the minter keeps them (vault.js
      // answerKeyHeld). A grant carries its key, and a key made on the spot
      // signs as well as any: without this, anybody holding an admin's
      // session, and no phone of theirs, could let the operator in.
      if (!this.env.MINTER) return no(503, 'no_minter', 'no_minter', OPERATOR_TEXT.noMinter);
      /** @type {any} */
      const held = await minterCall(/** @type {any} */ (this.env.MINTER), '/vault/key-held', { email: who, kid: String(body.kid) }, this.#minterFleet()).catch(() => null);
      // A MINTER FROM BEFORE THE ROUTE answers it not_found: no retry helps,
      // and saying "try again" would send the admin round in a circle.
      if (held?.error?.code === 'not_found') return no(503, 'minter_old', 'minter_old', OPERATOR_TEXT.minterOld);
      if (!held?.ok) return no(502, 'minter_unreachable', 'minter', OPERATOR_TEXT.minterUnreachable);
      // ITS OWN CODE, so a phone can tell this from a grant it made wrong:
      // its record of having listed the key is stale, and it lists again.
      if (held.held !== true) return no(400, 'not_listed', 'not_listed', OPERATOR_TEXT.notListed);
      // ONCE: a grant's nonce is remembered until the grant would have ended,
      // so one revoked is not turned on again by sending it a second time.
      const used = /** @type {Record<string, number>} */ ((await this.state.storage.get('grantNonces')) ?? {});
      for (const [n, until] of Object.entries(used)) if (!(until > now)) delete used[n];
      if (Object.hasOwn(used, g.nonce)) return no(400, 'bad_grant', 'replayed', OPERATOR_TEXT.replayed);
      used[g.nonce] = g.until;
      const kept = Object.entries(used).sort(([, a], [, b]) => b - a).slice(0, MAX_GRANT_NONCES);
      await this.state.storage.put('grantNonces', Object.fromEntries(kept));
      // A NEW GRANT REPLACES THE OLD ONE, and says so: extending is a new
      // grant, never a quiet one (§4.3).
      this.operatorGrant = { grant: g, sig: String(body.sig), kid: String(body.kid), key: { kty: 'EC', crv: 'P-256', x: body.key.x, y: body.key.y }, level: g.level, from: g.from, until: g.until, grantedBy: who, usedAt: null };
      await this.state.storage.put('operatorGrant', this.operatorGrant);
      await this.#audit({ operator: null, route: 'grant', target: who, result: `${g.level} until ${new Date(g.until).toISOString()}`, level: g.level });
      // A `from` STILL AHEAD (a phone's clock a few minutes fast) is a grant
      // kept and not yet on: the answer and the push say so, as GET does,
      // rather than "on" while every operator request is still refused.
      const started = g.from <= now;
      await this.#tellStanding('operator.granted', started ? 'Operator access is on' : `Operator access from ${this.#when(g.from)}`, `${who} turned operator access on${started ? '' : ` from ${this.#when(g.from)}`}: ${g.level === 'fix' ? 'Look and fix' : 'Look'}, until ${this.#when(g.until)}.`, who);
      await this.#armSoon();
      this.#reportSeen(true);
      return json({ ok: true, applies: true, on: started, level: g.level, from: g.from, until: g.until, grantedBy: who, admin: true });
    }
    const was = this.#liveGrant(now);
    this.operatorGrant = null;
    await this.state.storage.delete?.('operatorGrant');
    if (was) {
      await this.#audit({ operator: null, route: 'revoke', target: who, result: 'off', level: was.level });
      await this.#tellStanding('operator.revoked', 'Operator access is off', `${who} turned operator access off.`, who);
    }
    this.#reportSeen(true);
    return json({ ok: true, applies: true, on: false, admin: true });
  }

  /**
   * A grant that ran out, found by the alarm: written to the record and told
   * to the admins. Nothing else needs it: every operator request already
   * compares `until` with the clock.
   */
  async #operatorExpiry() {
    const g = this.operatorGrant;
    if (!g || g.until > Date.now()) return;
    this.operatorGrant = null;
    await this.state.storage.delete?.('operatorGrant');
    await this.#audit({ operator: null, route: 'expired', target: g.grantedBy, result: 'off', level: g.level });
    await this.#tellStanding('operator.expired', 'Operator access ended', `Operator access ended: the ${g.level === 'fix' ? 'Look and fix' : 'Look'} access ${g.grantedBy} turned on ran out.`);
    this.#reportSeen(true);
  }

  /**
   * WHO THE WORKER SAYS THIS IS, checked against who this object already is.
   *
   * The first request that names a fleet makes this object that fleet, for
   * good (TENANT_SELF). A later one naming a different fleet is refused with a
   * 500 and reported: the Worker reached the wrong object, and answering it
   * would serve one fleet's request from another's data. A routing bug becomes
   * a loud refusal rather than a read.
   *
   * A request with no header is served. That is single mode, the object's own
   * calls to itself (#mcpDeps localFetch), and tenant mode switched off again,
   * which is how switching it off is a rollback.
   *
   * @param {Request} request
   * @returns {Promise<Response|null>} the refusal, or null to carry on
   */
  async #knowTenant(request) {
    const raw = request.headers.get(FLEET_HEADER);
    if (raw === null) return null;
    const told = readFleetHeader(raw);
    if (this.tenant === undefined) this.#adopt((await this.state.storage.get(TENANT_SELF)) ?? null);
    // A TOMBSTONE IS NEVER ADOPTED AGAIN, whatever the header says: the
    // directory's row may still be in an isolate's minute-old copy, and a
    // fresh object here would otherwise become this fleet with none of it.
    if (/** @type {any} */ (this.tenant)?.status === 'deleted') return this.#tombAnswer();
    if (!told || (this.tenant && this.tenant.id !== told.id)) {
      const why = !told ? 'a fleet header the Worker could not have written' : `a request for fleet ${told.slug} (${told.id}) reached the object of fleet ${this.tenant?.slug} (${this.tenant?.id})`;
      console.error(`fleet: refused ${why}`);
      try {
        Sentry.captureException(new Error(`fleet: refused ${why}`));
      } catch {
        // Reporting must never be the thing that fails the request.
      }
      return json(
        {
          ok: false,
          error: { code: 'wrong_fleet' },
          text: 'This request reached the wrong fleet, so it was refused rather than answered. That is a fault in the coordinator, and it has been reported.',
        },
        500,
      );
    }
    if (!this.tenant) {
      const self = { id: told.id, slug: told.slug, origin: told.origin, ...(told.firstAdmin ? { firstAdmin: told.firstAdmin } : {}), since: Date.now() };
      await this.state.storage.put(TENANT_SELF, self);
      this.#adopt(self);
      // Its own allowlist and name, made now if this is the first time.
      await this.#saveSettings();
    } else if (this.tenant.slug !== told.slug || this.tenant.origin !== told.origin) {
      // The directory's row is the authority on a fleet's name and address
      // (a fleet moves to its own address when the legacy one retires); the
      // id is what this object is, and that matched above.
      const moved = { ...this.tenant, slug: told.slug, origin: told.origin };
      await this.state.storage.put(TENANT_SELF, moved);
      this.#adopt(moved);
    }
    tagFleet(Sentry.setTag, this.tenant?.slug);
    return null;
  }

  /**
   * WHAT THE OPERATOR MAY DO TO THIS FLEET, which is one thing: name a
   * recovery admin, on the fleet's own request (CONTRACT-T §3.9, §4.1). It is
   * written into this fleet's record of operator actions and told to its
   * admins' phones, and it grants the operator nothing: the person named is
   * made admin only by signing in through a real issuer, once, as the first
   * admin named at deploy is (core.js issueClient). Anything else the
   * operator asks is not found, and recorded too.
   *
   * @param {Request} request @param {URL} url
   */
  async #operator(request, url) {
    const operator = readOperatorHeader(request.headers.get(OPERATOR_HEADER));
    if (!operator || !this.tenant) return json({ ok: false, error: { code: 'not_found' } }, 404);
    const route = `${request.method} ${url.pathname}`;
    // THE FLEET ITSELF, while an admin has let the operator in (§4.2).
    if (url.pathname.startsWith('/api/')) return this.#operatorApi(request, url, operator.email);
    if (this.#operatorOver(Date.now())) {
      await this.#audit({ operator: operator.email, route: OPS_ACTIONS[route] ?? UNROUTED, target: null, result: 'too_many' });
      return json({ ok: false, error: { code: 'too_many' }, text: OPERATOR_TEXT.tooMany }, 429);
    }
    // UNDOING IS NEVER REFUSED FOR A FULL RECORD: lifting a suspension and
    // cancelling a deletion only follow a change that was checked, so they
    // take the record over its cap by one at most, and refusing them could
    // leave a fleet suspended for a month.
    const undoing = route === 'DELETE /ops/delete'
      || (route === 'POST /ops/status' && /** @type {any} */ (await readJson(request.clone()))?.status === 'active');
    if (!OPS_ACTIONS[route] || undoing) return this.#opsAction(request, route, operator.email);
    if (await this.#keptRecordFull(Date.now())) {
      await this.#audit({ operator: operator.email, route: OPS_ACTIONS[route], target: null, result: 'record_full' });
      return json({ ok: false, error: { code: 'record_full' }, text: OPERATOR_TEXT.recordFull }, 429);
    }
    return this.#inKeptSlot(() => this.#opsAction(request, route, operator.email));
  }

  /**
   * A CHANGE HOLDS ITS PLACE IN THE RECORD while it runs. Two changes
   * awaiting their answers together each passed the count at one below
   * the cap; counted as reserved from the check to the row, the second is
   * refused instead (#keptRecordFull).
   *
   * @template T @param {() => Promise<T>} fn @returns {Promise<T>}
   */
  async #inKeptSlot(fn) {
    this.keptReserved += 1;
    try {
      return await fn();
    } finally {
      this.keptReserved -= 1;
    }
  }

  /**
   * One of the operator's actions on this fleet, once it may be taken.
   *
   * @param {Request} request @param {string} route @param {string} by  the operator's address
   */
  async #opsAction(request, route, by) {
    const operator = { email: by };
    if (route === 'POST /ops/init') return this.#opsInit(operator.email);
    if (route === 'POST /ops/status') return this.#opsStatus(operator.email, await readJson(request));
    if (route === 'POST /ops/delete') return this.#opsDelete(operator.email);
    if (route === 'DELETE /ops/delete') return this.#opsCancel(operator.email);
    if (route !== 'POST /ops/recovery-admin') {
      await this.#audit({ operator: operator.email, route: UNROUTED, target: null, result: 'not_found' });
      return json({ ok: false, error: { code: 'not_found' } }, 404);
    }
    const body = await readJson(request);
    const email = String(body?.email ?? '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      await this.#audit({ operator: operator.email, route: 'recovery-admin', target: null, result: 'bad_params' });
      return json({ ok: false, error: { code: 'bad_params' }, text: 'Name the recovery admin by the address they will sign in with.' }, 400);
    }
    // RECOVERY IS FOR A FLEET THAT LOST ITS ADMINS. One that has never had
    // one is still waiting for the founder it was made with, and a name
    // given now would have founded it instead, with nobody there to be told.
    if (!this.core.clients.everHadAdmin()) {
      await this.#audit({ operator: operator.email, route: 'recovery-admin', target: email, result: 'never_had_admin' });
      return json({
        ok: false,
        error: { code: 'never_had_admin' },
        text: 'This fleet has never had an admin: it is waiting for the first admin it was made with to sign in. A recovery admin is for a fleet that has lost its admins.',
      }, 409);
    }
    const already = this.core.clients.emailHasAdmin(email);
    if (!already) {
      this.recoveryAdmin = email;
      this.core.recoveryAdmin = email;
      await this.state.storage.put('recoveryAdmin', email);
    }
    await this.#audit({ operator: operator.email, route: 'recovery-admin', target: email, result: already ? 'already_admin' : 'named' });
    const text = already
      ? `The operator (${operator.email}) named ${email} as a recovery admin of this fleet; they are an admin already, so nothing changed.`
      : `The operator (${operator.email}) named ${email} as a recovery admin of this fleet. They become an admin the next time they sign in, and not before.`;
    this.core.record({ event: 'operator.recovery-admin', actor: operator.email, text });
    let told = 0;
    try {
      told = await this.core.tellAdmins({ title: 'The operator named a recovery admin', body: text, event: 'operator.recovery-admin' });
    } catch (e) {
      console.warn(`fleet: could not tell the admins about a recovery admin: ${/** @type {any} */ (e)?.message || e}`);
    }
    return json({ ok: true, named: email, alreadyAdmin: already, adminsTold: told, text });
  }

  /**
   * A FLEET JUST MADE BY THE OPERATOR (ops.js, POST /ops/tenants): the Worker's
   * header has already made this object that fleet (#knowTenant), with the
   * first admin it was made with. Once, and only once:
   *
   *   - the first admin is sent an invitation naming this fleet's own
   *     address, which is where they sign in, and where only they are made
   *     admin by being first (CONTRACT-T §6);
   *   - the minter is told this fleet exists, as an empty list of
   *     organizations, so its people are told when a Claude sign-in they keep
   *     ends (D1: the minter checks only fleets it keeps something of).
   *
   * @param {string} operator
   */
  async #opsInit(operator) {
    const tenant = /** @type {NonNullable<typeof this.tenant>} */ (this.tenant);
    if (!tenant.firstAdmin || this.#legacy() || !tenantMode(this.env)) {
      await this.#audit({ operator, route: 'init', target: null, result: 'not_made_here' });
      return json({ ok: false, error: { code: 'not_made_here' }, text: 'This fleet was not made by the operator, so there is nobody to invite.' }, 409);
    }
    // MADE ONCE, FINISHED AS OFTEN AS IT TAKES: a second init for a fleet
    // whose invitation did not go, or whose minter did not answer, does the
    // step that was left, and nothing that was done is done twice.
    const first = this.lifecycle.found(operator, Date.now());
    const made = /** @type {NonNullable<typeof this.lifecycle.row.made>} */ (this.lifecycle.row.made);
    if (!first && !this.lifecycle.unfinished) {
      await this.#audit({ operator, route: 'init', target: tenant.firstAdmin, result: 'already_made' });
      return json({ ok: true, invite: { sent: false, why: 'it was sent when the fleet was made' }, minter: null, finished: true });
    }
    /** @type {{ sent: boolean, why?: string }} */
    let invite = { sent: false, why: 'it was sent when the fleet was made' };
    if (!made.invited) {
      invite = await sendInvite(this.#mailer(), {
        email: tenant.firstAdmin,
        fleet: this.core.settings.name(),
        invitedBy: operator,
        note: 'You are this fleet’s first admin.',
        apps: { ios: this.env.FLEETWRIGHT_APP_IOS || null, android: this.env.FLEETWRIGHT_APP_ANDROID || null },
        // The directory's address for this fleet, never a request's Host.
        origin: tenant.origin,
      });
      made.invited = invite.sent === true;
    }
    /** @type {boolean|null} */
    let minter = null;
    if (this.env.MINTER && !made.minterKept) {
      try {
        const r = /** @type {any} */ (await minterCall(/** @type {any} */ (this.env.MINTER), '/owners/set', { owners: [] }, this.#minterFleet()));
        minter = r?.ok === true;
        if (!minter) console.warn(`fleet: the minter did not take this fleet: ${r?.error?.code || 'no answer'}`);
      } catch (e) {
        minter = false;
        console.warn(`fleet: could not tell the minter of this fleet: ${/** @type {any} */ (e)?.message || e}`);
      }
      made.minterKept = minter === true;
    } else if (!this.env.MINTER) {
      made.minterKept = true;
    }
    await this.#saveLifecycle();
    await this.#audit({ operator, route: 'init', target: tenant.firstAdmin, result: invite.sent ? 'invited' : 'not_invited' });
    if (!first) {
      this.#reportSeen(true);
      return json({ ok: true, invite: invite.sent ? { sent: true } : { sent: false, why: invite.why }, minter, finished: !this.lifecycle.unfinished });
    }
    this.core.record({ event: 'operator.created', actor: operator, text: `The operator (${operator}) made this fleet, with ${tenant.firstAdmin} as its first admin.` });
    this.#reportSeen(true);
    return json({ ok: true, invite: invite.sent ? { sent: true } : { sent: false, why: invite.why }, minter, finished: !this.lifecycle.unfinished });
  }

  /**
   * SUSPENDED, OR NOT, as the operator says (CONTRACT-T §6): from now every
   * request but the operator's is answered 503, every machine's socket is
   * closed and the next connect refused, and nothing kept here is touched.
   * The admins' phones are told either way.
   *
   * @param {string} operator @param {any} body
   */
  async #opsStatus(operator, body) {
    const status = body?.status;
    if (status !== 'active' && status !== 'suspended') {
      await this.#audit({ operator, route: 'status', target: null, result: 'bad_params' });
      return json({ ok: false, error: { code: 'bad_params' }, text: 'A fleet is active or suspended.' }, 400);
    }
    const reason = typeof body?.reason === 'string' ? body.reason : null;
    const changed = this.lifecycle.setStatus(status, reason, Date.now());
    if (changed) await this.#saveLifecycle();
    await this.#audit({ operator, route: status === 'suspended' ? 'suspend' : 'unsuspend', target: reason ? reason.slice(0, 200) : null, result: changed ? 'done' : 'already' });
    if (changed && status === 'suspended') this.#closeAllHosts(1013, 'this fleet is suspended');
    if (changed) {
      await this.#tellStanding(
        status === 'suspended' ? 'fleet.suspended' : 'fleet.unsuspended',
        status === 'suspended' ? 'This fleet is suspended' : 'This fleet is no longer suspended',
        status === 'suspended'
          ? `The operator (${operator}) suspended this fleet${reason ? `: ${reason.slice(0, 200)}` : ''}. Nothing in it is deleted.`
          : `The operator (${operator}) lifted this fleet's suspension.`,
        operator,
      );
    }
    return json({ ok: true, status: this.lifecycle.row.status, changed });
  }

  /**
   * A DELETION SCHEDULED BY THE OPERATOR (decision 3), with or without an
   * admin having asked: seven days from now, every admin told today and each
   * day after, and any admin may cancel it until then. The fleet works as
   * before meanwhile. Scheduled again, the date does not move.
   *
   * @param {string} operator
   */
  async #opsDelete(operator) {
    if (!this.#ownFleet()) {
      await this.#audit({ operator, route: 'delete', target: null, result: 'legacy_fleet' });
      return json({ ok: false, error: { code: 'legacy_fleet' }, text: 'This is the fleet the coordinator was made for, and it is not deleted from here.' }, 409);
    }
    const already = this.lifecycle.row.deleting !== null;
    const now = Date.now();
    const deleting = this.lifecycle.schedule(operator, now);
    if (!already) deleting.toldAt = now;
    await this.#saveLifecycle();
    await this.#audit({ operator, route: 'delete', target: new Date(deleting.purgeAt).toISOString(), result: already ? 'already' : 'scheduled' });
    if (!already) await this.#tellStanding('fleet.deleting', 'This fleet will be deleted', deletionNotice(deleting.purgeAt), operator);
    await this.#armSoon();
    this.#reportSeen(true);
    return json({ ok: true, purgeAt: deleting.purgeAt, text: deletionNotice(deleting.purgeAt) });
  }

  /** The operator cancelling a deletion it scheduled. @param {string} operator */
  async #opsCancel(operator) {
    if (this.lifecycle.purging) {
      await this.#audit({ operator, route: 'cancel-delete', target: null, result: 'purging' });
      return json({ ok: false, error: { code: 'purging' }, text: PURGING_TEXT }, 409);
    }
    const was = this.lifecycle.cancel();
    if (was) await this.#saveLifecycle();
    await this.#audit({ operator, route: 'cancel-delete', target: null, result: was ? 'cancelled' : 'none' });
    if (was) await this.#tellStanding('fleet.deletion-cancelled', 'This fleet will not be deleted', `The operator (${operator}) cancelled this fleet's deletion.`, operator);
    this.#reportSeen(true);
    return json({ ok: true, cancelled: was });
  }

  /**
   * THE ADMINS' SIDE OF A FLEET'S DELETION (decision 3). Any member reads
   * whether one is asked for or scheduled; an admin asks for one, confirms
   * one, which records consent and nothing else, or cancels one, at any
   * time. In single mode, and for the legacy fleet, none of it applies.
   *
   * @param {Request} request @param {URL} url @param {{ email?: string|null, admin?: boolean }|null} client
   * @returns {Promise<Response|null>}
   */
  async #deletionRoute(request, url, client) {
    const asking = url.pathname === '/api/tenant/delete-request';
    if (url.pathname !== '/api/tenant/deletion' && !asking) return null;
    if (!asking && request.method === 'GET') {
      if (!this.#ownFleet()) return json({ ok: true, applies: false });
      return json({ ok: true, applies: true, ...this.lifecycle.view() });
    }
    if (!['POST', 'DELETE'].includes(request.method)) return null;
    if (!client?.admin) return json({ ok: false, error: { code: 'not_admin' }, text: 'Deleting this fleet is for its admins to ask for, confirm or cancel.' }, 403);
    if (!tenantMode(this.env)) return json({ ok: false, error: { code: 'no_operator' }, text: 'This fleet runs on a coordinator of its own, so it has no operator.' }, 409);
    if (!this.#ownFleet()) return json({ ok: false, error: { code: 'legacy_fleet' }, text: 'This is the fleet the coordinator was made for, and it is not deleted from here.' }, 409);
    const who = String(client.email || '').toLowerCase();
    const now = Date.now();
    if (asking) {
      const ask = request.method === 'POST';
      this.lifecycle.request(ask ? who : null, now);
      await this.#saveLifecycle();
      this.core.record({ event: ask ? 'fleet.deletion-requested' : 'fleet.deletion-request-withdrawn', actor: who, text: ask ? `${who} asked the operator to delete this fleet.` : `${who} withdrew the request to delete this fleet.` });
      this.#reportSeen(true);
      return json({ ok: true, applies: true, ...this.lifecycle.view() });
    }
    if (request.method === 'POST') {
      if (!this.lifecycle.confirm(who, now)) return json({ ok: false, error: { code: 'not_scheduled' }, text: 'No deletion is scheduled for this fleet.' }, 409);
      await this.#saveLifecycle();
      this.core.record({ event: 'fleet.deletion-confirmed', actor: who, text: `${who} confirmed this fleet's deletion.` });
      this.#reportSeen(true);
      return json({ ok: true, applies: true, ...this.lifecycle.view() });
    }
    if (this.lifecycle.purging) return json({ ok: false, error: { code: 'purging' }, text: PURGING_TEXT }, 409);
    const was = this.lifecycle.cancel();
    if (was) {
      await this.#saveLifecycle();
      await this.#tellStanding('fleet.deletion-cancelled', 'This fleet will not be deleted', `${who} cancelled this fleet's deletion.`, who);
    }
    this.#reportSeen(true);
    return json({ ok: true, applies: true, cancelled: was, ...this.lifecycle.view() });
  }

  /**
   * THE GITHUB ORGANIZATIONS THIS FLEET MINTS INTO (decision 4,
   * mint-owners.js), for its admins: read, added after a fresh GitHub sign-in
   * proves to the minter that the admin owns it, removed by any admin. The legacy fleet's, and a
   * fleet's in single mode, are the setting, and read as not applying.
   *
   * @param {Request} request @param {URL} url @param {{ email?: string|null, admin?: boolean }|null} client
   * @returns {Promise<Response|null>}
   */
  async #orgsRoute(request, url, client) {
    const one = url.pathname.startsWith('/api/github/orgs/');
    if (url.pathname !== '/api/github/orgs' && !one) return null;
    const method = request.method;
    if (one ? method !== 'DELETE' : method !== 'GET' && method !== 'POST') return null;
    if (!client?.admin) return json({ ok: false, error: { code: 'not_admin' }, text: ORG_TEXT.notAdmin }, 403);
    const list = () => Object.entries(this.mintOwners).map(([org, v]) => ({ org, addedBy: v.by, addedAt: v.at })).sort((a, b) => a.org.localeCompare(b.org));
    if (method === 'GET') return json(this.#ownFleet() ? { ok: true, applies: true, orgs: list() } : { ok: true, applies: false });
    const who = String(client.email || '').toLowerCase();
    /** @param {string} text */
    const said = (text) => this.core.record({ event: 'github.orgs', actor: who, text });
    if (!this.#ownFleet()) return json({ ok: false, error: { code: 'legacy_fleet' }, text: ORG_TEXT.legacy }, 409);
    if (!this.env.MINTER) return json({ ok: false, error: { code: 'no_minter' }, text: 'This fleet has no minting Worker to keep its organizations.' }, 503);
    if (method === 'POST') {
      // THE PROOF IS THE MINTER'S (minter/org-proof.js): the admin's phone
      // sealed its GitHub sign-in to the minter's key, naming this fleet
      // inside, and this object relays the blob it cannot open. It hears
      // back only whether the organization was added and as whose GitHub
      // account, never the code or a token.
      const body = await readJson(request);
      const sealed = body?.sealed;
      if (!sealed || typeof sealed !== 'object' || Array.isArray(sealed)) {
        return json({ ok: false, error: { code: 'stale_signin' }, text: ORG_TEXT.staleSignin }, 400);
      }
      /** @type {{ status: number, body: any }|null} */
      const r = await /** @type {any} */ (this.env.MINTER).fetch('https://minter.internal/owners/prove', {
        method: 'POST',
        headers: { 'content-type': 'application/json', [FLEET_HEADER]: /** @type {string} */ (this.#minterFleet()) },
        body: JSON.stringify({ sealed }),
      }).then(async (/** @type {Response} */ res) => ({ status: res.status, body: await res.json().catch(() => null) })).catch(() => null);
      const org = orgName(r?.body?.org);
      if (!r?.body?.ok || !org) {
        const code = String(r?.body?.error?.code || 'minter_unreachable');
        const text = String(r?.body?.text || 'The minting Worker did not answer, so nothing was added.');
        said(`${who} could not add an organization: ${text}`);
        return json({ ok: false, error: { code }, text }, r && r.status >= 400 && r.status < 600 ? r.status : 502);
      }
      const login = String(r.body.login || '').slice(0, 39);
      if (!this.mintOwners[org] && Object.keys(this.mintOwners).length < MAX_MIRRORED_ORGS) this.mintOwners[org] = { by: who, at: Date.now() };
      await this.state.storage.put('mintOwners', { orgs: this.mintOwners });
      said(`${who} added ${org}, as GitHub's ${login}, an owner of it. This fleet's runners may be minted tokens there.`);
      this.#reportSeen(true);
      return json({ ok: true, applies: true, orgs: list(), text: `This fleet mints into ${org} now.` });
    }
    let raw = '';
    try {
      raw = decodeURIComponent(url.pathname.slice('/api/github/orgs/'.length));
    } catch {
      raw = '';
    }
    const org = orgName(raw);
    if (!org) return json({ ok: false, error: { code: 'bad_org' }, text: ORG_TEXT.badOrg }, 400);
    /** @type {any} */
    const r = await minterCall(/** @type {any} */ (this.env.MINTER), '/owners/remove', { org }, this.#minterFleet()).catch(() => null);
    if (!r?.ok) return json({ ok: false, error: { code: String(r?.error?.code || 'minter_unreachable') }, text: String(r?.text || 'The minting Worker did not answer, so nothing was removed.') }, 502);
    const had = Object.hasOwn(this.mintOwners, org);
    delete this.mintOwners[org];
    await this.state.storage.put('mintOwners', { orgs: this.mintOwners });
    said(`${who} removed ${org}. This fleet's runners are minted no tokens there now.`);
    this.#reportSeen(true);
    return json({ ok: true, applies: true, orgs: list(), changed: had || r.changed === true, text: `This fleet no longer mints into ${org}.` });
  }

  /**
   * IS THERE NO ROOM FOR ANOTHER CHANGE? At MAX_OPAUDIT_KEPT of the
   * operator's kept rows, with the oldest younger than
   * OPAUDIT_KEPT_MIN_AGE_MS, the next change would have to push out the
   * record of an earlier one, so it is refused instead.
   *
   * @param {number} now
   */
  async #keptRecordFull(now) {
    if (!this.state.storage.list) return false;
    if ((Number(await this.state.storage.get('opauditKeptN')) || 0) + this.keptReserved < MAX_OPAUDIT_KEPT) return false;
    const [first] = [...(await this.state.storage.list({ prefix: OPAUDIT_KEPT_PREFIX, limit: 1 }))];
    return Boolean(first) && Number(/** @type {any} */ (first[1])?.at) > now - OPAUDIT_KEPT_MIN_AGE_MS;
  }

  /**
   * One row of this fleet's record of what the operator did to it
   * (CONTRACT-T §4.4): when, who, the route, what it was about and how it
   * ended. Append-only: nothing here rewrites a row, and the oldest go only
   * past 5,000 rows or 400 days (operator.js).
   *
   * `operator` is null on the rows an admin's act writes (a grant, a
   * revoke) and on an expiry, and `level` is the grant's on every operator
   * request made under one.
   *
   * @param {{ operator: string|null, route: string, target: string|null, result: string, level?: 'look'|'fix'|null, verb?: string|null }} row
   */
  async #audit({ operator, route, target, result, level = null, verb = null }) {
    const now = Date.now();
    const kind = auditKind({ route, result });
    // THE SAME THING AGAIN within a minute is the row already written,
    // counted: an operator reading as fast as the fleet answers writes a row
    // a minute per route, not one per request, and so does an operator
    // making the same change over and over. What an admin or the clock did
    // is never folded into another.
    const same = `${operator}\n${route}\n${verb}\n${target}\n${result}\n${level}`;
    const last = this.auditLast.get(same);
    if (kind !== 'admin' && last && now - last.at < OPAUDIT_COLLAPSE_MS) {
      /** @type {any} */
      const row = await this.state.storage.get(last.key);
      if (row) {
        await this.state.storage.put(last.key, { ...row, count: (Number(row.count) || 1) + 1, lastAt: now });
        return;
      }
    }
    const seq = (Number(await this.state.storage.get('opauditSeq')) || 0) + 1;
    const key = auditKey(seq, kind);
    await this.state.storage.put(key, { seq, at: now, operator, level, route, ...(verb ? { verb } : {}), target, result });
    await this.state.storage.put('opauditSeq', seq);
    if (kind !== 'admin') {
      this.auditLast.set(same, { key, at: now });
      if (this.auditLast.size > 64) this.auditLast.delete(/** @type {string} */ (this.auditLast.keys().next().value));
    }
    if (!this.state.storage.list || !this.state.storage.delete) return;
    // THE OLDEST GO, each kind under its own prefix: reads and refusals by
    // count or age, the operator's kept rows by age or past MAX_OPAUDIT_KEPT,
    // and what an admin or the clock did by age or past MAX_OPAUDIT_ADMIN,
    // which nothing the operator does adds to.
    const prefix = AUDIT_PREFIXES[kind];
    const oldest = [...(await this.state.storage.list({ prefix, limit: OPAUDIT_SWEEP }))]
      .filter(([k]) => k.startsWith(prefix))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .slice(0, OPAUDIT_SWEEP);
    if (kind === 'plain') {
      for (const k of auditSweep(oldest, seq, now)) await this.state.storage.delete(k);
      return;
    }
    // Counted as they are written, so the cap needs no listing.
    const counter = kind === 'admin' ? 'opauditAdminN' : 'opauditKeptN';
    let count = (Number(await this.state.storage.get(counter)) || 0) + 1;
    const over = Math.max(0, count - (kind === 'admin' ? MAX_OPAUDIT_ADMIN : MAX_OPAUDIT_KEPT));
    // THE OPERATOR'S OWN go past the count only once they are a month old
    // (OPAUDIT_KEPT_MIN_AGE_MS): before that the operator is refused a
    // change instead (#keptRecordFull), so no change pushes out another.
    const old = (/** @type {any} */ row) => kind !== 'kept' || !(Number(row?.at) > now - OPAUDIT_KEPT_MIN_AGE_MS);
    const gone = oldest.filter(([, row], i) => (i < over && old(row)) || !(Number(/** @type {any} */ (row)?.at) > now - OPAUDIT_RETENTION_MS)).map(([k]) => k);
    for (const k of gone) await this.state.storage.delete(k);
    count -= gone.length;
    if (kind === 'admin') await this.state.storage.put('opauditAdminN', count);
    else await this.state.storage.put('opauditKeptN', count);
  }

  /**
   * THE ADDRESS THIS FLEET HANDS OUT, in every URL it builds: the install
   * line, an OAuth redirect, the MCP metadata, a runner's coordinator. A
   * fleet's own, from its directory row, when the Worker has said which fleet
   * this is; otherwise what it always was, which in single mode is the
   * request's (`publicFirst` when the configured public origin came first).
   *
   * @param {URL} url @param {boolean} [publicFirst]
   */
  #origin(url, publicFirst = false) {
    return this.tenant?.origin || (publicFirst && this.env.FLEETWRIGHT_PUBLIC_ORIGIN) || url.origin;
  }

  /**
   * What the MCP routes need from this object.
   *
   * EVERY ONE OF THESE ALREADY EXISTED. Remote MCP adds a transport and an
   * OAuth dance in front of it; no new way to become somebody, no new kind of
   * credential, no new list of who is allowed.
   *
   * @param {URL} url  the request's own URL, for the fallback public origin
   * @param {'legacy'|'canonical'|null} [via]  which address the request came by (#via)
   * @param {string|null} [notice]  that the fleet has moved, for a client on the old address
   * @returns {import('../../src/mcp/routes.js').Deps}
   */
  #mcpDeps(url, via = null, notice = null) {
    const audiences = split(this.env.FLEETWRIGHT_AUTH_AUDIENCES);
    return {
      authorizations: this.core.mcpAuthorizations,
      notice,
      // An MCP client, written down by the address it used since the move.
      verifyCredential: async (token) => {
        const client = await this.core.clients.verify(token);
        if (client?.id) this.#noteSeen('client', client.id, via, true);
        return client;
      },
      verifyIdentity: (idToken) => this.#identify(idToken),
      issueCredential: (who, deviceName) => this.core.issueClient(who, deviceName),
      // The lists #identify reads, asked again when a code is spent (routes.js).
      mayStillSignIn: (email) => isAllowed(email, this.#allowed()) || this.core.invites.has(email),
      // Fire-and-forget on purpose: the reply does not depend on the write, and
      // a Durable Object write that has been issued will complete. The same
      // treatment the event ring gets, for the same reason.
      save: () => {
        this.state.waitUntil?.(this.#saveClients());
      },
      // WHERE THIS OBJECT SENDS INTENTS, which is not where the client reached
      // us. A Worker cannot call itself on loopback, so this is its public URL
      // — pinned by configuration when set, because `url.origin` is derived
      // from the request. Cloudflare only routes hostnames the operator
      // configured, so the exposure is far smaller here than on the Node
      // coordinator, but "smaller" is not a reason to keep the shape that was
      // wrong there.
      selfOrigin: this.#origin(url, true),
      // REACH THE COORDINATOR WITHOUT LEAVING THE PROCESS.
      //
      // We are already inside the object that answers /api/intent. Going out to
      // our own public hostname to ask it something is a subrequest that
      // re-enters this Worker from the internet — a whole round trip to reach
      // code on this stack — and it is the only path the Node coordinator does
      // not have. A beta tester's 1101 appeared on exactly that path.
      //
      // THE SAME ROUTE, NOT A SHORTCUT. It calls this.fetch with a synthesised
      // request rather than core.dispatch directly, so the credential check,
      // the visibility rules and the placement logic are the ones /api/intent
      // already runs. A second way in is how two ways in come to disagree, and
      // this file has that scar already.
      localFetch: async (/** @type {any} */ input, /** @type {any} */ init) => {
        const target = new URL(String(input));
        return this.fetch(
          new Request(target.toString(), {
            method: init?.method || 'GET',
            headers: init?.headers,
            body: init?.body,
          }),
        );
      },
      signIn: {
        // Google's web client, picked out of the audience list rather than set
        // twice — a separate variable would eventually disagree with the list
        // the token is actually verified against.
        google: audiences.find((a) => a.endsWith('.apps.googleusercontent.com')) || null,
        // A SERVICES ID, which is not the iOS bundle id sitting in the same
        // list. Sign in with Apple JS answers `invalid_client` for a bundle id
        // and says nothing about why, so an unset one shows no Apple button
        // rather than a broken one. It has to be in FLEETWRIGHT_AUTH_AUDIENCES
        // too, or the token it mints will not verify here.
        apple: this.env.FLEETWRIGHT_AUTH_APPLE_SERVICE || null,
        // A fleet's address under the tenant domain is no provider's
        // registered origin, so its page signs in on the auth host's
        // (auth-host.js, pageAuthHost). Null everywhere else.
        auth: pageAuthHost(this.env, url.host),
      },
    };
  }

  /** @param {WebSocket} socket */
  #hostIdOf(socket) {
    try {
      return /** @type {any} */ (this.state.getTags?.(socket) || [])[0] || socket.deserializeAttachment?.()?.hostId || null;
    } catch {
      return null;
    }
  }

  /** @param {Request} request */
  async fetch(request) {
    const url = new URL(request.url);
    if (/** @type {any} */ (this.tenant)?.status === 'deleted') return this.#tombAnswer();
    const wrongFleet = await this.#knowTenant(request);
    if (wrongFleet) return wrongFleet;
    this.#reportSeen();

    // THE OPERATOR, asking through the Worker on `ops.<domain>` and never from
    // outside: the Worker deletes this header from every request that arrives
    // (worker.js toObject) and sets it only on the requests its operator
    // routes make (ops.js). Nothing else is answered for a request that
    // carries it.
    if (request.headers.has(OPERATOR_HEADER)) return this.#operator(request, url);

    // A WITHDRAWAL AT APPLE, verified once by the front door on the auth
    // host and told to every fleet (apple-notify.js). The header is the
    // verified result, and the front door deletes it from every request that
    // arrives from outside, so its presence is the front door's word. Taken
    // while suspended too: a person who withdrew consent is signed out of a
    // suspended fleet as of any other.
    if (url.pathname === APPLE_WITHDRAWAL_PATH && request.method === 'POST') {
      const told = readWithdrawal(request.headers.get(APPLE_WITHDRAWAL_HEADER));
      if (!told || !isWithdrawal(told.type)) return json({ ok: false, error: { code: 'not_found' } }, 404);
      // NOBODY HERE BY THAT ID is still taken: 200, so the fan-out does not
      // ask again about a person this fleet has never seen.
      await this.#appleWithdrawn(told, told.type);
      return json({ ok: true });
    }

    // SUSPENDED, by the operator: everything else answered 503 with the one
    // sentence, a machine's connect included, and nothing kept here is
    // touched (lifecycle.js). Lifted by the operator, from the line above.
    // EXCEPT ITS DELETION, which an admin may read and cancel while it is
    // suspended too: the daily push says to cancel under You, and decision
    // 3 is that any admin can, any time. Nothing else gets through.
    if (this.lifecycle.suspended && !(url.pathname === '/api/tenant/deletion' && (request.method === 'GET' || request.method === 'DELETE'))) {
      return this.#suspendedAnswer();
    }

    // THE PUSH RELAY'S TWO PAGES, public and first: the relay's owner reads
    // this coordinator's key from one, and the relay its challenge's answer
    // from the other. Nothing on either is secret, and the front door routes
    // them here in single mode only (worker.js).
    if (RELAY_PAGE_RE.test(url.pathname)) return this.#relayPage(request, url);

    // --- the remote MCP endpoint --------------------------------------------
    //
    // ABOVE THE CREDENTIAL CHECK, not merely above the routes. A REVOKED
    // credential on /mcp would otherwise get the generic 401 below, which
    // carries no WWW-Authenticate — leaving a client that used to work with
    // no way to discover it should sign in again. Discovery is read before a
    // client holds one, the sign-in page is a browser with none, and `/mcp`
    // must reach its own handler unauthenticated so it can answer the 401 that
    // carries WWW-Authenticate — the header the whole flow starts from.
    //
    // isMcpPath first, and the body only after: reading it to decide would
    // consume the stream for every other route in this object.
    if (isMcpPath(url.pathname)) {
      // ON THE OLD ADDRESS AFTER THE MOVE, until it retires: discovery, the
      // sign-in and WWW-Authenticate name the address the client is using,
      // so a client added there still signs in there, and every answer says
      // where to add it again (moving.js mcpNotice).
      const via = this.#via(request);
      const moved = via === 'legacy' ? this.#move() : null;
      const answer = await mcpRoutes(
        {
          method: request.method,
          path: url.pathname,
          origin: moved ? url.origin : this.#origin(url),
          query: url.searchParams,
          body: request.method === 'POST' ? await readMcpBody(request) : null,
          authorization: request.headers.get('authorization'),
          // The rest of what `/mcp` reads: `Origin`, and a modern request's
          // MCP-Protocol-Version, Mcp-Method and Mcp-Name (routes.js).
          headers: request.headers,
        },
        this.#mcpDeps(url, via, moved ? mcpNotice(moved) : null),
      );
      if (answer) {
        // An absent header is dropped rather than written as the string
        // "undefined". The routes return a union in which one branch's header
        // is another branch's missing key.
        /** @type {Record<string,string>} */
        const extra = {};
        for (const [k, v] of Object.entries(answer.headers || {})) if (v != null) extra[k] = String(v);

        // NEVER IN SOMEBODY ELSE'S FRAME. The page this serves is the MCP
        // sign-in, where a person's Google or Apple sign-in becomes a fleet
        // credential for the client named on it: framed on a page that hid that
        // line, a click signed them in for the framer's client (seventh audit).
        // The relay's own sign-in page says the same for the same reason.
        if (answer.html !== undefined) {
          return new Response(answer.html, {
            status: answer.status,
            headers: {
              'content-type': 'text/html; charset=utf-8',
              'cache-control': 'no-store',
              ...NOT_FRAMED,
              ...extra,
            },
          });
        }
        // 202 and nothing to say — a batch that was all notifications. A body
        // would be a JSON-RPC message with no id to match it to.
        if (answer.json === null || answer.json === undefined) {
          return new Response(null, { status: answer.status, headers: extra });
        }
        return new Response(JSON.stringify(answer.json), {
          status: answer.status,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
        });
      }
    }

    // A device credential, if that is what arrived. worker.js has already
    // refused anything else on the routes that need one, so anything reaching
    // here with an fwk_ prefix is either a live client or a revoked one — and
    // a revoked one must be refused rather than falling through to the routes
    // below.
    // credentialFrom, NOT a second extraction. This read the header only, while
    // worker.js also accepted ?token= — so `?token=fwk_` passed the Worker's
    // "let the object judge it" check and arrived here looking like no
    // credential at all, which meant no judging and no refusal.
    const presented = credentialFrom(request.headers.get('authorization'), url);
    let client = null;
    if (isClientCredential(presented)) {
      client = await this.core.clients.verify(presented);
      if (!client) {
        return json({ ok: false, error: { code: 'unauthorised' }, text: 'That device credential is not valid.' }, 401);
      }
    }
    // VIEWING AS A MEMBER. An admin's app can ask for every reply as a member
    // would get it, so the admin sees what the people they invite see: their
    // own sessions, machines and activity, no People, every admin route
    // refused. It can only take privilege away, so honouring it from any
    // caller is safe. A copy, never the stored row, so nothing saved later
    // forgets the role. `isAdmin` keeps the real one for /api/me, which is how
    // the app knows to offer the switch back.
    //
    // NO CLIENT IS NOBODY, never the admin. It was admin, because the only
    // request that reached the routes below without a client was one
    // worker.js had admitted on the shared admin token. That token is gone,
    // and a request with no client past the gate below is refused before it
    // can ask anything.
    const isAdmin = client ? Boolean(client.admin) : false;
    if (client?.admin && viewsAsMember(request.headers.get('x-fleetwright-view'))) client = { ...client, admin: false };
    // Which address a device used, since the legacy fleet's move.
    const via = this.#via(request);
    if (client) this.#noteSeen('client', client.id, via);

    if (url.pathname === '/host/connect') return this.#acceptHost(request, url, via);

    // --- enrolment ---------------------------------------------------------
    //
    // A machine with no credential asking for one. The code is the whole of the
    // authorisation, which is why it is short-lived and single-use — see
    // enrollment.js.
    // A CI JOB ENROLLING ITSELF — no pin, and no secret that can admit a
    // machine. GitHub mints a short-lived token per job naming the repository,
    // the workflow file and the run; this is the same verifier used for
    // sign-in, pointed at a different issuer, with an allowlist of REPOSITORIES
    // rather than people because the subject is a job.
    //
    // Before the client check, deliberately: a runner has no fleet credential
    // and the whole point is that it does not need one.
    if (url.pathname === '/api/enroll/actions' && request.method === 'POST') {
      const body = await readJson(request);
      // WHICH REPOSITORIES MAY ADMIT THIS JOB: the operator's allowlist, plus
      // — only for a job presenting a live ticket minted for it — the one
      // person's repository the ticket names, for the one workflow file its
      // platform names. See CoordinatorCore#runnerAdmission.
      const admission = await this.core.runnerAdmission(String(body?.claim || ''), {
        repositories: splitList(this.env.FLEETWRIGHT_ACTIONS_REPOS),
        // A LIST: one workflow file per operating system in the runner
        // repository, and a single value still works as a list of one.
        workflowRef: splitList(this.env.FLEETWRIGHT_ACTIONS_WORKFLOW),
      });
      if (!admission) {
        return json(
          {
            ok: false,
            error: { code: 'not_configured' },
            text:
              'This coordinator does not admit CI runners from here. An operator sets FLEETWRIGHT_ACTIONS_REPOS, ' +
              'or a runner is dispatched by the fleet from somebody’s own runner repository.',
          },
          503,
        );
      }

      let job;
      try {
        job = await verifyActionsToken(String(body?.token || ''), {
          audiences: splitList(this.env.FLEETWRIGHT_ACTIONS_AUDIENCE).length
            ? splitList(this.env.FLEETWRIGHT_ACTIONS_AUDIENCE)
            : [...DEFAULT_ACTIONS_AUDIENCES],
          repositories: admission.repositories,
          workflowRef: admission.workflowRef,
        });
      } catch (e) {
        return json({ ok: false, error: { code: 'bad_token' }, text: /** @type {Error} */ (e).message }, 403);
      }

      // TWO CREDENTIALS ANSWER THE SAME QUESTION, and which one arrived says
      // how the run was started. A TICKET means this fleet dispatched it, for
      // one verified person, single-use and minutes old. A RUNNER TOKEN means
      // somebody pressed Run workflow with the reusable secret the repository
      // holds. Both are powerless on their own — the machine was admitted by
      // GitHub's token above — and the prefix decides which store is asked, so
      // neither can be accepted in place of the other.
      const presented = String(body?.claim || '');
      const redeemed = RunnerTickets.looksLikeTicket(presented)
        ? await this.core.runnerTickets.redeem(presented)
        : null;
      // A TICKET SPENT FROM THE WRONG REPOSITORY is no ticket: it was minted
      // for a dispatch somewhere else, and this job is not that run. Already
      // spent by the redeem above, which is the safe way round.
      const ticket = redeemed && CoordinatorCore.ticketFitsJob(redeemed, job) ? redeemed : null;
      const claim = ticket || redeemed ? null : await this.core.runnerTokens.verify(presented);
      const claimedOwner = ticket ? ticket.owner : claim?.email ? claim.email.toLowerCase() : null;
      if (!claimedOwner) {
        // Persisted even on the refusal: a ticket that was spent here is gone
        // from the store, and the safe failure is "ask for another runner"
        // rather than "try that value again".
        await this.#saveClients();
        return json(
          {
            ok: false,
            error: { code: 'unclaimed' },
            text:
              'That claim is not one this fleet issued, has been revoked, or — for a dispatch ticket — ' +
              'has already been spent or expired. Ask for the runner again, or mint a runner token in the ' +
              'app under Hosts → Runner tokens and put it in the repository or organisation secret the ' +
              'workflow reads.',
          },
          403,
        );
      }

      // DERIVED, NOT ACCEPTED. A job that could choose its own name could
      // choose a permanent host's, and re-enrolment replaces a key.
      const hostId = `gha-${job.repository.replace(/[^A-Za-z0-9]+/g, '-')}-${job.runId}-${job.runAttempt}`;
      const result = await this.core.hostIds.enrol({
        hostId,
        publicJwk: body?.publicJwk,
        enrolledBy: `actions:${job.repository}`,
        owner: claimedOwner,
        ephemeral: true,
        // WHICH CLAIM SAID WHOSE IT IS, and which account started the job:
        // only a ticket's runner is minted for by the actor-keyed Worker. See
        // CoordinatorCore#onRunnerMint.
        admittedBy: ticket ? 'ticket' : 'runner-token',
        actorId: job.actorId,
        // WHICH RUN, so its owner can end it early (`endrunner`).
        runId: job.runId,
      });
      // THE NEW HOST, WRITTEN DOWN HERE, as the pin route writes its own. It
      // was left to whichever write came next, so a Fleet evicted before one
      // came back without this runner's row, and without the run its owner
      // ends it by.
      await this.#saveHosts();
      await this.#saveEnrollment();
      // The spent ticket, written down as well as the new host. Both halves or
      // neither: a host recorded without its ticket being consumed leaves a
      // value that could attribute a second machine.
      if (redeemed) await this.#saveClients();
      if (!result.ok || !result.host) {
        // A FULL FLEET IS NOT A BAD REQUEST. Collapsing every enrolment refusal
        // to `bad_request` would tell somebody their pin or their key was
        // malformed when what actually happened is that this fleet has no room
        // left, sending them to debug the one thing that was fine.
        // `hosts_full` is the fleet's room, `person_full` this person's share of it.
        const full = 'code' in result ? result.code : null;
        return json({ ok: false, error: { code: full ?? 'bad_request' }, text: result.error }, full ? 507 : 400);
      }
      // THE SESSION THEY ASKED FOR WITH IT, if any — started on this host's
      // first health frame, which is the first moment it can take one.
      if (ticket) this.core.noteRunnerEnrolled(result.host.hostId, ticket);
      this.core.record({
        event: 'host.enrolled',
        hostId: result.host.hostId,
        fingerprint: result.host.fingerprint,
        // Whose runner, as the actor, so only they and an admin see it (see enrol.minted).
        actor: claimedOwner,
        text:
          `a runner from ${job.repository} enrolled itself for ${claimedOwner}` +
          `${ticket ? ' (dispatched by this fleet)' : ''}`,
      });
      return json({ ok: true, hostId, fingerprint: result.host.fingerprint, ephemeral: true }, 200);
    }

    // A MACHINE FROM SOMEBODY'S HYPERVISOR ENROLLING ITSELF, with the ticket
    // the box that cloned it booted it with. Before the client check for the
    // reason the Actions route is: a VM has no fleet credential, and the
    // ticket is what admits it. See CoordinatorCore#enrolVm.
    if (url.pathname === '/api/enroll/vm' && request.method === 'POST') {
      const body = await readJson(request);
      const answer = await this.core.enrolVm(body);
      // Both halves or neither, as for a runner: the spent ticket and the new
      // host are written together, and a refusal still persists the spend.
      await this.#saveEnrollment();
      await this.#saveClients();
      return json(answer.body, answer.status);
    }

    // A NEW MACHINE JOINING WITH A JOIN TOKEN, from an install line, a deb
    // preseed or cloud-init at first boot, with nobody there. Before the
    // client check for the reason the machine route is: the token is the
    // credential (CoordinatorCore#enrolJoin). Saved whatever the answer,
    // because a refusal can have spent the token or revoked the host a
    // first spend admitted, and that host's socket is closed here.
    if (url.pathname === '/api/enroll/join' && request.method === 'POST') {
      const answer = await this.core.enrolJoin(await readJson(request));
      await this.#saveJoinTokens();
      await this.#saveHosts();
      if (answer.revoked) this.#closeRevoked([answer.revoked]);
      return json(answer.body, answer.status);
    }

    // A MACHINE IMAGE'S BUILD VM SAYING WHERE ITS INSTALL HAS GOT TO, with
    // the token the box running the build booted it with. Before the client
    // check for the same reason: the token is what admits it. Nothing is
    // persisted here; the count of reports it has carried may be lost to an
    // eviction, which costs a build a few more reports and nothing else.
    // See CoordinatorCore#imageReport.
    if (url.pathname === '/api/xosetup/report' && request.method === 'POST') {
      const answer = await this.core.imageReport(await readJson(request));
      return json(answer.body, answer.status);
    }

    // A POOL'S OWN MACHINE ASKING TO JOIN, before the client check for the
    // same reason: it has no credential yet, and its request admits nothing.
    // Its owner lets it in from their phone. See CoordinatorCore#holderJoin.
    if (url.pathname === '/api/holder/join' && request.method === 'POST') {
      const answer = await this.core.holderJoin(await readJson(request));
      return json(answer.body, answer.status);
    }

    if (url.pathname === '/api/enroll/host' && request.method === 'POST') {
      const body = await readJson(request);
      const wanted = String(body?.hostId || '');
      const spent = await this.core.enrollment.redeem(String(body?.code || ''), 'host', wanted);
      // Saved either way: a spent code must not come back if this object is
      // evicted between the redemption and the next write.
      await this.#saveEnrollment();
      if (!spent.ok) return json({ ok: false, error: { code: 'bad_code' }, text: spent.reason }, 403);


      const result = await this.core.hostIds.enrol({
        hostId: wanted,
        publicJwk: body?.publicJwk,
        enrolledBy: spent.entry.actor,
        // Whose it is — only for an ephemeral host, as on the Node side. The
        // Worker passed neither this nor `ephemeral`, so a runner enrolled with
        // a pin here was a permanent, unowned host. Parity with server.js.
        owner: spent.entry.ephemeral ? emailOf(spent.entry.actor) : null,
        readmit: spent.entry.readmit,
        boundToThisHost: Boolean(spent.entry.hostId),
        ephemeral: Boolean(spent.entry.ephemeral),
      });
      if (!result.ok) {
        // A full fleet is not a bad request — see the copy above.
        const full = 'code' in result ? result.code : null;
        return json({ ok: false, error: { code: full ?? 'bad_request' }, text: result.error }, full ? 507 : 400);
      }
      await this.#saveHosts();

      // Whose pin it was, as the actor, as the Actions route and enrol.minted
      // name theirs: with none, a member re-keying their own box with bound
      // pins cycled the whole ring (core.js #makeRoom). A pin the retired
      // admin token minted names nobody.
      this.core.record({ event: 'host.enrolled', hostId: result.host.hostId, fingerprint: result.host.fingerprint, actor: emailOf(spent.entry.actor) });

      // A re-enrolment REPLACES the key, and the machine holding the old one
      // may still be connected on this name. Leaving that socket open means two
      // machines are one host: the old one keeps answering intents addressed to
      // a name whose key it no longer holds, and which of them a `resume` lands
      // on is whichever the registry saw last. Close it and let whoever holds
      // the current key dial back in.
      if (result.replaced) {
        for (const socket of this.state.getWebSockets()) {
          if (this.#hostIdOf(socket) === result.host.hostId) {
            try {
              socket.close(1008, 're-enrolled');
            } catch { /* already gone */ }
          }
        }
      }
      return json({
        ok: true,
        hostId: result.host.hostId,
        fingerprint: result.host.fingerprint,
        replaced: result.replaced,
        text: result.readmitted
          ? `Readmitted ${result.host.hostId}, which had been revoked.`
          : result.replaced
            ? `Re-enrolled ${result.host.hostId}. The previous key no longer works.`
            : `Enrolled ${result.host.hostId}.`,
      });
    }

    // A nonce to sign. Unauthenticated by necessity — it is what an
    // unauthenticated party asks for in order to become authenticated — and it
    // gives nothing away: a nonce is only useful to whoever holds the key.
    // Apple's server-to-server notification.
    //
    // PUBLIC BY NECESSITY — Apple has no credential of ours, and the signature
    // on the JWT is the whole authentication. Anyone can POST here; only a
    // message signed by Apple, for our audience, does anything.
    //
    // It answers 200 to everything it can parse, including notifications it
    // ignores, because Apple retries on failure and there is nothing to gain
    // from making it retry a message we understood and did not act on.
    if (url.pathname === '/apple/notifications' && request.method === 'POST') {
      const body = await readJson(request);
      const audiences = split(this.env.FLEETWRIGHT_AUTH_AUDIENCES);
      if (!audiences.length) return json({ ok: false, text: 'no audience configured' }, 503);
      /** @type {{ type: string, email: string|null, sub: string|null }} */
      let note;
      try {
        note = await verifyAppleNotification(String(body?.payload || ''), { audiences });
      } catch {
        return json({ ok: false, text: 'that notification did not verify' }, 401);
      }
      if (isWithdrawal(note.type) && (note.sub || note.email)) await this.#appleWithdrawn(note, note.type);
      return json({ ok: true });
    }

    if (url.pathname === '/api/host/challenge' && request.method === 'POST') {
      const body = await readJson(request);
      const hostId = String(body?.hostId || '');
      return json({ ok: true, nonce: await this.core.hostIds.challenge(hostId) });
    }

    // The same check `/host/connect` makes, without the socket. `sidecar doctor`
    // asks this so an operator finds out that the key on disk was never enrolled
    // — or was revoked — from a diagnostic that says so, instead of from a
    // reconnect loop in the journal. It reveals nothing a connect attempt would
    // not, and it spends the challenge exactly the same way.
    if (url.pathname === '/api/host/verify' && request.method === 'POST') {
      const body = await readJson(request);
      const outcome = await this.core.hostIds.prove(
        String(body?.hostId || ''),
        String(body?.proof || ''),
        String(body?.nonce || ''),
      );
      if (!outcome.ok) return json({ ok: false, text: outcome.reason }, 401);
      return json({ ok: true, hostId: outcome.host.hostId, fingerprint: outcome.host.fingerprint });
    }

    // THE GATE: every route below needs a credential issued to somebody,
    // except the four that worker.js forwards without one and that check
    // their own proof: signing in, whose identity token is verified there,
    // and the three provider callbacks, which finish nothing and only hand a
    // code back to a page that holds a credential. Everything above has
    // answered already, each on its own proof: a host's signature, a pin, a
    // GitHub job's token, a ticket, Apple's signed notification.
    //
    // Here rather than in each route, because each route was written when
    // "no client" meant "the admin token", and asking each of them again is
    // the way one of them gets missed.
    if (!client && !opensWithoutClient(url.pathname, request.method)) {
      return json({ ok: false, error: { code: 'unauthorised' }, text: 'Sign in first: this needs a credential issued to you.' }, 401);
    }

    if (url.pathname === '/api/hosts/enrolled' && request.method === 'GET') {
      return json({ ok: true, hosts: this.core.enrolledHostsFor(requesterFor(client)) });
    }

    // A COPY OF THIS FLEET for its admin to keep off Cloudflare (CONTRACT-T
    // §6, and the first step of moving Eli's fleet to being one tenant of
    // several). Every row this object keeps, less every credential and the
    // hash of one, with the name of each row left out and why
    // (src/fleet/coordinator/tenant-export.js). The same in single mode, which
    // is where that first copy is taken.
    if (url.pathname === '/api/tenant/export' && request.method === 'GET') {
      if (!client?.admin) {
        return json({ ok: false, error: { code: 'not_admin' }, text: 'A copy of the whole fleet is for its admins to take.' }, 403);
      }
      const { rows, withheld } = exportRows(this.state.storage.list ? await this.state.storage.list() : []);
      const fleet = this.tenant ? { id: this.tenant.id, slug: this.tenant.slug, origin: this.tenant.origin } : null;
      return json({ ok: true, fleet, exportedAt: new Date().toISOString(), rows, withheld });
    }

    // THIS FLEET'S DELETION, as its admins see and answer it (decision 3).
    const deletion = await this.#deletionRoute(request, url, client);
    if (deletion) return deletion;

    // THE GITHUB ORGANIZATIONS IT MINTS INTO, set by its admins (decision 4).
    const orgs = await this.#orgsRoute(request, url, client);
    if (orgs) return orgs;

    // OPERATOR ACCESS: whether it is on, and its admins turning it on and off.
    const access = await this.#operatorRoute(request, url, client, isAdmin);
    if (access) return access;

    // The destructive routes, checked BEFORE any of them run.
    //
    // This sat ninety lines further down, after the /api/hosts/ DELETE it was
    // supposed to guard, so it never fired here. The Node coordinator had the
    // identical bug and the tests caught it there — because they only
    // exercised that one. Same rule, same place, both now covered.
    if (/^\/api\/(hosts|clients)\//.test(url.pathname) && request.method === 'DELETE' && client && !client.admin) {
      return json(
        {
          ok: false,
          error: { code: 'not_admin' },
          text: 'Removing machines and other people\u2019s devices needs an admin credential on this fleet.',
        },
        403,
      );
    }

    // INVITING IS ADMIN, IN EVERY DIRECTION — reading the list included,
    // because a list of who has been invited is a list of colleagues and a
    // member has no reason to hold one. An invited person is a member and
    // cannot invite anybody else; otherwise "invite" would be a way to hand out
    // the fleet, one step removed. See src/fleet/coordinator/invites.js.
    if (url.pathname.startsWith('/api/invites') && client && !client.admin) {
      return json({ ok: false, error: { code: 'not_admin' }, text: 'Inviting people to this fleet needs an admin credential.' }, 403);
    }

    if (url.pathname === '/api/invites' && request.method === 'GET') {
      return json({ ok: true, invites: this.core.invites.list() });
    }

    if (url.pathname === '/api/invites' && request.method === 'POST') {
      const body = await readJson(request);
      const r = this.core.invites.add(String(body?.email || ''), {
        invitedBy: client?.email || 'admin',
        note: body?.note ? String(body.note) : null,
      });
      if (r.ok) await this.#saveInvites();
      // BEST EFFORT, AND SAID EITHER WAY. The list is the authority and the
      // mail is a courtesy: an invitation whose email bounced is still an
      // invitation, which is why `add` has already succeeded by here. What the
      // reply must not do is imply an email went when it did not — the whole
      // point of sending one is that the person knows which address to use.
      const posted = r.ok
        ? await sendInvite(this.#mailer(), {
          email: r.invite?.email ?? '',
          // This fleet's name: the deployment's FLEETWRIGHT_NAME in single
          // mode, its own in tenant mode, so one fleet's invitation never
          // goes out in another's name (fleet-settings.js).
          fleet: this.core.settings.name(),
          invitedBy: client?.email || 'admin',
          note: r.invite?.note ?? null,
          apps: {
            ios: this.env.FLEETWRIGHT_APP_IOS || null,
            android: this.env.FLEETWRIGHT_APP_ANDROID || null,
          },
          // Configuration, never the request's Host header: this address is
          // emailed to somebody who has never seen this fleet, and a spoofed
          // one would send them to sign in somewhere else.
          origin: this.tenant?.origin || this.env.FLEETWRIGHT_PUBLIC_ORIGIN || null,
        })
        : { sent: false, why: 'not invited' };
      const text = r.ok
        ? `${r.message}${posted.sent ? '\nAn email is on its way to them.' : `\nNo email sent — ${posted.why}. Send them the app yourself.`}`
        : r.message;
      return json({ ...r, text, invites: this.core.invites.list() }, r.ok ? 200 : 400);
    }

    // WITHDRAWING ONE: the address in the body, as adding one sends it. The
    // address used to ride in the path, where it is logged by everything that
    // logs a URL (and the phones' static analysis rightly called it personal
    // data in a URL); the path form stays for a phone that still sends it.
    if ((url.pathname === '/api/invites' || url.pathname.startsWith('/api/invites/')) && request.method === 'DELETE') {
      const inPath = url.pathname.startsWith('/api/invites/') ? decodeURIComponent(url.pathname.slice('/api/invites/'.length)) : '';
      const body = inPath ? null : await readJson(request);
      const r = this.core.invites.remove(inPath || String(body?.email || ''));
      if (r.ok) await this.#saveInvites();
      return json({ ...r, invites: this.core.invites.list() }, r.ok ? 200 : 404);
    }

    if (url.pathname.startsWith('/api/hosts/') && request.method === 'DELETE') {
      const hostId = decodeURIComponent(url.pathname.slice('/api/hosts/'.length));
      // Revoking twice is agreement, not an error. This used to answer 404
      // "is not enrolled" for a host that IS enrolled and revoked — so a person
      // whose first tap seemed not to work (the list bug in hosts.js) tapped
      // again and was told the host did not exist, while still looking at it.
      const existing = this.core.hostIds.hosts.get(hostId);
      if (existing?.revokedAt) {
        return json({ ok: true, text: `${hostId} was already revoked.` });
      }
      // Disconnected as well as revoked: a revoked host with a live socket is
      // still in the fleet until something closes it, and "revoked" that
      // leaves the machine working is not revoked (#revokeHost).
      const gone = await this.#revokeHost(hostId);
      return json({ ok: gone, text: gone ? `${hostId} is out of the fleet.` : 'No such host, or already revoked.' }, gone ? 200 : 404);
    }

    // Signing in: the one route that takes an identity token rather than a
    // fleet credential, because it is where a fleet credential comes from.
    if (url.pathname === '/api/session' && request.method === 'POST') {
      const body = await readJson(request);
      // The same four checks the remote MCP sign-in makes, from the same
      // function. This was a verbatim copy of the Node coordinator's, which is
      // the shape every parity bug in this repository has had.
      const who = await this.#identify(String(body?.idToken || ''));
      if (!who.ok) return json({ ok: false, error: { code: who.code }, text: who.text }, who.status);

      const issued = await this.core.issueClient(who, body?.deviceName ? String(body.deviceName) : undefined);
      // 507 before the spread — see the Node coordinator's copy.
      if ('ok' in issued && issued.ok === false) return json(issued, 507);
      await this.#saveClients();
      return json({ ok: true, ...issued });
    }

    // Minting a pin. Requires an existing credential — this is the operator
    // handing out an invitation, not a way in — and the pin it returns is the
    // only thing shown, once, because it is written down and typed somewhere
    // else.
    // Runner tokens: reusable, revocable, and powerless on their own.
    //
    // Lives in a GitHub secret — organisation-wide or per repository — so it is
    // spent on every run rather than once. Which of those you choose decides
    // who the runners belong to: an ORGANISATION secret means every runner from
    // that org belongs to whoever minted the token; a REPOSITORY or environment
    // secret lets different repositories belong to different people. The fleet
    // cannot tell the difference and does not need to.
    // EACH PERSON'S OWN RUNNER REPOSITORY. Read, set — only once a permanent
    // box has checked it with their GitHub connection — and cleared. See
    // src/fleet/coordinator/runner-repos.js for what it admits and why a
    // member may set one.
    // MACHINES KEPT READY on your own hypervisor: keep some, or none (PUT
    // `{ template, count, network }`). What you keep and how many are ready is
    // `vmStandby` on GET /api/hosts, which every phone already reads; a GET
    // here answered the same thing and no client in any release asked it, so
    // it went (spec-clients.test.js). See src/fleet/coordinator/vm-standby.js.
    if (url.pathname === '/api/vm-standby') {
      if (!client?.email) {
        return json({ ok: false, error: { code: 'not_signed_in' }, text: 'Sign in first \u2014 machines are kept ready for a person.' }, 403);
      }
      if (request.method === 'PUT') {
        const body = await readJson(request);
        const r = await this.core.setVmStandby(requesterFor(client), body);
        return json(r, r.ok ? 200 : /** @type {any} */ (r).error?.code === 'bad_params' ? 400 : 422);
      }
    }

    // THE POOL'S OWN MACHINES WAITING ON YOU: which have asked to join (GET),
    // and your answer to one request, named by its key (POST
    // /{hostId}/approve or /decline). The phone checks each request's proof
    // and your face before it approves. See CoordinatorCore#approveHolder.
    if (url.pathname === '/api/holders' || url.pathname.startsWith('/api/holders/')) {
      if (!client?.email) {
        return json({ ok: false, error: { code: 'not_signed_in' }, text: 'Sign in first \u2014 a pool\u2019s own machine waits on the person who made it.' }, 403);
      }
      if (url.pathname === '/api/holders' && request.method === 'GET') {
        return json({ ok: true, holders: this.core.holdersFor(requesterFor(client)) });
      }
      // A PIN AND A NAME for one about to be made by the phone's own setup of
      // a Proxmox VE node, which runs no job a box could ask with.
      if (url.pathname === '/api/holders' && request.method === 'POST') {
        const answer = this.core.holderPinFor(requesterFor(client), await readJson(request));
        if (answer.status === 200) await this.#saveEnrollment();
        return json(answer.body, answer.status);
      }
      const m = /^\/api\/holders\/([^/]+)\/(approve|decline)$/.exec(url.pathname);
      if (m && request.method === 'POST') {
        const body = await readJson(request);
        const hostId = decodeURIComponent(m[1]);
        const answer = m[2] === 'approve' ? await this.core.approveHolder(requesterFor(client), hostId, body) : this.core.declineHolder(requesterFor(client), hostId, body);
        if (m[2] === 'approve' && answer.status === 200) await this.#saveHosts();
        return json(answer.body, answer.status);
      }
    }

    // EACH PERSON'S LINKED REPOSITORIES, three roles and one list (#346).
    // GET lists them; PUT /{role} links one once it passes that role's check;
    // DELETE /{role} unlinks it. `runners` is the runner repository above,
    // reached a second way. See src/fleet/coordinator/linked-repos.js.
    if (url.pathname === '/api/linked-repos' || url.pathname.startsWith('/api/linked-repos/')) {
      if (!client?.email) {
        return json({ ok: false, error: { code: 'not_signed_in' }, text: 'Sign in first — a linked repository belongs to a person.' }, 403);
      }
      const role = url.pathname === '/api/linked-repos' ? null : decodeURIComponent(url.pathname.slice('/api/linked-repos/'.length));
      if (role === null && request.method === 'GET') return json(this.core.linkedReposFor(requesterFor(client)));
      if (role !== null && request.method === 'PUT') {
        const body = await readJson(request);
        const r = await this.core.setLinkedRepo(requesterFor(client), role, body?.repo);
        return json(r, r.ok ? 200 : /** @type {any} */ (r).error?.code === 'bad_params' ? 400 : 422);
      }
      if (role !== null && request.method === 'DELETE') {
        const r = this.core.clearLinkedRepo(requesterFor(client), role);
        return json(r, r.ok ? 200 : 400);
      }
    }

    // THE ORGANIZATION'S MEMBERS (docs/members.md). Everybody in the fleet
    // reads them; an admin, or a member's manager, writes one. The rules are
    // org-members.js's, and the same on the Node coordinator.
    if (url.pathname === '/api/members' || url.pathname.startsWith('/api/members/')) {
      const answer = await membersRoute(this.core, request.method, url.pathname, requesterFor(client), () => readJson(request));
      if (answer) return json(answer.body, answer.status);
    }

    // THE FLEET'S TASKS (docs/tasks.md): the record above sessions. Whoever
    // made one, an admin, and anybody who acts for its assignee see and
    // change it. The rules are org-tasks.js's, and the same on the Node
    // coordinator.
    if (url.pathname === '/api/tasks' || url.pathname.startsWith('/api/tasks/')) {
      const answer = await tasksRoute(this.core, request.method, url.pathname, url.searchParams, requesterFor(client), () => readJson(request));
      if (answer) return json(answer.body, answer.status);
    }

    // MCP TASKS (mcp-tasks.js, docs/mcp.md): made by the MCP server right
    // after a start, a send that had to wait or a delegate, and polled by it,
    // for the person the credential acts for and nobody else. The rules are
    // the core's, and the same on the Node coordinator.
    if (url.pathname === '/api/mcp/tasks' || url.pathname.startsWith('/api/mcp/tasks/')) {
      const answer = await mcpTasksRoute(this.core, request.method, url.pathname, requesterFor(client), () => readJson(request));
      if (answer) return json(answer.body, answer.status);
    }

    // WHAT EACH MEMBER HAS SPENT, AND THE APPROVALS A START WAITS ON
    // (docs/budgets.md). Who sees which member's spend, and who may answer
    // an approval, are the core's to say.
    if (url.pathname === '/api/budgets' || url.pathname.startsWith('/api/budgets/') || url.pathname === '/api/approvals' || url.pathname.startsWith('/api/approvals/')) {
      const answer = await budgetsRoute(this.core, request.method, url.pathname, requesterFor(client), () => readJson(request));
      if (answer) return json(answer.body, answer.status);
    }

    // WHO MAY SIGN IN, AND WHAT THIS FLEET IS CALLED (fleet-settings.js): its
    // admins read both, and change them where the fleet keeps its own. The
    // same on the Node coordinator.
    if (url.pathname === '/api/settings' || url.pathname.startsWith('/api/settings/')) {
      const answer = await settingsRoute(this.core, request.method, url.pathname, requesterFor(client), () => readJson(request));
      if (answer) {
        await this.#saveSettings();
        return json(answer.body, answer.status);
      }
    }

    // WHICH MEMBER A TASK GOES TO (docs/routing.md): the fleet's mode and its
    // rules by kind of work. Everybody reads it; an admin writes it.
    if (url.pathname === '/api/routing') {
      const answer = await routingRoute(this.core, request.method, url.pathname, requesterFor(client), () => readJson(request));
      if (answer) return json(answer.body, answer.status);
    }

    // WHAT SESSIONS STARTED BY SESSIONS RUN ON (docs/session-trees.md): the
    // fleet's setting. Everybody reads it; an admin writes it.
    if (url.pathname === '/api/spawning') {
      const answer = await spawningRoute(this.core, request.method, url.pathname, requesterFor(client), () => readJson(request));
      if (answer) return json(answer.body, answer.status);
    }

    // WHETHER THIS PERSON'S RUNNERS MAY BOOT GITHUB'S LARGER MACHINES, said
    // of their own runner repository (CoordinatorCore#setRunnerLarge).
    if (url.pathname === '/api/runner-repo/large' && request.method === 'PUT') {
      if (!client?.email) {
        return json({ ok: false, error: { code: 'not_signed_in' }, text: 'Sign in first — a runner repository belongs to a person.' }, 403);
      }
      const body = await readJson(request);
      const r = this.core.setRunnerLarge(requesterFor(client), body?.allow);
      return json(r, r.ok ? 200 : /** @type {any} */ (r).error?.code === 'bad_params' ? 400 : 422);
    }

    if (url.pathname === '/api/runner-repo') {
      if (!client?.email) {
        return json({ ok: false, error: { code: 'not_signed_in' }, text: 'Sign in first — a runner repository belongs to a person.' }, 403);
      }
      if (request.method === 'GET') return json(this.core.runnerRepoFor(requesterFor(client)));
      if (request.method === 'PUT') {
        const body = await readJson(request);
        const r = await this.core.setRunnerRepo(requesterFor(client), body?.repo);
        return json(r, r.ok ? 200 : /** @type {any} */ (r).error?.code === 'bad_params' ? 400 : 422);
      }
      if (request.method === 'DELETE') return json(this.core.clearRunnerRepo(requesterFor(client)));
    }

    // A DEVICE SIGNING IN TO GITHUB ITSELF. GET is what it needs to open
    // GitHub's page; POST carries its code and PKCE verifier, or its refresh
    // token, sealed to the minting Worker, and brings back its token sealed
    // to the device. See CoordinatorCore.githubDeviceToken.
    if (url.pathname === '/api/github/device') {
      if (!client?.email) {
        return json({ ok: false, error: { code: 'not_signed_in' }, text: 'Sign in first \u2014 a GitHub sign-in belongs to a person.' }, 403);
      }
      if (request.method === 'GET') {
        const r = this.core.githubDeviceStart(this.#origin(url));
        return json(r, r.ok ? 200 : 503);
      }
      if (request.method === 'POST') {
        const r = await this.core.githubDeviceToken(requesterFor(client), await readJson(request));
        return json(r, r.ok ? 200 : /** @type {any} */ (r).error?.code === 'bad_params' ? 400 : 422);
      }
    }

    // A DEVICE SIGNING IN TO CLOUDFLARE for its person's vault: what it needs
    // to open Cloudflare's page itself. The exchange is the minting Worker's,
    // through POST /api/vault. See CoordinatorCore.cloudflareDeviceStart.
    if (url.pathname === '/api/cloudflare/device' && request.method === 'GET') {
      if (!client?.email) {
        return json({ ok: false, error: { code: 'not_signed_in' }, text: 'Sign in first \u2014 a Cloudflare sign-in belongs to a person.' }, 403);
      }
      const r = this.core.cloudflareDeviceStart(this.#origin(url));
      return json(r, r.ok ? 200 : 503);
    }

    // A PERSON'S VAULT: list it, keep or forget an item, finish a sign-in for
    // it, approve a box or remove one. Sealed to the minting Worker both ways;
    // relayed with who sent it. See CoordinatorCore.vaultDevice and docs/vault.md.
    if (url.pathname === '/api/vault' && request.method === 'POST') {
      if (!client?.email) {
        return json({ ok: false, error: { code: 'not_signed_in' }, text: 'Sign in first \u2014 a vault belongs to a person.' }, 403);
      }
      const r = await this.core.vaultDevice(requesterFor(client), await readJson(request));
      return json(r, r.ok ? 200 : /** @type {any} */ (r).error?.code === 'bad_params' ? 400 : 422);
    }

    // START A RUNNER FROM YOUR OWN DEVICE, with no permanent box: the ticket
    // and what to send GitHub, for the caller to dispatch with its own GitHub
    // sign-in. See CoordinatorCore.prepareRunnerDispatch.
    if (url.pathname === '/api/runners/dispatch' && request.method === 'POST') {
      if (!client?.email) {
        return json({ ok: false, error: { code: 'not_signed_in' }, text: 'Sign in first \u2014 a runner belongs to a person.' }, 403);
      }
      // The ticket and any held session are saved by onStateChanged, before
      // this answers, as they are for `provision`.
      const r = await this.core.prepareRunnerDispatch(requesterFor(client), await readJson(request), this.#origin(url));
      return json(r, r.ok ? 200 : /** @type {any} */ (r).error?.code === 'bad_params' ? 400 : 422);
    }

    // ENDING A RUNNER OF YOURS FROM YOUR OWN DEVICE: which Actions run to
    // cancel, for a phone or a computer that holds its own GitHub sign-in and
    // makes the cancel itself, as /api/runners/dispatch is for starting one.
    // Only its owner is told; anyone else gets the words a runner that does
    // not exist gets (CoordinatorCore#prepareRunnerCancel).
    if (url.pathname === '/api/runners/cancel' && request.method === 'POST') {
      if (!client?.email) {
        return json({ ok: false, error: { code: 'not_signed_in' }, text: 'Sign in first \u2014 a runner belongs to a person.' }, 403);
      }
      // The event it records is saved with the rest of the ring (onEvents).
      const r = await this.core.prepareRunnerCancel(requesterFor(client), await readJson(request));
      return json(r, r.ok ? 200 : /** @type {any} */ (r).error?.code === 'bad_params' ? 400 : 422);
    }

    // YOUR CLAUDE LOGIN, FOR YOUR OWN RUNNERS. GET is the minting Worker's
    // deposit key, for the deposit tool to compare with the pin its person
    // was given; PUT carries a login sealed to that key, unread, to the
    // minter, which decides whose it is from GitHub. See
    // docs/runner-central.md, "Your Claude login on a runner".
    if (url.pathname === '/api/claude-login') {
      if (!client?.email) {
        return json({ ok: false, error: { code: 'not_signed_in' }, text: 'Sign in first \u2014 a Claude login belongs to a person.' }, 403);
      }
      if (request.method === 'GET') {
        const r = await this.core.claudeLoginKey();
        return json(r, r.ok ? 200 : 503);
      }
      if (request.method === 'PUT') {
        const r = await this.core.depositClaudeLogin(requesterFor(client), await readJson(request));
        return json(r, r.ok ? 200 : /** @type {any} */ (r).error?.code === 'bad_params' ? 400 : 422);
      }
    }

    // A LIVE ACTIVITY FOR A HYPERVISOR SETUP. The phone that began the job
    // posts the activity's push token, and progress reaches the Lock Screen
    // and the Dynamic Island while the app is closed. Only the job's owner;
    // see registerSetupActivity in core.js and docs/hypervisors.md.
    if (url.pathname === '/api/xosetup/activity' && request.method === 'POST') {
      if (!client?.email) {
        return json({ ok: false, error: { code: 'not_signed_in' }, text: 'Sign in first.' }, 403);
      }
      const r = this.core.registerSetupActivity(requesterFor(client), await readJson(request));
      return json(r, r.ok ? 200 : /** @type {any} */ (r).error?.code === 'bad_params' ? 400 : 422);
    }

    // A RELAY THROUGH THE PHONE, for a pool no machine reaches: this phone's
    // socket, joined to frames to one machine (relays.js). Only the phone's
    // own device credential, which is what owns and carries the relay.
    //
    // ACCEPTED WITHOUT HIBERNATION, unlike a host's socket, and on purpose: a
    // relay lives minutes and is busy while it does, and an open socket of
    // this kind keeps the object in memory, which is where the relay is. A
    // hibernated one would wake to a relay this object had forgotten.
    if (url.pathname === '/api/xosetup/relay' && request.method === 'GET') {
      if (!client?.email) {
        return json({ ok: false, error: { code: 'not_signed_in' }, text: 'A relay is carried by the phone of a signed-in person.' }, 403);
      }
      if (request.headers.get('upgrade') !== 'websocket') {
        return json({ ok: false, error: { code: 'upgrade_required' }, text: 'A relay is a WebSocket: ask for an upgrade.' }, 426);
      }
      const pair = new WebSocketPair();
      const [phoneEnd, server] = Object.values(pair);
      server.accept();
      const opened = this.core.openRelay(
        requesterFor(client),
        client.id ?? null,
        { address: url.searchParams.get('address'), host: url.searchParams.get('host') },
        {
          send: (msg) => server.send(JSON.stringify(msg)),
          close: (code, reason) => server.close(code, reason),
        },
      );
      if (opened.ok) {
        const relay = opened.relay;
        server.addEventListener('message', (ev) => this.core.relayFromPhone(relay, typeof ev.data === 'string' ? ev.data : ''));
        server.addEventListener('close', () => this.core.relayPhoneGone(relay));
        server.addEventListener('error', () => this.core.relayPhoneGone(relay));
      }
      return new Response(null, { status: 101, webSocket: phoneEnd });
    }

    // A VM'S CONSOLE FROM AWAY: this phone's socket, joined to one TCP
    // connection a box holding the pool makes to it (tunnels.js). The phone
    // opens TLS through it to the pool, so this object carries ciphertext.
    // Accepted without hibernation, for the reason a relay is.
    if (url.pathname === '/api/xoconsole/tunnel' && request.method === 'GET') {
      if (!client?.email) {
        return json({ ok: false, error: { code: 'not_signed_in' }, text: 'A console from away is opened by the phone of a signed-in person.' }, 403);
      }
      if (request.headers.get('upgrade') !== 'websocket') {
        return json({ ok: false, error: { code: 'upgrade_required' }, text: 'A console from away is a WebSocket: ask for an upgrade.' }, 426);
      }
      const pair = new WebSocketPair();
      const [phoneEnd, server] = Object.values(pair);
      server.accept();
      const opened = this.core.openTunnel(
        requesterFor(client),
        client.id ?? null,
        { address: url.searchParams.get('address'), machine: url.searchParams.get('machine') },
        {
          send: (msg) => server.send(JSON.stringify(msg)),
          close: (code, reason) => server.close(code, reason),
        },
      );
      if (opened.ok) {
        const tunnel = opened.tunnel;
        server.addEventListener('message', (ev) => this.core.tunnelFromPhone(tunnel, typeof ev.data === 'string' ? ev.data : ''));
        server.addEventListener('close', () => this.core.tunnelPhoneGone(tunnel));
        server.addEventListener('error', () => this.core.tunnelPhoneGone(tunnel));
      }
      return new Response(null, { status: 101, webSocket: phoneEnd });
    }

    // A PAGE THROUGH A MACHINE: this phone's socket, joined to the TCP
    // connections a box makes for its web view (browse.js, docs/browse.md).
    // Many streams on one socket; an https page's TLS is opened by the
    // phone's web view through its stream, so this object carries ciphertext
    // for those. Accepted without hibernation, for the reason a relay is.
    if (url.pathname === '/api/browse' && request.method === 'GET') {
      if (!client?.email) {
        return json({ ok: false, error: { code: 'not_signed_in' }, text: 'A page through a machine is opened by the phone of a signed-in person.' }, 403);
      }
      if (request.headers.get('upgrade') !== 'websocket') {
        return json({ ok: false, error: { code: 'upgrade_required' }, text: 'A page through a machine is a WebSocket: ask for an upgrade.' }, 426);
      }
      const pair = new WebSocketPair();
      const [phoneEnd, server] = Object.values(pair);
      server.accept();
      const opened = this.core.openBrowse(
        requesterFor(client),
        client.id ?? null,
        { host: url.searchParams.get('host'), session: url.searchParams.get('session') },
        {
          send: (msg) => server.send(JSON.stringify(msg)),
          close: (code, reason) => server.close(code, reason),
        },
      );
      if (opened.ok) {
        const browse = opened.browse;
        server.addEventListener('message', (ev) => this.core.browseFromPhone(browse, typeof ev.data === 'string' ? ev.data : ''));
        server.addEventListener('close', () => this.core.browsePhoneGone(browse));
        server.addEventListener('error', () => this.core.browsePhoneGone(browse));
      }
      return new Response(null, { status: 101, webSocket: phoneEnd });
    }

    if (url.pathname === '/api/runner-tokens' && request.method === 'POST') {
      if (!client?.email) {
        return json({ ok: false, text: 'Sign in first — a runner token belongs to a person.' }, 403);
      }
      const body = await readJson(request);
      const minted = await this.core.runnerTokens.issue(
        body?.name ? String(body.name) : 'a repository',
        // Counted per person, so one member cannot fill the store for everybody.
        { email: client.email },
      );
      // 507 rather than 400 — see the Node coordinator's copy.
      if (minted.ok === false) return json(minted, 507);
      const { client: issued, token } = minted;
      issued.email = client.email.toLowerCase();
      await this.#saveClients();
      // Shown once, like every other secret this coordinator issues.
      return json({ ok: true, id: issued.id, token, email: issued.email }, 200);
    }

    if (url.pathname === '/api/runner-tokens' && request.method === 'GET') {
      const mine = this.core.runnerTokens
        .list()
        .filter((t) => client?.admin || t.email === client?.email?.toLowerCase());
      return json({ ok: true, tokens: mine }, 200);
    }

    if (url.pathname.startsWith('/api/runner-tokens/') && request.method === 'DELETE') {
      const id = url.pathname.slice('/api/runner-tokens/'.length);
      const found = this.core.runnerTokens.list().find((t) => t.id === id);
      // "No such token" rather than "not yours", so the endpoint does not list
      // what exists for anybody who can guess an id.
      if (!found || !(client?.admin || found.email === client?.email?.toLowerCase())) {
        return json({ ok: false, text: 'No such runner token.' }, 404);
      }
      const gone = this.core.runnerTokens.revoke(id);
      await this.#saveClients();
      return json(
        { ok: gone, text: gone ? 'Revoked. Runs using it will no longer be attributed to you.' : 'No such runner token.' },
        gone ? 200 : 404,
      );
    }

    if (url.pathname === '/api/enroll' && request.method === 'POST') {
      const body = await readJson(request);
      const kind = body?.kind === 'device' ? 'device' : 'host';
      // Whoever signed in owns the code. A body could name somebody else,
      // for the admin token, which had no address of its own; it is gone,
      // and a request may not say who it is. A credential with no address
      // mints a pin nobody is attached to, and the event says so.
      const actor = client?.email || null;
      // THE ACCOUNT THE BOX WILL RUN AS, when Add a machine names one. All
      // three refusals come before a pin exists, so a refused request leaves
      // nothing behind to spend (enrollment.js RUN_AS_PATTERN). A device pin
      // first, whatever the value: a phone runs as nobody, so the useful
      // answer is that the field does not belong there, not what is wrong
      // with it. Then the name itself. Then whether there is a command to
      // carry it, since an account reaches the box only inside the line.
      const origin = this.#origin(url, true);
      const installUrl = this.env.FLEETWRIGHT_INSTALL_URL;
      const named = body?.runAs !== undefined && body?.runAs !== null && body?.runAs !== '';
      if (kind === 'device' && named) {
        return json({ ok: false, error: { code: 'bad_params' }, text: RUN_AS_DEVICE }, 400);
      }
      const account = runAsRefusal(body?.runAs);
      if (!('runAs' in account)) return json({ ok: false, error: { code: account.code }, text: account.text }, account.status);
      if (account.runAs !== null && !canInstall({ origin, installUrl })) {
        return json({ ok: false, error: { code: 'no_installer' }, text: RUN_AS_NO_INSTALLER }, 409);
      }
      const issued = this.core.enrollment.mint({
        purpose: kind,
        label: body?.label ? String(body.label) : '',
        actor,
        hostId: body?.hostId ? String(body.hostId) : null,
        readmit: Boolean(body?.readmit),
        // EPHEMERAL IS DECIDED WHEN THE PIN IS MINTED, which is the whole
        // design (docs/ephemeral-hosts.md) — a host that could declare itself
        // temporary is a host that could decline to be cleaned up. mint() has
        // accepted this since the framework was built; the HTTP layer dropped
        // it, so every runner enrolled as a PERMANENT host and its entry
        // survived the job that created it. One corpse per build, and the
        // retirement code that exists to prevent exactly that never ran.
        ephemeral: Boolean(body?.ephemeral),
        runAs: account.runAs,
      });
      // 507, as for every full store: the fleet holds as many pins as it can
      // and none of them is this person's to give up (enrollment.js).
      if (!issued) return json({ ok: false, error: { code: 'pins_full' }, text: PINS_FULL }, 507);
      await this.#saveEnrollment();
      // THE PERSON IS THE ACTOR, not only words in the text. visibleEvents
      // shows a member every event with no actor and no session name, as fleet
      // topology, so a minter named only in the text was shown to everyone,
      // and kept in the ring long after the pin itself expired.
      const runsAs = issued.runAs ? ` to run as ${issued.runAs}` : '';
      this.core.record({ event: 'enrol.minted', hostId: null, actor, text: `a ${kind} code was minted by ${actor || 'a credential with no address'}${runsAs}` });
      // THE ONE-LINER, when this coordinator can honour it: its /install shim
      // exists only with FLEETWRIGHT_INSTALL_URL set, and the address is the
      // configured public origin or, failing that, the one this request came
      // to. A person reads this off a phone and pastes it into a fresh box;
      // the pin rides as an environment variable, never in the URL — see
      // installCommand. Not for a device pin, which no installer spends.
      // The reply echoes runAs, null for none: that echo is how a phone tells
      // this coordinator from an older one that dropped the account unread.
      const install = kind === 'host'
        ? installCommand({ origin, installUrl, code: issued.code, runAs: issued.runAs })
        : null;
      return json({ ok: true, ...issued, install });
    }

    if (url.pathname === '/api/enroll' && request.method === 'GET') {
      return json({ ok: true, codes: this.core.pinsFor(requesterFor(client)) });
    }

    // JOIN TOKENS: a pin for a machine that joins later, with nobody there
    // (src/fleet/coordinator/join-tokens.js). Made, listed and cancelled
    // under the pin's rules: by whoever signed in, their own to a member and
    // all of them to an admin. The token is in the mint's reply and nowhere
    // after it.
    if (url.pathname === '/api/join-tokens' && request.method === 'POST') {
      const answer = await this.core.mintJoinToken({
        requester: requesterFor(client),
        body: await readJson(request),
        origin: this.#origin(url, true),
        installUrl: this.env.FLEETWRIGHT_INSTALL_URL,
      });
      if (answer.status === 200) await this.#saveJoinTokens();
      return json(answer.body, answer.status);
    }
    if (url.pathname === '/api/join-tokens' && request.method === 'GET') {
      return json({ ok: true, tokens: this.core.joinTokensFor(requesterFor(client)) });
    }
    if (url.pathname.startsWith('/api/join-tokens/') && request.method === 'DELETE') {
      const gone = this.core.cancelJoinToken(decodeURIComponent(url.pathname.slice('/api/join-tokens/'.length)), requesterFor(client));
      if (gone) await this.#saveJoinTokens();
      return json(
        { ok: gone, text: gone ? 'Cancelled. That join token no longer works.' : 'No such join token waiting: it was used, it expired, or it is not yours.' },
        gone ? 200 : 404,
      );
    }

    // Withdrawing one, by the id that list shows: the minter's own, or any for
    // an admin (core.js cancelPin). Saved before answering, so a pin reported
    // cancelled is not back after an eviction.
    if (url.pathname.startsWith('/api/enroll/') && request.method === 'DELETE') {
      const gone = this.core.cancelPin(decodeURIComponent(url.pathname.slice('/api/enroll/'.length)), requesterFor(client));
      if (gone) await this.#saveEnrollment();
      return json(
        { ok: gone, text: gone ? 'Cancelled. That pin no longer works.' : 'No such pin waiting: it was used, it expired, or it is not yours.' },
        gone ? 200 : 404,
      );
    }

    // Which devices can reach this fleet, and dropping one.

    // WHO THIS CREDENTIAL IS, so an app can leave out what it cannot do. The
    // apps drew People and every Revoke for every member, and the member found
    // out after the confirmation dialog. This is the same flag the guard above
    // reads, so the answer and the refusal cannot disagree; it grants nothing.
    // There is always a client here: the gate above refused a request without.
    // WHO IS ASKING, AND IN WHICH FLEET. `fleet` is `{ id, slug, origin }`
    // only where this fleet has an id, which is tenant mode (protocol 27): a
    // device signs the id beside a box's name, so a signature for `pi` here
    // does not hold at a `pi` in another fleet on this coordinator. Absent in
    // single mode, never made up (C-5), and a device then signs as before.
    // AND ON THE OLD ADDRESS AFTER THE MOVE, the move the minter signed
    // (`moved`): a phone checks it against the minter key both addresses
    // serve, then keeps its credential and uses the new address. Never on the
    // new address, and absent when the minter did not sign one, which a phone
    // reads as nothing to do (CONTRACT-T §5.2).
    if (url.pathname === '/api/me' && request.method === 'GET') {
      const fleet = this.core.fleetId && this.tenant ? { id: this.tenant.id, slug: this.tenant.slug, origin: this.tenant.origin } : null;
      const move = via === 'legacy' ? this.#move() : null;
      const signed = move ? await this.#signedMove() : null;
      const moved = move && signed ? { move: signed.move, signature: signed.signature, retiresAt: move.retiresAt } : null;
      return json({ ok: true, email: client?.email ?? null, admin: isAdmin, viewing: client && !client.admin ? 'member' : 'admin', ...(fleet ? { fleet } : {}), ...(moved ? { moved } : {}) });
    }

    // WHAT STILL USES THE OLD ADDRESS, for the admins (moving.js): every
    // machine, device and MCP client not seen at the new one since the move.
    // Before the move, for any other fleet and in single mode: not moved.
    if (url.pathname === '/api/moving' && request.method === 'GET') {
      if (!client?.admin) {
        return json({ ok: false, error: { code: 'not_admin' }, text: "What still uses this fleet's old address is for its admins to see." }, 403);
      }
      return json(this.#move() ? this.#movingList() : { ok: true, moved: false });
    }

    if (url.pathname === '/api/clients' && request.method === 'GET') {
      return json({ ok: true, clients: this.core.clientsFor(requesterFor(client)) });
    }
    if (url.pathname.startsWith('/api/clients/') && request.method === 'DELETE') {
      const id = url.pathname.slice('/api/clients/'.length);
      // Revoke the credential AND stop notifying the device that held it —
      // otherwise a stolen phone loses the ability to ASK the fleet anything
      // and keeps the ability to be TOLD everything.
      const { revoked, devices, hosts } = this.core.revokeClient(id);
      if (revoked || devices) {
        await this.#saveClients();
        await this.#saveDevices();
      }
      // The person's last credential takes their temporary hosts with it
      // (core.js, #forgetPerson), and a revoked host with a live socket is
      // still in the fleet until something closes it.
      this.#closeRevoked(hosts);
      return json(
        {
          ok: revoked,
          text: revoked
            ? `Revoked${devices ? `, and stopped ${devices} push registration${devices === 1 ? '' : 's'}` : ''}.`
            : 'No such client, or already revoked.',
        },
        revoked ? 200 : 404,
      );
    }

    // THE PROVIDER CALLBACKS, reached with no fleet credential (worker.js
    // forwards them above the gate) and therefore finishing nothing. Each
    // answers a page that hands the code and state to whatever opened the
    // provider's page and holds a credential — the app, or `/me` on this
    // origin — which finishes below with POST /api/oauth/finish. They used to
    // exchange and link here on the state alone, and a forwarded authorize
    // link delivered one person's token to whoever started the flow.
    //
    // HTML, not JSON: the thing reading these is a browser somebody was sent
    // to, and a raw object on screen is how a working flow looks broken.
    // No referrer, because the address carries the code.
    if (url.pathname === '/oauth/github/callback') {
      const result = this.core.githubCallback({
        code: url.searchParams.get('code'),
        state: url.searchParams.get('state'),
        // The installation half of the flow, which arrives with no state.
        setupAction: url.searchParams.get('setup_action'),
      });
      return callbackResponse(result);
    }
    // THE SAME FOR THE OAUTH RELAY, back with the token sealed to this
    // coordinator's key (src/fleet/relay/relay.js): handed on, not opened.
    if (url.pathname === '/oauth/github/relayed') {
      const result = this.core.relayedGithubCallback({
        state: url.searchParams.get('state'),
        sealed: url.searchParams.get('sealed'),
        error: url.searchParams.get('error'),
      });
      return callbackResponse(result);
    }
    if (url.pathname === '/oauth/cloudflare/callback') {
      const result = this.core.cloudflareCallback({
        code: url.searchParams.get('code'),
        state: url.searchParams.get('state'),
      });
      return callbackResponse({ ...result, provider: 'cloudflare' });
    }

    // FINISHING A PROVIDER SIGN-IN, behind the credential gate: the code the
    // callback handed back, from the app or `/me`, with that client's own
    // credential. The coordinator finishes only for the person who started
    // the flow — the verified email must match the one the state was minted
    // for — so a forwarded link ends with nothing stored.
    if (url.pathname === '/api/oauth/finish' && request.method === 'POST') {
      const body = await readJson(request);
      const r = await this.core.finishAuthorization({
        provider: body?.provider,
        code: body?.code,
        state: body?.state,
        sealed: body?.sealed,
        origin: this.#origin(url),
        requester: requesterFor(client),
        delegation: body?.delegation,
      });
      return json(r, r.ok ? 200 : 400);
    }

    // WHAT A PERSON SIGNED FOR THE FLEET TO DO IN THEIR NAME (delegations.js):
    // listed for their app, kept, and withdrawn. Withdrawing here stops this
    // coordinator carrying it; a box stops taking it when the minter lists it
    // as revoked, which the phone asks for itself.
    //
    // `?pairs=1` FROM A PHONE THAT REVOKES BOTH FORMS of a grant made both
    // ways: listed as one row with `twin`, and withdrawn together. Without
    // it, each form is its own row and is withdrawn by itself, which is all
    // an app from before pairs can revoke at the minter.
    if (url.pathname === '/api/delegations' && request.method === 'GET') {
      return json({ ok: true, delegations: this.core.delegationsFor(requesterFor(client), { pairs: url.searchParams.get('pairs') === '1' }) });
    }
    if (url.pathname === '/api/delegations' && request.method === 'POST') {
      const email = requesterFor(client)?.email;
      if (!email) return json({ ok: false, error: { code: 'not_signed_in' }, text: 'A delegation is a person’s, so this needs a signed-in identity.' }, 400);
      const body = await readJson(request);
      const r = this.core.keepDelegation(String(email), body?.delegation);
      return json(r, r.ok ? 200 : 400);
    }
    if (url.pathname.startsWith('/api/delegations/') && request.method === 'DELETE') {
      const r = this.core.dropDelegation(requesterFor(client), decodeURIComponent(url.pathname.slice('/api/delegations/'.length)), { pairs: url.searchParams.get('pairs') === '1' });
      return json(r, r.ok ? 200 : 404);
    }

    if (url.pathname === '/api/hosts' && request.method === 'GET') {
      // WHO IS ASKING. This returned every host's health blob verbatim —
      // every session's name, title, working directory, owner and live prompt
      // — to any member, while the visibility filter on `list` was being
      // enforced one route over.
      return json({ ok: true, ...this.core.snapshot(requesterFor(client)) });
    }

    if (url.pathname === '/api/events' && request.method === 'GET') {
      // What a phone asks for when it opens, having been asleep while things
      // happened. Push wakes it; this tells it what it missed.
      return json({ ok: true, events: this.core.recentEvents(requesterFor(client)) });
    }

    if (url.pathname === '/api/devices' && request.method === 'POST') {
      const body = await readJson(request);
      const r = await this.core.registerDevice({
        platform: String(body?.platform || ''),
        token: String(body?.token || ''),
        // The credential this registration belongs to, so revoking a phone can
        // stop the fleet talking to it. The Node coordinator does the same.
        clientId: client?.id,
        // Who is asking, for the ownership rule testPush and unregisterDevice
        // already ask with the same object.
        requester: client,
        actor: client?.email || (body?.actor ? String(body.actor) : undefined),
        // The phone's public key. Validated during registration rather than at
        // send time: a key that cannot be imported is a registration that fails
        // on every notification forever.
        pushKey: body?.pushKey ? String(body.pushKey) : undefined,
      });
      if (r.ok) await this.#saveDevices();
      // 507 for a full store, not 400 — see the Node coordinator's copy.
      return json(r, r.ok ? 200 : r.code === 'not_yours' ? 403 : r.code === 'devices_full' ? 507 : 400);
    }

    // A notification a person asked for, so they can find out whether push
    // works before they need it to.
    // `client` rides along on both: a device is somebody's phone, and the
    // destructive-route guard above never named devices (#351). The ownership
    // rule is core.deviceReachableBy, the same one the Node coordinator asks.
    if (url.pathname === '/api/devices/test' && request.method === 'POST') {
      const body = await readJson(request);
      // A REGISTRATION WAITING ON AN INVITE IS TRIED FIRST, and the answer
      // says how it went: a person testing push on a coordinator that sends
      // through the relay is asking whether it is registered, and its last
      // refusal is the answer when it is not (registrar.js).
      if (this.registrar) await this.registrar.attempt('test');
      const r = await this.core.testPush(body?.token ? String(body.token) : undefined, client);
      if (!r.ok && r.error?.code === 'not_delivered') await this.#saveDevices();
      const pushRelay = this.registrar ? await this.registrar.status() : null;
      return json(pushRelay ? { ...r, pushRelay } : r, r.ok ? 200 : 400);
    }

    if (url.pathname === '/api/devices' && request.method === 'DELETE') {
      const body = await readJson(request);
      const r = this.core.unregisterDevice(String(body?.token || ''), client);
      if (r.ok) await this.#saveDevices();
      return json({ ...r, text: deviceText(r) }, deviceStatus(r));
    }

    if (url.pathname === '/api/intent' && request.method === 'POST') {
      const body = await readJson(request);
      if (!body || typeof body.verb !== 'string') {
        return json({ ok: false, error: { code: 'bad_request' }, text: 'send {verb, params}' }, 400);
      }
      // ABSENT IS NOT MALFORMED, and this coerced both to `{}`.
      //
      // `params: null` and a missing `params` mean "this verb takes none",
      // which is ordinary and correct. A STRING, a number or a boolean is a
      // caller who built the request wrongly — and silently substituting `{}`
      // ran the verb with NO parameters instead of saying so. On `status` that
      // is merely confusing; on `start` it means a session begins under a
      // generated name in the default mode, and the caller believes they asked
      // for something else.
      //
      // Found while probing for #313 rather than from a report, which is the
      // shape of it: the request succeeds, so nobody files anything.
      //
      // An ARRAY already reached checkParams and was refused there — arrays are
      // `typeof 'object'` — so this closes the gap the type check left open
      // rather than adding a new rule.
      if (body.params !== undefined && body.params !== null
        && (typeof body.params !== 'object' || Array.isArray(body.params))) {
        return json({ ok: false, error: { code: 'bad_params' }, text: 'params must be a JSON object' }, 400);
      }
      const reply = await this.core.dispatch({
          verb: body.verb,
          params: body.params ?? {},
          // The client's own identity wins over anything the request claims:
          // an actor a caller can choose is a label, not an attribution.
          actor: client?.email || (typeof body.actor === 'string' ? body.actor : undefined),
          // WHERE IT CAME FROM, for one sentence only: the phones send
          // `actor: "app:ios"` or `"app:android"`, which the line above
          // rightly discards as an attribution, and an MCP client and the
          // browser page send no actor. A refusal for want of a signature
          // tells a phone how a phone comes to sign, and an MCP client where
          // to allow a delegation, or where to do the one thing no delegation
          // covers (core.js remedyFor). Claiming it gains nothing: it changes
          // a sentence, never what is sent or refused.
          fromApp: typeof body.actor === 'string' && body.actor.startsWith('app:'),
          // A caller-supplied idempotency key is honoured, so a phone that
          // retries a `start` gets the original outcome rather than a second
          // session.
          id: typeof body.id === 'string' ? body.id : undefined,
          // A DEVICE'S SIGNATURE over this intent, and the time it signed, carried
          // to the box unchanged (docs/signed-intents.md). Nothing here checks it:
          // the box does, against keys this Worker never hands out.
          // And the fleet it says it signed for (protocol 27), which `send`
          // compares with this fleet's own before it carries the signature.
          ...(typeof body.sig === 'string' && typeof body.kid === 'string' && Number.isSafeInteger(body.issuedAt)
            ? { sig: body.sig, kid: body.kid, issuedAt: body.issuedAt, ...(typeof body.fleet === 'string' ? { signedFleet: body.fleet } : {}) }
            : {}),
          // Which host, when the person picked one in the app. A placement
          // preference, never an intent parameter — see scheduler.js.
          preferHost: typeof body.host === 'string' ? body.host : undefined,
          // Placement, like `host` — see the comment in scheduler.js on why a tag
          // cannot be an intent parameter.
          preferLabels: body.tag ?? body.labels ?? null,
          // The VERIFIED caller, for visibility. Never null here: the gate above
          // refused a request with no client, and null would see everything.
          requester: requesterFor(client),
          // Which phone, from its credential: a relay through a phone may be
          // named only by the phone carrying it (relays.js).
          device: client?.id ?? null,
          // `provision` only: a session to start on the runner once it joins.
          // Beside the params like `host`, because the box that dispatches the
          // run never sees it — the coordinator holds it with the ticket.
          startAfter: body.start && typeof body.start === 'object' && !Array.isArray(body.start) ? body.start : null,
          // What the phone signed for a request it cannot sign itself: one the
          // fleet places, or that start held for a runner (delegations.js).
          // Only from a signed-in person, whose own it must be.
          ...(client?.email && body.delegation && typeof body.delegation === 'object' ? { delegation: body.delegation } : {}),
        });
      // A `connect` reply carries the host's catalogue, which offers the paste
      // route because a host knows nothing about an OAuth client — correctly,
      // the client id and secret belong to the deployment rather than to any
      // machine. The coordinator is the only part that can improve on that, so
      // it rewrites the entries it can and leaves the rest alone.
      //
      // ONLY FOR A CLIENT THAT SAYS IT CAN FINISH ONE (`oauthFinish`), which
      // is a screen about to offer Connect. See offerOauth.
      return json(
        body.verb === 'connect' && body.oauthFinish === true
          ? this.core.offerOauth(
              reply,
              typeof body.host === 'string' ? body.host : (reply?.hostId ?? ''),
              client?.email ?? null,
              this.#origin(url),
            )
          : reply,
      );
    }

    // Shortcut-friendly shorthand: GET /api/<verb>/<name>. §7 wants flat JSON
    // and one round trip, because the caller is as often a spoken phrase routed
    // through "Get Contents of URL" as it is an app.
    const shorthand = url.pathname.match(
      /^\/api\/(list|status|peek|resume|stop|start|health)(?:\/([A-Za-z0-9][A-Za-z0-9_-]{0,39}))?$/,
    );
    if (shorthand) {
      const [, verb, name] = shorthand;
      /** @type {Record<string, any>} */
      const params = name ? { name } : {};
      const choice = url.searchParams.get('choice');
      if (verb === 'resume' && choice) params.choice = choice;
      // THE SHORTHAND IS NOT A BACK DOOR, and this copy was the worse of the
      // two: it omitted `requester` (so the ownership check had nothing to
      // check against, and `stop`/`resume`/`peek` reached any member's session
      // by name) AND it took the actor straight from the query string rather
      // than preferring the verified client, so the attribution it recorded
      // was whatever the caller typed.
      return json(
        await this.core.dispatch({
          verb,
          params,
          actor: client?.email || url.searchParams.get('actor') || undefined,
          requester: requesterFor(client),
        }),
      );
    }

    return json({ ok: false, error: { code: 'not_found' } }, 404);
  }

  /** @param {Request} request @param {URL} url @param {'legacy'|'canonical'|null} [via] */
  async #acceptHost(request, url, via = null) {
    if (request.headers.get('upgrade') !== 'websocket') {
      return new Response('expected a websocket upgrade', { status: 426 });
    }
    const hostId = url.searchParams.get('hostId') || '';
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(hostId)) {
      return new Response('hostId missing or malformed', { status: 400 });
    }

    // THE HANDSHAKE. A host proves it holds the enrolled private key by
    // signing a nonce this coordinator issued moments ago, and the signature
    // arrives in a header on the upgrade request.
    //
    // Nothing reusable crosses the wire. The old arrangement sent a shared
    // bearer token on every connection, so anything that saw one connection
    // could open its own — and every host sent the same one, so seeing any
    // host's connection was as good as seeing all of them.
    //
    // The reason is in the response body rather than a bare 401, because the
    // party reading it is a machine whose operator will be reading its journal:
    // "not enrolled", "revoked" and "signature does not match" send them to
    // three different actions.
    const proof = request.headers.get('x-fleet-proof') || '';
    const nonce = request.headers.get('x-fleet-nonce') || '';
    const outcome = await this.core.hostIds.prove(hostId, proof, nonce);
    if (!outcome.ok) {
      this.core.recordRefusal(hostId, outcome.reason);
      // In the reason phrase as well as the body. A refused upgrade is read out
      // of a journal on the box, and some clients only surface the status line
      // — a bare "401 Unauthorized" throws away the one sentence that says
      // which of three completely different problems this is.
      return new Response(outcome.reason, { status: 401, statusText: outcome.reason.replace(/[^\x20-\x7e]/g, ' ') });
    }
    await this.#saveHosts();
    // Which address it connected by, since the legacy fleet's move: what
    // GET /api/moving lists, and what `relocate` reads to say it already moved.
    this.#noteSeen('host', hostId, via);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // Hibernatable, and tagged with the host id so the socket can be matched
    // back to its host after this object has been evicted and rebuilt.
    this.state.acceptWebSocket(server, [hostId]);
    server.serializeAttachment?.({ hostId });

    // Retire the connection this one replaces. A sidecar that reconnects —
    // after a network blip, a restart, an outage — arrives while its old
    // socket may still look open from this side. Leaving both means two
    // sockets race to be "the" connection, and the close of the loser used to
    // clobber the winner's registration.
    const previous = this.sockets.get(hostId);
    if (previous && previous !== server) {
      try { previous.close(1012, 'superseded'); } catch { /* already gone */ }
    }
    this.sockets.set(hostId, server);

    this.core.hostConnected(hostId, (msg) => server.send(JSON.stringify(msg)));
    await this.state.storage.setAlarm(Date.now() + ALARM_MS);

    return new Response(null, { status: 101, webSocket: client });
  }

  /** @param {WebSocket} socket @param {string|ArrayBuffer} message */
  async webSocketMessage(socket, message) {
    const hostId = this.#hostIdOf(socket);
    // LOGGED, because for one whole outage this handler was invisible: a
    // health frame that registered logged nothing, a frame dropped for a
    // missing tag logged nothing, and a reply that resolved logged nothing —
    // so a tail full of "Ok" could not say whether host frames were arriving
    // at all. One line per frame, and hosts send one health frame per 15s, so
    // the cost is four log lines a minute per fleet.
    console.log(`fleet: frame from ${hostId || 'UNTAGGED-SOCKET'}: ${String(message).slice(0, 80)}`);
    if (!hostId) return;
    // A SOCKET THAT OUTLIVED A SUSPENSION OR A DELETION is closed when it
    // next speaks: both closed every socket, and this is the one that was
    // mid-close or came back from hibernation.
    if (this.lifecycle.suspended || /** @type {any} */ (this.tenant)?.status === 'deleted') {
      try {
        socket.close(this.lifecycle.suspended ? 1013 : 1000, this.lifecycle.suspended ? 'this fleet is suspended' : 'this fleet was deleted');
      } catch {
        // already gone
      }
      return;
    }
    // WEIGHED BEFORE IT IS PARSED (HOST_FRAME_MAX says why each number). A
    // string by its length, which for the ASCII JSON a sidecar writes is its
    // bytes and is never more than them. Dropped with a line, not closed: a
    // box whose honest report outgrew the bound goes stale and says why here,
    // rather than reconnecting into the same refusal every fifteen seconds.
    const weight = typeof message === 'string' ? message.length : message.byteLength;
    if (weight > HOST_FRAME_MAX) {
      console.warn(`fleet: ${hostId} sent a ${weight}-byte frame, over the ${HOST_FRAME_MAX} this coordinator reads; dropped`);
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(typeof message === 'string' ? message : new TextDecoder().decode(message));
    } catch {
      console.warn(`fleet: ${hostId} sent a non-JSON frame`);
      return;
    }
    if (parsed?.kind === 'health' && weight > HEALTH_FRAME_MAX) {
      console.warn(`fleet: ${hostId} sent a ${weight}-byte health frame, over the ${HEALTH_FRAME_MAX} this coordinator keeps; dropped`);
      return;
    }
    await this.core.onHostMessage(hostId, parsed);
    // A push that reported dead tokens is the only chance to drop them; the
    // provider will not tell us again. But it is bookkeeping: a throw escaping
    // webSocketMessage resets the socket that delivered a perfectly good
    // message, so the host pays for our storage problem.
    try {
      await this.#saveDevices();
    } catch (e) {
      console.warn(`fleet: could not persist devices: ${e?.message || e}`);
    }
  }

  /** @param {WebSocket} socket @param {number} code @param {string} reason */
  async webSocketClose(socket, code, reason) {
    this.#socketGone(socket, `socket closed: ${code}${reason ? ` ${reason}` : ''}`);
  }

  /** @param {WebSocket} socket @param {any} error */
  async webSocketError(socket, error) {
    this.#socketGone(socket, `socket error: ${error?.message ?? error}`);
  }

  /**
   * A socket ended. That is only news about the HOST if it was the host's
   * current socket — the close of a superseded connection arriving after its
   * replacement used to mark a freshly-connected host offline, which is how a
   * fleet looks connected in every log while routing to nobody.
   *
   * @param {WebSocket} socket @param {string} why
   */
  #socketGone(socket, why) {
    const hostId = this.#hostIdOf(socket);
    if (!hostId) return;
    if (this.sockets.get(hostId) !== socket) return; // a corpse, not the connection
    this.sockets.delete(hostId);
    this.core.hostDisconnected(hostId, why);
  }

  /**
   * The member rows that changed, written and deleted one key each. Storage
   * that cannot delete (a test's) keeps a removed member's row, which the
   * next restore reads back; the real one always can.
   */
  async #writeMembers() {
    const { put, del } = this.core.org.takeChanges();
    await Promise.all([
      ...Object.entries(put).map(([key, member]) => this.state.storage.put(key, member)),
      ...del.map((key) => this.state.storage.delete?.(key)),
    ]);
  }

  /**
   * The task rows that changed, one key each, and the counter when a task
   * was made. As #writeMembers.
   */
  async #writeTasks() {
    const { put, del, seq } = this.core.tasks.takeChanges();
    await Promise.all([
      ...Object.entries(put).map(([key, task]) => this.state.storage.put(key, task)),
      ...del.map((key) => this.state.storage.delete?.(key)),
      ...(seq === null ? [] : [this.state.storage.put('taskSeq', seq)]),
    ]);
  }

  /** The MCP task rows that changed, one key each. As #writeMembers. */
  async #writeMcpTasks() {
    const { put, del } = this.core.mcpTasks.takeChanges();
    await Promise.all([
      ...Object.entries(put).map(([key, rec]) => this.state.storage.put(key, rec)),
      ...del.map((key) => this.state.storage.delete?.(key)),
    ]);
  }

  /** The budget rows that changed, each its own value, and the setting and the counter when they did. */
  async #writeBudgets() {
    const { put, del, settings, seq } = this.core.budgets.takeChanges();
    await Promise.all([
      ...Object.entries(put).map(([key, row]) => this.state.storage.put(key, row)),
      ...del.map((key) => this.state.storage.delete?.(key)),
      ...(settings === null ? [] : [this.state.storage.put('budgetSettings', settings)]),
      ...(seq === null ? [] : [this.state.storage.put('approvalSeq', seq)]),
    ]);
  }

  /** The custody rows that changed, one key a member, and when the list did. As #writeMembers. */
  async #writeCustody() {
    const { put, del, at } = this.core.custody.takeChanges();
    await Promise.all([
      ...Object.entries(put).map(([key, may]) => this.state.storage.put(key, may)),
      ...del.map((key) => this.state.storage.delete?.(key)),
      ...(at === null ? [] : [this.state.storage.put('custodyAt', at)]),
    ]);
  }

  /**
   * Hosts push their own health, so this is a backstop rather than the
   * mechanism: every thirty seconds while any socket is open it asks anything
   * that has gone quiet, and every fifteen minutes with none open it still
   * retires stranded machines and asks after the kept Claude sign-ins. A DO
   * alarm is far too coarse to poll on.
   */
  async alarm() {
    // A DELETED FLEET'S OBJECT HAS ONLY ITS PURGE LEFT TO FINISH: the rows
    // beside the tombstone, the minter and the directory, whichever the
    // tombstone says are still owed (#finishPurge). Its tombstone is read
    // first, since the alarm may wake an object nothing asked yet.
    if (this.tenant === undefined) this.#adopt((await this.state.storage.get(TENANT_SELF)) ?? null);
    if (/** @type {any} */ (this.tenant)?.status === 'deleted') return this.#finishPurge();
    // Temporary machines a deploy or an eviction dropped without a close
    // (core.js retireStranded): first, and on every pass. Its clock of when
    // each went missing lives in memory, so in a fleet with no socket left an
    // object evicted between the slow passes starts it again, and a runner
    // stranded there is retired once some host connects, as before.
    this.core.retireStranded();
    const sockets = this.state.getWebSockets();
    if (!sockets.length) {
      // NO HOST IS NOT NOTHING TO CHECK. Returning here stopped the alarm, so
      // a fleet whose last box had gone quiet never asked after its kept
      // Claude sign-ins again (core.js, checkClaudeSignIns), and a person
      // whose sign-in Anthropic ended was not told until a box connected.
      // The health pings need a socket; the check does not, and keeps its
      // own slower clock, which is what arms the next pass. A connecting box
      // arms the fast one again.
      await this.state.storage.setAlarm(Date.now() + CLAUDE_CHECK_MS);
      await this.#checkClaude();
      await this.registrar?.attempt('alarm');
      await this.#remindMoving();
      await this.#operatorExpiry();
      await this.#deletionDue();
      return;
    }
    for (const host of this.core.registry.schedulable()) {
      // Only the ones we have not heard from recently; a healthy host is
      // already telling us.
      const age = Date.now() - (host.healthAt ?? 0);
      if (age > ALARM_MS) void this.core.send(host, { verb: 'health' }, 10_000).catch(() => {});
    }
    await this.state.storage.setAlarm(Date.now() + ALARM_MS);
    // EACH KEPT CLAUDE SIGN-IN asked after, and its person told when
    // Anthropic has ended it (core.js, checkClaudeSignIns): every fifteen
    // minutes of these thirty-second passes, after the next is armed so a slow
    // minter cannot stop the health pings.
    await this.#checkClaude();
    // A RELAY REGISTRATION WAITING ON ITS INVITE, when the row says it is
    // due, however often this runs: ten minutes after a refusal and longer
    // after each, up to an hour (registrar.js, `due`).
    await this.registrar?.attempt('alarm');
    // WHAT STILL USES THE OLD ADDRESS, told to the admins once a week from
    // two weeks before it retires (#remindMoving); after the next alarm is
    // armed, so it cannot hold up the health pings.
    await this.#remindMoving();
    // A DELETION SCHEDULED: the admins told once a day, and the fleet
    // deleted when its day comes (#deletionDue). Last, after everything else,
    // and after a grant that ran out is written down and told.
    await this.#operatorExpiry();
    await this.#deletionDue();
  }

  /**
   * `GET /.well-known/push-apn-relay`, this coordinator's relay key, and
   * `GET /.well-known/push-apn-relay/<challenge>`, the answer the relay's
   * domain check reads during registration: exactly the canonical document,
   * never cached. 404 when this coordinator does not send through the relay
   * over HTTPS, and for any challenge but the current one.
   *
   * @param {Request} request @param {URL} url
   */
  async #relayPage(request, url) {
    const headers = { 'content-type': 'application/json', 'cache-control': 'no-store' };
    if (request.method !== 'GET') {
      return new Response(JSON.stringify({ ok: false, error: { code: 'method_not_allowed' }, text: 'This page answers GET.' }), { status: 405, headers: { ...headers, allow: 'GET' } });
    }
    const challenge = url.pathname.split('/')[3];
    const body = !this.registrar ? null : challenge ? await this.registrar.answerChallenge(challenge) : await this.registrar.publicDocument();
    if (body === null) {
      return new Response(JSON.stringify({ ok: false, error: { code: 'not_found' }, text: challenge ? 'Not a challenge this coordinator is answering.' : 'This coordinator does not send through push-apn-relay over HTTPS.' }), { status: 404, headers });
    }
    return new Response(body, { status: 200, headers });
  }

  /**
   * THE ONE PLACE THIS WORKER SPENDS ON A MODEL. Every wall is in front of it
   * (core.js #onHostDecide for a pane, #pick for routing a task); this is the
   * call and nothing else: the model id a constant, the request built by one
   * of two pure functions (decideRequest, routeQuestion), never an `images`
   * field, no retry. test/worker-ai-sites.test.js fails on a second reader
   * of the binding anywhere in the Worker.
   *
   * @param {{ model: string, state: string, questions: Record<string, any> }} request
   *   masked pane text already through the gate, or a task's title and the
   *   top of its brief already through the same gate
   */
  async #askModel(request) {
    return /** @type {any} */ (this.env.AI).run(DECIDE_MODEL, request);
  }

  /** The Claude check, said in the log when it throws rather than swallowed. */
  async #checkClaude() {
    try {
      await this.core.checkClaudeSignIns();
    } catch (e) {
      console.warn(`fleet: could not ask after the Claude sign-ins: ${/** @type {Error} */ (e).message || e}`);
    }
  }

  async #saveHosts() {
    await this.state.storage.put('hostIds', this.core.hostIds.serialise());
  }

  async #saveClients() {
    await this.state.storage.put('clients', this.core.clients.serialise());
    // Beside the clients, because a sign-in is what spends it, and every
    // route that issues a credential calls this.
    if (this.core.firstAdminUsed !== null) await this.state.storage.put('firstAdminUsed', this.core.firstAdminUsed);
    // The operator's recovery admin, spent by the sign-in that used it; and
    // the allowlist that sign-in put its address on (core.js issueClient).
    if (this.core.recoveryAdmin !== this.recoveryAdmin) {
      this.recoveryAdmin = this.core.recoveryAdmin;
      if (this.recoveryAdmin === null) await this.state.storage.delete('recoveryAdmin');
      else await this.state.storage.put('recoveryAdmin', this.recoveryAdmin);
    }
    await this.#saveSettings();
    await this.state.storage.put('runnerTokens', this.core.runnerTokens.serialise());
    // SPENT ONES MUST NOT COME BACK. serialise() drops what has been redeemed
    // or expired, so writing it here is what makes a single-use ticket single
    // use across an eviction as well as within one.
    await this.state.storage.put('runnerTickets', this.core.runnerTickets.serialise());
    await this.state.storage.put('runnerStarts', this.core.serialiseRunnerStarts());
    await this.state.storage.put('mcpClients', this.core.mcpAuthorizations.serialise());
    await this.state.storage.put('spentTokens', this.core.spentTokens.serialise());
  }

  /**
   * The Cloudflare email binding, wrapped so the core never sees one.
   *
   * Absent on a deployment that has not added the binding, which is most of
   * them and is not an error — see sendInvite. `from` must be an address on a
   * domain this account controls; Cloudflare refuses anything else, and that
   * refusal reaches the person inviting rather than a log.
   */
  #mailer() {
    const binding = /** @type {any} */ (this.env).EMAIL;
    const from = this.env.FLEETWRIGHT_INVITE_FROM || null;
    if (!binding || !from) return { send: null, from };
    return {
      from,
      send: async (/** @type {{to: string, subject: string, text: string}} */ message) => {
        // THE EMAIL SENDING API, not the Email Routing one. The first version
        // of this built a raw MIME document and wrapped it in an `EmailMessage`
        // from `cloudflare:email` — which is how you REPLY to mail a Worker
        // received, and is a different product from sending one to somebody who
        // has never written to you. Sending takes a plain object and does the
        // MIME itself.
        //
        // Dropping that also drops a Node problem it had brought with it:
        // `cloudflare:email` exists only in the Workers runtime, so importing
        // it made this module unloadable under Node, which is where most of
        // this project's tests run.
        //
        // Text only, deliberately. This message is four short paragraphs whose
        // most important line is an email address; HTML would add a rendering
        // surface, an escaping question and nothing a reader gains.
        await binding.send({ to: message.to, from, subject: message.subject, text: message.text });
      },
    };
  }

  /** Close the sockets of hosts just revoked. @param {string[]} hostIds */
  #closeRevoked(hostIds) {
    if (!hostIds.length) return;
    for (const socket of this.state.getWebSockets()) {
      if (!hostIds.includes(/** @type {string} */ (this.#hostIdOf(socket)))) continue;
      try {
        socket.close(1008, 'revoked');
      } catch { /* already gone */ }
    }
  }

  async #saveInvites() {
    await this.state.storage.put('invites', this.core.invites.toJSON());
  }

  async #saveEvents() {
    // Bounded by SERIALISED SIZE, not by count. DO storage refuses values over
    // 128KiB, and a count cap cannot promise a size: 200 events carrying 500
    // chars of text and 500 of url each is ~220KB. The ring fills slowly and
    // crosses the limit weeks after the code shipped, on a box where nothing
    // changed — which is exactly how it presented.
    //
    // (This also wrote slice(-500) while core caps the ring at 200 — a stale
    // copy of an older bound. One number, owned by the serialiser.)
    //
    // HOSTS' NEWS GOES FIRST, oldest first, and no single entry can displace
    // the rest. This halved the oldest half away until it fitted, down to one
    // entry, so one oversized entry was the whole stored ring, and the boxes
    // filling their share of it took the coordinator's own records with them
    // (second Workers audit). An entry past EVENT_MAX_CHARS is not stored at
    // all; nothing the coordinator writes or a host may send comes near it.
    // Measured once per entry, so a fit is one pass rather than a
    // re-serialisation per drop.
    const sized = this.core.events.slice(-200)
      .map((e) => ({ e, chars: JSON.stringify(e).length + 1 }))
      .filter((x) => x.chars <= EVENT_MAX_CHARS);
    let size = 1 + sized.reduce((sum, x) => sum + x.chars, 0);
    const dropped = new Set();
    for (const x of [...sized.filter((x) => hostReported(x.e)), ...sized]) {
      if (size <= 100_000 || sized.length - dropped.size <= 1) break;
      if (dropped.has(x)) continue;
      dropped.add(x);
      size -= x.chars;
    }
    await this.state.storage.put('events', sized.filter((x) => !dropped.has(x)).map((x) => x.e));
  }

  async #saveEnrollment() {
    await this.state.storage.put('enrollment', this.core.enrollment.serialise());
  }

  async #saveJoinTokens() {
    await this.state.storage.put('joinTokens', this.core.joinTokens.serialise());
  }

  async #saveDevices() {
    await this.state.storage.put('devices', [...this.core.devices.values()]);
  }
}

/**
 * The routes below the object's credential gate that take no client, because
 * their own proof is the whole of their authority (Fleet#fetch says which).
 * Kept beside each other so adding one is a decision somebody sees.
 *
 * @param {string} path @param {string} method
 */
function opensWithoutClient(path, method) {
  if (path === '/api/session') return method === 'POST';
  return path === '/oauth/github/callback' || path === '/oauth/github/relayed' || path === '/oauth/cloudflare/callback';
}

/**
 * The identity an authorisation check is made against.
 *
 * `null` means "no client at all", which the core reads as unfiltered. No
 * route reaches here with one any more: the object's credential gate refuses
 * a request with no client first (opensWithoutClient). It was the break-glass
 * token's, until that went.
 * Every route must still pass this rather than omitting it: a missing
 * requester reads as "do not filter", so forgetting it is the fail-OPEN
 * direction.
 *
 * @param {{ email?: string|null, admin?: boolean }|null|undefined} client
 */
function requesterFor(client) {
  return client ? { email: client.email ?? null, admin: Boolean(client.admin) } : null;
}

/**
 * A provider callback's page. `no-referrer` because the address carries the
 * code the page hands back, and never framed (pages.js NOT_FRAMED), because
 * the page hands that code on to whatever opened it.
 * @param {Parameters<typeof callbackPage>[0]} result
 */
function callbackResponse(result) {
  return new Response(callbackPage(result), {
    status: result.ok ? 200 : 400,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', ...NOT_FRAMED },
  });
}

/** @param {unknown} body @param {number} [status] */
function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/** @param {Request} request */
async function readJson(request) {
  try {
    const parsed = await request.json();
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? /** @type {any} */ (parsed) : null;
  } catch {
    return null;
  }
}

/**
 * The body of an MCP or OAuth request.
 *
 * NOT readJson(), and both differences are real bugs otherwise:
 *
 *   A JSON-RPC BATCH IS AN ARRAY, and readJson returns null for one because
 *   every other route here takes an object.
 *
 *   /oauth/token IS FORM-ENCODED. RFC 6749 says so and clients follow it; a
 *   token endpoint that reads only JSON refuses every conforming client at the
 *   last step of a flow the person has already completed.
 *
 * @param {Request} request
 */
async function readMcpBody(request) {
  try {
    if (String(request.headers.get('content-type') || '').includes('application/x-www-form-urlencoded')) {
      return Object.fromEntries(new URLSearchParams(await request.text()));
    }
    return await request.json();
  } catch {
    return null;
  }
}

/** A comma or space separated setting, as a list. */
function split(value) {
  return String(value || '')
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}
