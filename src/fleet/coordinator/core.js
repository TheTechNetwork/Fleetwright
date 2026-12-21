// The coordinator, with no transport in it.
//
// Everything that carries a decision — the host registry, placement, the
// request/reply correlation, device registrations, turning a host event into a
// push — lives here and touches no runtime API. `node:http` + `ws.js` wrap it
// for the Node coordinator; a Durable Object wraps it for Cloudflare.
//
// That split is not tidiness. §4 chose Workers for the phone leg and Node is
// what makes the whole loop testable on one box, so this logic has to run in
// both or one of them becomes a second implementation that drifts.
//
// Nothing in here imports from `node:` — if that stops being true, the Worker
// build breaks, which is the check that keeps it honest.

import { HostRegistry, runsNoSessions, attributed } from './registry.js';
import { ClientRegistry, RUNNER_PREFIX } from './clients.js';
import { Invites } from './invites.js';
import { HostIdentities, actsFor, mayActFor, believedCreator, administers, runsSessionsFor } from './hosts.js';
import { Enrollment, emailOf, PINS_FULL, RUN_AS_NO_INSTALLER, canInstall } from './enrollment.js';
import { JoinTokens, joinInstallCommand, joinCloudConfig } from './join-tokens.js';
import { NAME_RE as SESSION_NAME_RE } from '../../core/names.js';
import { oneLine } from '../../core/text.js';
import { RC_URL_RE } from '../../core/pane.js';
import { place, mayActOn } from './scheduler.js';
import { actorEmail, delegationShape, intentSigningInput, needsSignature, takenOnlySigned, MCP_UNDELEGATED_VERBS, MCP_OWN_GRANT_VERBS, NEVER_DELEGATED_VERBS } from '../protocol/intent-signature.js';
import { Delegations } from './delegations.js';
import { OrgSpawning } from './org-spawning.js';
import { SPAWN_PROTOCOL, SPAWN_MAX_DEPTH, TREE_ID_RE, childEngines, spawnSettingFor } from '../protocol/spawn.js';
import { CHECKPOINT_PROTOCOL, CHECKPOINT_WHY, CHECKPOINT_HOST_WHY, checkpointProblem, checkpointHost } from '../protocol/checkpoint.js';
import { RELOCATE_WORDS } from './moving.js';
import { VERBS, PROTOCOL_VERSION, PROTOCOL_MIN, SIG_RE, KID_RE, FLEET_PROTOCOL, RELOCATE_PROTOCOL, SEND_PROTOCOL, MESSAGE_ID_PROTOCOL, buildIntent, isMutating, checkParams, REPO_RE, JWT_RE, LINK_ROLES, XOSETUP_JOB_RE, IMAGE_REPORT_STEPS, IMAGE_REPORT_TOKEN_RE, IMAGE_REPORT_BYTES_MAX, XOSETUP_STEPS, XOPOLICY_STEPS, XODEPLOY_STEPS, XORECONNECT_STEPS, XOWATCHDOG_STEPS, PVESETUP_STEPS, XOBUILD_DOING, CERT_PIN_RE, SSH_HOST_KEY_RE, XO_UUID_RE, XO_ADDRESS_RE, xoActionArgs, runnerImageProblem, isLargerRunnerImage, PIN_SENTENCES } from '../protocol/intents.js';
import { Relays, RELAY_MAX_BYTES } from './relays.js';
import { Tunnels, TUNNEL_MAX_BYTES, TUNNEL_TTL_MS } from './tunnels.js';
import { Browses, BROWSE_MAX_BYTES, BROWSE_MAX_STREAMS, BROWSE_TTL_MS } from './browse.js';
import { SEAL_KEY_RE } from '../seal.js';
import { fromB64Url } from '../crypto.js';
import { PendingAuthorizations, authorizeUrl, relayAuthorizeUrl, exchangeCode, cloudflareAuthorizeUrl, exchangeCloudflareCode, connectedText, arrivedState, deviceReturnUrl, signerReturnUrl, handBack, normaliseOrigin } from './oauth.js';
import { checkPublicKey, openWith } from '../push-crypto.js';
import { PROMPT_CATEGORY } from '../push.js';
import { Authorizations } from '../../mcp/oauth.js';
import { McpTasks, MCP_TASK_KINDS, MESSAGE_ID_RE, NO_SUCH_MCP_TASK, runOutcome, delegateOutcome, describeStillness, goneWords, howLong, pollIntervalOf } from './mcp-tasks.js';
import { buildConfigFrame } from '../protocol/config-frame.js';
import { HEARTBEAT_PONG } from '../protocol/heartbeat.js';
import { RunnerTickets, randomHex, hashSecret, constantTimeEqual, TICKETS_FULL } from './runner-tickets.js';
import { RunnerRepos } from './runner-repos.js';
import { LinkedRepos } from './linked-repos.js';
import { OrgMembers } from './org-members.js';
import { MEMBER_ID_RE, MEMBER_ACCOUNT_DOMAIN, composeFirstMessage } from '../protocol/members.js';
import { OrgTasks } from './org-tasks.js';
import { OrgRouting } from './org-routing.js';
import { OrgBudgets } from './org-budgets.js';
import { OrgCustody } from './org-custody.js';
import { approvalNeeded, approvalWords, spendWords, overBudget, uncounted, dollars, withoutFigures, refusedWithoutFigures, startDigest, toldWords, withTold, UNANSWERED_SKEW_MS } from '../protocol/budgets.js';
import { manages } from '../protocol/members.js';
import { modeFor, decide as decideRoute, candidatesFor, routeWords, routeQuestion, readRouteAnswer, MAX_MODEL_CHOICES } from '../protocol/routing.js';
import { GATE_PATTERNS } from '../../core/mask-pane.js';
import { TASK_ID_RE, TASK_STATES, MAX_RESULT, lockTask, startFor, wordsFor, composeTaskMessage, firstBytes } from '../protocol/tasks.js';
import { ENGINES, API_PROVIDERS, SIGNIN_ENGINES, SIGNIN_OUTCOMES, DEFAULT_ENGINE, providerOf, anyPaid, cleanTurn, decodeEngines, encodeEngines, enginesOn, enginesWords, isPlainDefault, turnWords } from '../protocol/engines.js';
import { personOwner } from './owner-tag.js';
import { EGRESS_SEEN_PROTOCOL, EGRESS_ALLOW_PROTOCOL, EGRESS_LAN_PROTOCOL, allowSite } from '../protocol/egress.js';
import { LASTING_PROTOCOL, LASTING_TOKEN_HOURS, lastingMachineShape, nestedOf } from '../protocol/lasting.js';
import { runnersCheck } from '../../core/linked-repo-check.js';
import { VmStandby, MAX_READY, PENDING_MS } from './vm-standby.js';
import { RUNNER_WORKFLOWS, DEFAULT_MINUTES as DEFAULT_RUNNER_MINUTES } from '../../core/runners.js';
import { SpentTokens } from './spent-tokens.js';
import { HolderJoins } from './holder-joins.js';
import { DecideLimits, refuseUnlessMasked, DECIDE_TIMEOUT_MS } from './decide.js';
import { FleetSettings } from './fleet-settings.js';
import { readDecideAnswer } from '../../core/decide-questions.js';

/**
 * How long a start waits for a host that has connected and not yet reported
 * (see #firstHealth). A little over the sidecar's 15-second health interval.
 */
const FIRST_HEALTH_WAIT_MS = 20_000;
const DEFAULT_INTENT_TIMEOUT_MS = 320_000;

/** How long a runner has, after enrolling, to report health and be given the
 * session it was asked for. A runner reports within seconds of enrolling; one
 * that has not in half an hour is a job that died, and its session with it. */
const RUNNER_START_TTL_MS = 30 * 60_000;

/** At most one waiting session per live ticket, so the same ceiling as the
 * tickets it came from (runner-tickets.js). Oldest out: a runner that has not
 * reported health while two hundred newer ones did is not coming. */
const MAX_RUNNER_STARTS = 200;
/**
 * Hypervisor setup jobs the coordinator remembers, and for how long. Twenty
 * because each row carries up to four Live Activity tokens of up to 400 hex
 * characters, and the whole store is one Durable Object value: twenty full
 * rows are about 45 KiB of the 128 a value may hold (test/do-key-bounds).
 */
const MAX_SETUPS = 20;
/** The most of a job's sentence the coordinator keeps and pushes. */
export const SETUP_TEXT_MAX = 700;
/**
 * Pins one policy job may ask for, for the machine of its own it makes on the
 * pool. One is the ordinary case; a few cover a clone that failed to boot.
 */
export const MAX_HOLDER_PINS = 3;
/**
 * Report tokens one policy job may ask for, one per machine image it builds.
 * One is the ordinary case; the rest cover a build started over.
 */
export const MAX_IMAGE_REPORTERS = 3;
/**
 * How long a build VM may report with its token: the download, the disk and
 * the install's own 25 minutes, with room for a Raspberry Pi's slow mirror
 * and a pull that crawls. It was an hour, which a slow build could outlive
 * with its last report, the one that decides the build, refused as expired.
 * The job ending takes it back sooner.
 */
const IMAGE_REPORT_TTL_MS = 3 * 60 * 60_000;
/**
 * Reports one token carries: one per step and a retry of each, the session
 * image's pull reported every 15 seconds and the heartbeat saying the last
 * step again every minute, both through an install allowed an hour. It was
 * 24 when only steps were reported, then 140 for the pull alone, which the
 * heartbeat was added on top of without counting it, so a long build spent
 * its allowance just before `done`. `done` and `failed` are not counted
 * against it at all (imageReport): a build that reported too often is still
 * a build that finished, and refusing the one report that decides it turns
 * a good image into a kept VM and a sentence nobody can act on.
 */
export const MAX_IMAGE_REPORTS = 400;
/** The terminal reports, taken past the count, each this many times at most. */
const IMAGE_REPORT_ENDS = 30;
/** The end of the install log a failed build sends back, at most. */
const IMAGE_REPORT_DETAIL = 2000;
/** The name a pool's own machine enrols under: `holder-` and six hex. */
export const HOLDER_ID_RE = /^holder-[0-9a-f]{6}$/;
/** How long a lab asked for is held before the box has reported its machine there. */
const LAB_HOLD_MS = 15 * 60_000;
/** What the policy job names a lab network: `fleetwright-lab-` and its number. */
const isLabName = (/** @type {unknown} */ name) => /^fleetwright-lab-\d+$/.test(String(name || ''));
/** @typedef {{ id: string, name: string, open: boolean, free: boolean }} LabOffer */
const SETUP_TTL_MS = 24 * 60 * 60_000;
/**
 * How long a temporary machine may be missing before it is retired as if it
 * had disconnected: long enough for one that is only reconnecting after a
 * deploy, far shorter than the hours a stranded one sat in the list.
 */
const STRANDED_MS = 10 * 60_000;
/** The states a setup job does not leave. */
const ENDED_SETUP = new Set(['done', 'failed', 'cancelled']);
/** The protocol a machine must speak to be handed a relay through a phone (intents.js, v12). */
const RELAY_PROTOCOL = 12;
/** The protocol a box speaks to read or work a pool's page for a phone away from it (`xolook`, `xoact`). */
const POOL_PAGE_PROTOCOL = 13;
/** The protocol a box speaks to keep its own named secrets from sessions of people who do not administer it (`boxSecrets`, v14). */
const BOX_SECRETS_PROTOCOL = 14;
/** The protocol a box speaks to make a whole Claude sign-in for a vault (`setuptoken` with `kind: login`, v15). */
const VAULT_SIGNIN_PROTOCOL = 15;
/** The protocol a box speaks to carry a VM's console to a phone away from the pool (`tunnel` frames, v17). */
const TUNNEL_PROTOCOL = 17;
/** The protocol a box speaks to carry a web view's connections for a phone (`browse` frames, v18). */
const BROWSE_PROTOCOL = 18;
/** The protocol a box speaks to run a session as a member, on that member's sign-ins (`start.member`, v19). */
const MEMBER_PROTOCOL = 19;
/**
 * The protocol a box must speak to run a session on a task (intents.js, v20).
 * An older one would run it, never say which task it was for and never
 * report a result.
 */
const TASK_PROTOCOL = 20;
/**
 * The protocol a box must speak to be told a member's engines (intents.js,
 * v21). An older one runs Claude Code and nothing else.
 */
const ENGINES_PROTOCOL = 21;
/**
 * The protocol a box must speak to read a delegation that names members
 * (`members` on a grant, protocol/intent-signature.js). The field is in the
 * bytes a phone signs, so a box from before it finds such a grant badly
 * signed, whatever the grant is carried for. It came in with 22 and was not
 * written down as a wire change then (intents.js says so now).
 */
const DELEGATION_MEMBERS_PROTOCOL = 22;
/**
 * The protocol a box must speak to sign an engine in on itself
 * (`enginesignin`, intents.js, v22), to report who is signed in there and to
 * say when an attempt ends.
 */
const ENGINE_SIGNIN_PROTOCOL = 22;
/**
 * The protocol a box must speak to end a runner by cancelling its Actions run
 * (`endrunner`, intents.js, v23). An older one answers `unknown_verb`.
 */
const END_RUNNER_PROTOCOL = 23;
/**
 * The protocol a box must speak to upgrade the packages apt holds back, by
 * the plan a person was shown (`upgrade` with `held`, intents.js, v24). An
 * older one is never handed the parameter: buildIntent drops it, and the box
 * answers with what is waiting and upgrades nothing.
 */
const HELD_UPGRADE_PROTOCOL = 24;
/**
 * The protocol a box must speak for a person's own engines (intents.js,
 * v25): a start carrying `engines`, an engine signed in with no member, the
 * images with engines in them, and `boxengines`. An older one would drop the
 * list and run Claude Code, refuse the rest as `bad_params`, or answer
 * `unknown_verb`; and only from one that speaks it is a person's own
 * sign-in in its health believed.
 */
const OWN_ENGINES_PROTOCOL = 25;
/**
 * How many times a minute one box may ask on its sessions' behalf
 * (`sessionask`, docs/session-trees.md) before it is told to wait (C10).
 */
const SESSION_ASKS_PER_MINUTE = 30;
/** The ops a session may ask its box to put to the fleet, and nothing else. */
const SESSION_ASK_OPS = Object.freeze(['start', 'list', 'peek', 'stop']);
/**
 * What somebody is told who names a runner they cannot end: somebody else's,
 * a name that is not a runner, and one that has gone, in the same words, so
 * asking is not a way to learn which runners exist or whose they are.
 *
 * @param {string} runner
 */
const NO_SUCH_RUNNER = (runner) =>
  `${runner} is not a temporary machine of yours that is still in the fleet, so there is nothing of yours to end.`;
/**
 * How long a task's lock is kept for a start whose box never answered, PAST
 * THE TIME THE START ITSELF IS WAITED FOR (`intentTimeoutMs`). After it the
 * start is taken not to have happened; a session that did start is taken up
 * again the moment the box it was sent to speaks of it (org-tasks.js,
 * onSession).
 *
 * It was five minutes from the lock, and a start is waited for longer than
 * that: the lock went while the box was still being waited on, so a box
 * that answered "started" a few seconds later found a task that was open
 * again, and a second session could be started on the same branch.
 */
const TASK_START_GRACE_MS = 5 * 60_000;
/**
 * How long after a start a box's list of sessions may still be the one from
 * before it, so a lock is not ended by a list that could not hold its session.
 */
const TASK_LIST_GRACE_MS = 2 * 60_000;
/**
 * How long a machine's ticket lives: as long as the fleet waits for a machine
 * kept ready to enrol before it takes it to have failed (vm-standby.js), and
 * not the forty-five minutes a runner's has for a GitHub queue. A machine
 * spends its ticket as it boots; the rest of the window was only time for a
 * copy read off its drive to be spent instead.
 */
const VM_TICKET_TTL_MS = PENDING_MS;
/**
 * How long a probe through a phone may take. Longer than the fan-out's ten
 * seconds: every round trip of the TLS handshake crosses the coordinator twice
 * and the phone's own network, which may be a mobile one.
 */
const RELAY_PROBE_TIMEOUT_MS = 25_000;

/**
 * How many repository tokens one runner may ask for in MINT_WINDOW_MS. A runner
 * holds what it was given for most of an hour, so an honest one asks once per
 * repository; this is the ceiling on a dishonest or looping one, because every
 * ask costs a permanent box a few GitHub calls.
 */
const MAX_MINTS_PER_WINDOW = 30;
const MINT_WINDOW_MS = 10 * 60_000;

/**
 * How often the kept Claude sign-ins are asked after (checkClaudeSignIns). A
 * sign-in ended at 18:19 is told by 18:35, against the hours it took a failed
 * session to say so; the minter refuses to ask more often than ten minutes.
 */
export const CLAUDE_CHECK_MS = 15 * 60_000;

/**
 * How many times one runner may ask for its owner's Claude login in
 * MINT_WINDOW_MS. It asks once, when it joins; a few more is a reconnect or
 * two. Past that it is asking for something other than a login.
 */
const MAX_CLAUDE_PER_WINDOW = 5;
/** Machines remembered as handed a Claude login, oldest first out (vmLoginsGiven). */
const MAX_VM_LOGINS_REMEMBERED = 200;
/** Machines from pools whose last-seen pool is kept, for retiring one its pool no longer has. */
const MAX_VM_SEEN_ON = 500;

/** GitHub sign-ins and renewals one person's devices may finish in MINT_WINDOW_MS. */
const MAX_GITHUB_PER_WINDOW = 20;
/**
 * How long a GitHub code handed to a box is remembered as a box's
 * (#rememberBoxSignIn). GitHub's codes last ten minutes from when it issued
 * them, which is before this hands one on, so the code is dead before it is
 * forgotten.
 */
const BOX_SIGN_IN_TTL_MS = 10 * 60_000;
/**
 * How many it remembers at once, every one of which goes beside each device's
 * sign-in to the minting Worker, which takes as many (minter/github.js,
 * MAX_BOX_CODES). Past it a box's sign-in is refused rather than one
 * forgotten early, because forgetting one is the hole this list closes.
 */
const MAX_BOX_SIGN_INS = 64;
const BOX_SIGN_IN_RE = /^[0-9a-f]{64}$/;
// A person's vault changes: a phone listing, keeping and approving, a few at
// a time. Thirty in ten minutes is a busy afternoon and not a script.
const MAX_VAULT_PER_WINDOW = 30;
// A box asks for its vault every ten minutes and when a token is about to run
// out; twelve in ten minutes is that with room for reconnects.
const MAX_BOX_VAULT_PER_WINDOW = 12;
/** A frame id worth correlating on — the same shape a reply id is held to. */
const FRAME_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;

/**
 * The longest push token this fleet will store, and the most rows it will hold.
 *
 * BOTH NUMBERS EXIST FOR ONE REASON: every device row is serialised into a
 * SINGLE Durable Object value, and DO storage refuses a value over 128KiB. Past
 * that, `#saveDevices` throws, and it keeps throwing — the same failure the
 * event ring already had a post-mortem for, in the third key that never got the
 * same treatment (#351).
 *
 * The token bound was 4096. Real ones are nowhere near it: an APNs token is 64
 * hex characters, an FCM registration token about 180, and a Firebase
 * installation ID shorter than either — so 4096 was room for roughly thirty
 * rows to break every save, from a caller who only needed a credential and a
 * long string. 400 is generous against every token any provider this fleet
 * talks to actually issues, and there are only two. It was 512 until
 * push-apn-relay, which refuses a request with any token over 400 characters
 * whole: a row it could store and the relay would never take is a phone that
 * registers fine and is never told anything.
 *
 * 150 rows at 400 bytes of token plus its metadata stays comfortably inside the
 * limit; `test/push.test.js` pins that arithmetic rather than this sentence.
 * A fleet with 150 phones on it is a large fleet.
 */
const MAX_PUSH_TOKEN = 400;
const MAX_DEVICES = 150;

/**
 * A push token in the one spelling its provider issues, or null for anything
 * that is not one.
 *
 * Rows are keyed by the token and ownership is decided on the key, so two
 * spellings of one delivery address were two rows with two owners. The APNs
 * sender puts the token in a URL path, where `zz/../<token>` loses its dot
 * segments and `<token>#zz` its fragment: both were accepted as new rows, and
 * a member who learned a colleague's token could send that colleague's phone
 * their own notifications past the not_yours check in registerDevice. An APNs
 * token is bytes written as hex, kept in the lower case Fleet.swift writes, so
 * the same bytes in capitals are the same row. FCM's registration tokens and
 * installation IDs are both base64url plus the colon that separates a
 * registration token's parts.
 * Anything else could be a path, a query or a second token, and is refused.
 *
 * @param {string} platform @param {unknown} token
 */
function canonicalPushToken(platform, token) {
  if (typeof token !== 'string' || token.length > MAX_PUSH_TOKEN) return null;
  if (platform === 'ios') return /^[0-9a-fA-F]{64,}$/.test(token) ? token.toLowerCase() : null;
  return /^[A-Za-z0-9_:-]{8,}$/.test(token) ? token : null;
}

/** How often one enrolled host's refused connections reach the ring (recordRefusal). */
export const REFUSAL_EVERY_MS = 10 * 60_000;
/**
 * The most points of a machine's traffic passed on: half an hour of the
 * pool's one-minute samples, with room to spare. A box sending more is not
 * shown a longer history, it is shown none (vmMachinesFor, `net`).
 */
export const MAX_NET_POINTS = 60;

/**
 * WHAT A BOX WATCHING A POOL'S EDGE ROUTERS MAY SAY OF THEM (health
 * `xo[].edges`, src/fleet/host/edge-watch.js), and no more: each router by
 * the name it boots with, and the events it sent, by kind and bounded. A box
 * that says more is not shown more; what does not fit is left out.
 */
export const EDGE_REPORT = Object.freeze({
  name: /^fleetwright-edge(-b)?$/,
  roles: Object.freeze(['master', 'backup', 'init']),
  kinds: Object.freeze(['carp', 'dns', 'dhcp', 'gateway', 'firmware', 'ids', 'system']),
  events: 40,
  text: 240,
  /** The names a router's lists refused most, at most, each a name as DNS allows. */
  topBlocked: 5,
  hostname: /^[a-z0-9](?:[a-z0-9_-]{0,62}\.?)*[a-z0-9]$|^[a-z0-9]$/i,
});

/**
 * @typedef {object} Device
 * @property {string} id            opaque, minted at enrollment
 * @property {'ios'|'android'|'web'} platform
 * @property {string} token         APNs/FCM token
 * @property {string} [actor]       who this device belongs to
 * @property {string} [pushKey]     the phone's public key, when it sent one, so
 *                                  its notifications are sealed to it. Absent
 *                                  is not "no encryption configured" — it is
 *                                  this device falling back to plaintext, and
 *                                  `device.plaintext` is recorded when a row
 *                                  that had one comes back without it.
 * @property {string} [clientId]    the credential this registration belongs to,
 *                                  so revoking a phone stops the fleet talking
 *                                  to it. Optional only for registrations made
 *                                  before it existed.
 * @property {number} registeredAt
 */

/**
 * @typedef {{
 *   address: string, kind: 'xo'|'proxmox'|'sandbox', provider: string|null, own: boolean,
 *   boxes: Array<{ hostId: string, reachable: boolean|null, problem: string|null }>,
 *   pools: string[], version: string|null, supported: boolean|null, fenced: boolean|null,
 *   images: number, machines: number,
 *   holder: { name: string, running: boolean }|false|null,
 *   edge: { running: boolean, blocks: boolean, pair: boolean }|false|null,
 *   lasting?: Array<Record<string, any>>|null, lastingBy?: string|null, lastingWhy?: string|null,
 *   nested?: { state: string|null, why: string|null, node: string|null, vendor: string|null }|null, diskResize?: boolean|null,
 * }} HypervisorRow
 */

/**
 * The hypervisors a box says it holds this person's token for (`xo[]`),
 * believed only from a box that may act for them (hosts.js mayActFor).
 *
 * A health frame is the box's own word, and `owner` in it is whatever the box
 * wrote. Read as written, a box another member enrolled with a pin they minted
 * could claim a member's pool, with `holder: true` to be asked first, and was
 * sent that member's VM ticket, which admits a machine as theirs, while the
 * member's own box was sent nothing. A box the person could not have given
 * the token to is not asked to use it.
 *
 * A `sandbox` entry is believed only when it is a box of the person's own
 * (placeOwn). A box from before this release could report one made at a
 * sandbox provider, which this release does not make: listed, a phone would
 * draw it as a place it can no longer ask for, and placement would send that
 * box a ticket for a machine nothing here supports. So it is left out of
 * every list and every choice that reads a box's places through here. That
 * provider is parked on the branch claude/intelligent-cori-0sfasc-e2b-later.
 *
 * @param {any} host @param {string} email
 * @returns {NonNullable<import('./registry.js').HostHealth['xo']>}
 */
function xoFor(host, email) {
  if (!Array.isArray(host?.health?.xo) || !mayActFor(host, email)) return [];
  return host.health.xo.filter((/** @type {any} */ e) => String(e?.owner || '').toLowerCase() === email && (placeKind(e) !== 'sandbox' || placeOwn(e)));
}

/**
 * Whether a box says it is the pool's own machine for one of this person's
 * pools (`xo[].holder`). It decides only the order boxes are asked in, among
 * boxes that may act for the person (xoFor), so a box that claims it wrongly
 * gains nothing it did not have.
 *
 * @param {any} host @param {string} email
 */
function holds(host, email) {
  return xoFor(host, email).some((/** @type {any} */ e) => e?.holder === true);
}

/**
 * The pool a pool's own machine holds, as `holds` on its snapshot row, for
 * the person whose pool it is: the address of the entry in its health it
 * marks `holder`, seen as xoFor lets that person see it. The phone that holds
 * that pool's token is theirs, and its page for the machine offers Make it
 * again for the pool there, which replaces the machine with one born from
 * the newest build (docs/hypervisors.md, "Make it again"). Asked for:
 * "Holder should also allow to rebuild from that page".
 *
 * Nothing for anybody else, for a request with nobody named, and for a
 * holder that has not reported yet, which is cannot tell, not no (C-5): the
 * page then offers nothing. Deciding only what a page offers: the job it
 * opens takes the person's own admin sign-in, as a policy change always has.
 *
 * AND WHAT KIND OF PLACE IT IS (`holdsKind`, placeKind: `xo` or `proxmox`),
 * so the row can say which hypervisor the machine holds and not only that it
 * holds one. Two of them on one owner's Machines list, one for Xen
 * Orchestra and one for a Proxmox VE cluster, both said "Manages this pool",
 * and the owner asked "Which holder is for which hypervisor?". The kind is
 * the holder's own entry's, the same entry the address comes from, so the
 * two cannot disagree; an entry that names no kind is Xen Orchestra's, as
 * every entry was before Proxmox.
 *
 * @param {any} entry  the host's registry entry
 * @param {{ email?: string|null, admin?: boolean }|null} requester
 */
function holdsFor(entry, requester) {
  const email = typeof requester?.email === 'string' && requester.email ? requester.email.toLowerCase() : null;
  if (!email) return {};
  const mine = xoFor(entry, email).find((/** @type {any} */ e) => e?.holder === true && typeof e.address === 'string' && e.address);
  return mine ? { holds: mine.address, holdsKind: placeKind(mine) } : {};
}

/**
 * A report that can say whose each session is: the hub answered, and listed
 * them. A sidecar whose hub is down reports `sessions: null`, which is "cannot
 * tell", never "none" (C-5), so a hand-back is never paid from one (#handBack).
 *
 * @param {any} health
 */
function listsSessions(health) {
  return Boolean(health) && health.hub?.reachable !== false && Array.isArray(health.sessions);
}

/**
 * The same repository, apart from letter case, which GitHub ignores and
 * corrects. @param {unknown} answered @param {unknown} asked
 */
function sameRepo(answered, asked) {
  return typeof answered === 'string' && answered.toLowerCase() === String(asked ?? '').toLowerCase();
}

/**
 * Which GitHub account a runner's job token says started the job, read
 * without checking GitHub's signature, and empty when it cannot be read. Only
 * ever compared against an account already recorded, to decide whether to ask
 * the minting Worker at all; the Worker checks the signature, and mints for
 * the account in this same token or for nobody.
 * @param {string} job
 */
function jobActorId(job) {
  try {
    const claims = JSON.parse(new TextDecoder().decode(fromB64Url(job.split('.')[1])));
    return String(claims?.actor_id ?? '');
  } catch {
    return '';
  }
}

/**
 * A check that came back about a repository nobody asked about.
 * @param {unknown} answered @param {unknown} asked @param {'saved'|'linked'} what
 */
function checkedSomethingElse(answered, asked, what) {
  return {
    ok: false,
    error: { code: 'check_mismatch' },
    text: `The check answered for ${String(answered || 'no repository')}, not ${String(asked ?? '')}. Nothing was ${what}.`,
  };
}

export class CoordinatorCore {
  /**
   * @param {{
   *   now?: () => number,
   *   newId?: () => string,
   *   setTimer?: (fn: () => void, ms: number) => any,
   *   clearTimer?: (handle: any) => void,
   *   intentTimeoutMs?: number,
   *   firstHealthWaitMs?: number,
   *   logger?: { info: Function, warn: Function, error: Function, debug: Function },
   *   push?: import('../push.js').Pusher|null,
 *   mailer?: { send: ((m: { to: string, subject: string, text: string }) => Promise<void>)|null, from: string|null }|null,
   *   githubApp?: { clientId?: string, clientSecret?: string, slug?: string }|null,
   *   cloudflareOauth?: { clientId?: string, clientSecret?: string, scopes?: string }|null,
   *   runnerRepo?: string|null,
   *   runnerLarge?: boolean,
   *   minter?: { mint: (ask: { repo: string, job: string, key: string }) => Promise<any>,
   *     claude?: (route: 'key'|'deposit'|'login'|'check', ask: Record<string, unknown>) => Promise<any>,
   *     runnerRepo?: (ask: { repo: string }) => Promise<any>,
   *     linkedRepo?: (ask: { role: string, repo: string }) => Promise<any>,
   *     github?: (ask: { sealed: unknown, boxCodes?: string[] }) => Promise<any>,
   *     vault?: (route: 'device'|'box'|'keys', ask: Record<string, unknown>) => Promise<any> }|null,
   *   oauthRelay?: { url: string, fleet: string, privateJwk: import('node:crypto').webcrypto.JsonWebKey, publicKey: string }|null,
   *   signingOrigin?: string|null,
   *   decide?: { ask: (state: string) => Promise<any>, rateLimit: () => Promise<boolean>, budget?: unknown, ceiling?: import('./decide.js').Ceiling|null }|null,
   *   route?: { pick: (question: { state: string, questions: Record<string, any> }) => Promise<any> }|null,
   *   firstAdmin?: string|null,
   *   settings?: { allow?: string[], name?: string|null },
   * }} [opts]
   */
  constructor({
    now = () => Date.now(),
    newId = () => crypto.randomUUID(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (h) => clearTimeout(h),
    intentTimeoutMs = DEFAULT_INTENT_TIMEOUT_MS,
    firstHealthWaitMs = FIRST_HEALTH_WAIT_MS,
    logger,
    push = null,
    // Sending an invitation email, when a deployment has set it up. Optional
    // and injected for the same reason `push` is: the core knows nothing about
    // Cloudflare bindings, and the Node coordinator has none.
    mailer = null,
    // The GitHub App, when a deployment has registered one. Absent is the
    // normal case for a fresh clone and is not an error: the paste route is
    // first-class, not a fallback. See docs/github-app.md.
    githubApp = null,
    // The Cloudflare OAuth client, same shape and same rule — absent means the
    // paste route, which stays first-class. `scopes` travels with the client
    // rather than being a constant here because Cloudflare scopes are chosen
    // at client registration, and only whoever registered it knows the list.
    // See docs/connectors.md.
    cloudflareOauth = null,
    // Where `provision` dispatches runner workflows, as `owner/repo`. Absent
    // is the normal case and is not an error — a fleet with no runner
    // repository refuses `provision` with the one line an operator needs,
    // rather than pretending it can start machines it has nowhere to start.
    // See docs/runner-central.md.
    runnerRepo = null,
    // WHETHER THE FLEET'S RUNNER REPOSITORY MAY BOOT GITHUB'S LARGER
    // MACHINES, which are billed to its owner by the minute on every plan.
    // The operator's to say, since they pay, and off until they say
    // (FLEETWRIGHT_RUNNER_LARGE). A person's own repository is theirs to say
    // (runner-repos.js).
    runnerLarge = false,
    // THE MINTING WORKER, when the deployment binds one: a separate Worker that
    // holds the GitHub App key and mints runners their repository tokens. The
    // coordinator only relays to it and never holds the key — see
    // src/fleet/minter/answer.js. Absent means a permanent box that holds the
    // key is asked instead, and a fleet with neither mints nothing. Its
    // `claude` half keeps people's Claude logins for their own runners
    // (src/fleet/minter/claude.js), and is absent on a minter that predates it.
    minter = null,
    // THE OAUTH RELAY (src/fleet/relay/relay.js, docs/relay-terms.md), for a
    // coordinator that is not ours and so has the App's client id, which is
    // public, and not its secret: { url, fleet, privateJwk, publicKey }. The
    // relay exchanges the code and seals the token to `publicKey`; only this
    // coordinator can open it. Absent is the normal case: a coordinator with
    // the secret makes the exchange itself, and one with neither keeps the
    // paste route.
    oauthRelay = null,
    // THE BROWSER'S SIGNING PAGE, on the minting Worker's own hostname
    // (src/fleet/minter/sign-page.js): where a GitHub sign-in that page
    // started is sent back to. Configured, never taken from a request.
    // Absent is a fleet whose browser page does not sign.
    signingOrigin = null,
    // THE DECISION MODEL (decide.js, docs/decide.md): `ask` is the Durable
    // Object's one call to Workers AI, `rateLimit` its platform rate limit,
    // `budget` the day's neurons from [vars]. Absent is the normal case and
    // is what the fork-safe config gives: every decide frame is answered
    // `off`, and nothing can spend.
    decide = null,
    // THE MODEL'S PICK AMONG MEMBERS (docs/routing.md): `pick` is the same
    // one call to Workers AI, asked a different question. It is used only
    // where `decide` is set too, because its rate limit and its day's budget
    // are the decision model's. Absent, a pick among several is a person's.
    route = null,
    // WHO THIS FLEET'S FIRST ADMIN IS: FLEETWRIGHT_FIRST_ADMIN, an address.
    // Absent, nobody is ever made admin by being first (issueClient).
    firstAdmin = null,
    // WHO MAY SIGN IN AND WHAT THE FLEET IS CALLED, as the deployment's
    // settings say (FLEETWRIGHT_AUTH_ALLOW, FLEETWRIGHT_NAME). A fleet that is
    // one of several keeps its own instead (fleet-settings.js).
    settings = {},
  } = {}) {
    this.now = now;
    /** Who may sign in and the fleet's name: the deployment's, or this fleet's own (fleet-settings.js). */
    this.settings = new FleetSettings(settings);
    /**
     * The first admin's address, lower-cased, or null when none is named.
     * Only this address's verified sign-in is made admin by being first
     * (issueClient), and it is a name, never a credential: knowing it opens
     * nothing.
     */
    this.firstAdmin = String(firstAdmin || '').toLowerCase().trim() || null;
    /**
     * The value of firstAdmin that has already made somebody admin, kept in
     * storage beside the clients (`firstAdminUsed`). Its effect is spent once:
     * leaving the setting in place afterwards does nothing more.
     * @type {string|null}
     */
    this.firstAdminUsed = null;
    /**
     * A RECOVERY ADMIN THE OPERATOR NAMED for a fleet that has lost its
     * admins (worker/src/fleet-do.js #operator), kept apart from firstAdmin
     * so naming one never stands in for the founder: both may sign in, and
     * each is judged by its own rule (issueClient). Cleared once that
     * address has signed in as an admin, so it is used once and a name left
     * over from last year cannot make anybody admin later. The object
     * stores it; null when none is named.
     * @type {string|null}
     */
    this.recoveryAdmin = null;
    /**
     * THE LEGACY FLEET'S MOVE, where this coordinator holds it (fleet-do.js
     * sets it; CONTRACT-T §5): whether it has moved and where, which address
     * a machine last came by since, and the move the minter signed. Null on
     * every other fleet and on the Node coordinator, whose `relocate` is
     * refused as a fleet that has not moved.
     * @type {{ state: () => ({ from: string, to: string, since: number, retiresAt: number }|null), hostOn: (hostId: string) => ('legacy'|'canonical'|null), signed: () => Promise<{ move: any, signature: string }|null> }|null}
     */
    this.moving = null;
    this.newId = newId;
    /** A pool's own machine asking to join, kept until its owner answers (holder-joins.js). */
    this.holderJoins = new HolderJoins({ now: () => this.now() });
    /** @type {Map<string, number>} temporary hosts seen missing, and since when (retireStranded) */
    this.missingSince = new Map();
    /** @type {Map<string, string>} machines from pools, and the pool address a box last listed each on (#retireMachinesGone) */
    this.vmSeenOn = new Map();
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.firstHealthWaitMs = firstHealthWaitMs;
    this.intentTimeoutMs = intentTimeoutMs;
    this.log = logger || { info() {}, warn() {}, error() {}, debug() {} };
    this.push = push;
    this.githubApp = githubApp;
    this.cloudflareOauth = cloudflareOauth;
    this.runnerRepo = runnerRepo;
    this.runnerLarge = runnerLarge === true;
    this.minter = minter;
    this.oauthRelay = oauthRelay?.url && oauthRelay?.fleet && oauthRelay?.privateJwk && oauthRelay?.publicKey ? oauthRelay : null;
    this.signingOrigin = typeof signingOrigin === 'string' && signingOrigin.startsWith('https://') ? normaliseOrigin(signingOrigin) : null;
    // THE AUTH HOST THIS FLEET'S SIGN-INS COME BACK THROUGH (auth-host.js),
    // or null for its own callbacks, which is every deployment with one
    // fleet and every one without FLEETWRIGHT_AUTH_HOST. Set by the Worker's
    // object once it knows which fleet it is, never from a request.
    /** @type {import('./auth-host.js').AuthRoute|null} */
    this.authRoute = null;
    // THE ID OF THE FLEET THIS IS (protocol 27), or null when it has none:
    // single mode, which is every fork and the Node coordinator. Set by the
    // Worker's object from the directory's row, never from a request. What a
    // device signs beside a box's name (intent-signature.js), what this side
    // compares a signature's bytes with (`send`), and what a box at 27 is
    // told it is in (#tellFleet). C-5: null is "this fleet has no id", and
    // nothing here makes one up.
    /** @type {string|null} */
    this.fleetId = null;
    this.decide = typeof decide?.ask === 'function' && typeof decide?.rateLimit === 'function' ? decide : null;
    /** The day's spend on the decision model and its two windows, stored as `decide` (decide.js). */
    this.decideLimits = new DecideLimits({ now: () => this.now(), budget: decide?.budget, ceiling: decide?.ceiling ?? null, log: this.log });
    this.router = this.decide && typeof route?.pick === 'function' ? route : null;
    // Single-use, minutes-long, and minted only when this coordinator itself
    // dispatches a run — so a runner's owner is decided before the job exists
    // rather than by a reusable secret sitting in a repository. Separate store
    // and separate prefix from `runnerTokens` above, for the same reason that
    // one is separate from `clients`: a credential that cannot be confused for
    // another cannot be accepted in its place by a check somebody forgot.
    this.runnerTickets = new RunnerTickets({ now });
    /**
     * Machines kept ready on people's own hypervisors (vm-standby.js): what
     * each asked to keep, and which machines were made for it until a session
     * takes one. Stored on the Worker as `vmStandby`.
     */
    this.vmStandby = new VmStandby({ now });
    /**
     * LABS ASKED FOR AND NOT YET SEEN, by lab network id: held for the person
     * who asked until the box reports the machine on it (#labsAskedFor). In
     * memory only: lost on a restart, the box's next report says the same.
     *
     * @type {Map<string, { owner: string, vm: string, at: number, address: string }>}
     */
    this.labAsks = new Map();
    /** When ready machines were last topped up, so a health frame every fifteen seconds does not do it each time. */
    this.standbyCheckedAt = 0;
    /**
     * Hypervisor onboarding jobs, by the id the host made: which machine runs
     * each, whose it is, where it has got to, and the Live Activity tokens its
     * owner's phone registered for it.
     *
     * KEPT IN STORAGE on the Worker (serialiseSetups), not memory only, which
     * it was until a review found what that cost: the Durable Object is
     * evicted between messages as a matter of course, and a person reading a
     * fingerprint and typing a password is a gap it is evicted across. Every
     * later phase then answered `unknown_job`, and progress from a machine
     * still mid-run was dropped as coming from a job nobody had begun.
     *
     * BOUND TO THE ENROLMENT THAT ANSWERED `begin` (`enrolment`, its key and
     * when it was let in), not only to the name: see #setupOn.
     * @type {Map<string, { hostId: string, enrolment?: string|null, owner: string|null, startedAt: number, last: SetupProgress|null, activities: string[], holderPins?: number, reporters?: number, reporter?: { hash: string, expiresAt: number, reports: number, ends?: number }, activityNews?: string, activityAt?: number }>}
     */
    this.setups = new Map();
    /**
     * Relays through a phone, for a pool no machine can reach (relays.js):
     * the phone's socket joined to frames to one machine. Memory only — a
     * relay is a live socket and nothing without it.
     */
    this.relays = new Relays({
      now,
      setTimer,
      clearTimer,
      log: this.log,
      toHost: (hostId, frame) => {
        const host = this.registry.hosts.get(hostId);
        if (host?.connected && typeof host.send === 'function') host.send({ v: PROTOCOL_VERSION, kind: 'relay', ...frame });
      },
    });
    /**
     * A VM's console for a phone away from the pool (tunnels.js): the
     * phone's socket joined to one TCP connection a box holding the pool
     * makes to it. Memory only, as a relay is.
     */
    this.tunnels = new Tunnels({
      now,
      setTimer,
      clearTimer,
      log: this.log,
      toHost: (hostId, frame) => {
        const host = this.registry.hosts.get(hostId);
        if (host?.connected && typeof host.send === 'function') host.send({ v: PROTOCOL_VERSION, kind: 'tunnel', ...frame });
      },
    });
    /**
     * A web view on a phone whose connections leave from one of the person's
     * machines (browse.js, docs/browse.md): the phone's socket joined to the
     * TCP connections a box makes. Memory only, as a tunnel is.
     */
    this.browses = new Browses({
      now,
      setTimer,
      clearTimer,
      log: this.log,
      toHost: (hostId, frame) => {
        const host = this.registry.hosts.get(hostId);
        if (host?.connected && typeof host.send === 'function') host.send({ v: PROTOCOL_VERSION, kind: 'browse', ...frame });
      },
    });
    // EACH PERSON'S OWN RUNNER REPOSITORY, when they set one — see
    // runner-repos.js for why a member may, and what bounds it.
    this.runnerRepos = new RunnerRepos({ now });
    // What people signed on their phones to let the fleet send things in their
    // name while they are not there (delegations.js), carried by `send` with
    // the intents each one covers.
    this.delegations = new Delegations({ now, log: this.log });
    // AND THE OTHER TWO ROLES a person can link a repository for — the
    // private archive a session is pushed to, and templates. See
    // linked-repos.js for why `runners` stays in the store above.
    this.linkedRepos = new LinkedRepos({ now });
    // THE ORGANIZATION: who the fleet's members are, by role, in a tree
    // (org-members.js, docs/members.md). The records are this coordinator's.
    // Custody of a member's vault is not: the minter holds it.
    this.org = new OrgMembers({ now });
    // The fleet's tasks: the record above sessions (docs/tasks.md).
    this.tasks = new OrgTasks({ now });
    /**
     * MCP TASKS, which are not the fleet's tasks above: an MCP client
     * following one call it made, until the work it started is done
     * (mcp-tasks.js, docs/mcp.md). Kept here, for both transports, so a
     * stdio server that dies with its client loses none of them.
     */
    this.mcpTasks = new McpTasks({ now: () => this.now() });
    /** What each member has spent this month, what a budget does, and the approvals a start waits on (org-budgets.js). */
    this.budgets = new OrgBudgets({ now: () => this.now() });
    /** The fleet's routing record and the day's count of asks put to a model (org-routing.js). */
    this.routing = new OrgRouting({ now: () => this.now() });
    /** What sessions started by sessions run on, as an admin set it, and each live tree's day and root (org-spawning.js). */
    this.spawning = new OrgSpawning({ now: () => this.now() });
    /** When each box last asked on a session's behalf, this minute (#onSessionAsk). @type {Map<string, number[]>} */
    this.sessionAsks = new Map();
    /** Tasks the model is being asked about right now, so no task is asked about twice at once (#pick). @type {Set<string>} */
    this.picking = new Set();
    /** @type {Map<string, number>} when each person was last told a task needs a member (#askPerson) */
    this.routeAskedAt = new Map();
    /**
     * Who may start a session as each member, as the minter last signed it
     * for a box (#onHostKeys): member id → fleet addresses, read through
     * `memberCustody` below. READ, NEVER WRITTEN HERE: it is what lets this
     * coordinator refuse first in a person's words, and a box checks the same
     * list itself, signed, so a wrong copy here costs a refusal and grants
     * nothing. KEPT ACROSS A RESTART (org-custody.js), because what a member
     * is seen to spend begins at a start this coordinator let through, and
     * one that forgot the list let anybody through. Unknown until a list has
     * been heard, ever, and then a start as a member by somebody who is not
     * an admin is refused as cannot-tell (#startAs).
     */
    this.custody = new OrgCustody();
    /**
     * A session to start on a runner once it joins, keyed by the host id the
     * runner enrolled under. Set when a ticket carrying a start is spent,
     * spent on that host's first health frame. Bounded by time rather than
     * count: a runner that enrolled and never reported health is a job that
     * died, and its session is not going to happen.
     * @type {Map<string, { owner: string, start: HeldStart, until: number }>}
     */
    this.runnerStarts = new Map();
    /**
     * When each runner last asked for repository tokens, for the ceiling above.
     * Memory only: a coordinator restart forgetting it costs one more window.
     * @type {Map<string, number[]>}
     */
    this.mintAsks = new Map();
    /** The same, for Claude logins. @type {Map<string, number[]>} */
    this.claudeAsks = new Map();
    /**
     * Machines from a pool that were handed their owner's Claude login
     * (#vmClaude), so a ticket spent twice can say whether a copy may have
     * had it. In memory: it is said once, within the minutes a ticket lives.
     * @type {Set<string>}
     */
    this.vmLoginsGiven = new Set();
    /**
     * In-flight GitHub authorizations, keyed by the `state` GitHub will hand
     * back. In memory rather than in storage on purpose: it lives ten minutes,
     * and a coordinator restart losing one costs somebody a second tap, while
     * persisting it would mean writing who-is-authorizing-what to disk.
     */
    this.pendingGithub = new PendingAuthorizations({ now });
    /**
     * Cloudflare's, in a separate store on purpose: a state minted for one
     * provider's callback must not be redeemable at the other's, and two maps
     * make that true without a check somebody could forget.
     */
    this.pendingCloudflare = new PendingAuthorizations({ now });
    /**
     * In-flight sign-ins from an MCP client, and the clients that have
     * registered. The remote MCP endpoint's OAuth lives here rather than in the
     * transport so BOTH coordinators get it from the same object — see
     * src/mcp/routes.js for why that is not a stylistic preference.
     */
    this.mcpAuthorizations = new Authorizations({ now });
    this.registry = new HostRegistry({ now });
    // Credentials issued to devices, one per phone, each revocable alone.
    this.clients = new ClientRegistry({ now });
    // The ID tokens that have already bought one of those. A token is
    // exchanged once; see spent-tokens.js for what a second exchange would
    // have been.
    this.spentTokens = new SpentTokens({ now });
    // REUSABLE, AND DELIBERATELY POWERLESS. A claim has to live in a repository
    // secret and be spent on every run, so a single-use code cannot be it —
    // and a device credential must not be, because that one authenticates API
    // calls. Same machinery, separate store, separate prefix: the authenticator
    // only ever consults `clients`, so one of these cannot authenticate
    // anything even if a check is forgotten. All it does is answer "whose
    // runner is this", after GitHub has already proved the job is real.
    this.runnerTokens = new ClientRegistry({ now, prefix: RUNNER_PREFIX });
    // Who the admin has let in since the deploy. The env allowlist says who
    // this deployment BELONGS to and survives losing all state; this says who
    // that person has invited, and is the half that does not need a deploy.
    // See src/fleet/coordinator/invites.js.
    this.invites = new Invites({ now });
    this.mailer = mailer;
    // Which machines are in the fleet. The authority, unlike `registry` above,
    // which is a cache of what those machines say about themselves.
    // An operator's machines are not counted against anybody's share of it.
    this.hostIds = new HostIdentities({ now, isAdmin: (email) => this.#isOperator(email) });
    // Codes that admit a new host or device, once.
    this.enrollment = new Enrollment({ now });
    // And a machine joining later, with nobody there: a pin's promise held
    // for hours instead of minutes, because it cannot be guessed (join-tokens.js).
    this.joinTokens = new JoinTokens({ now });
    /** @type {Map<string, { resolve: (reply: any) => void, timer: any, hostId: string }>} */
    this.pending = new Map();
    /** @type {Map<string, Device>} */
    this.devices = new Map();
    /** Recent events, so a phone that was asleep can catch up on open. */
    /** @type {Array<Record<string, any>>} */
    this.events = [];
    /**
     * Called after the ring changes, so whoever owns storage can persist it —
     * a file on a box, Durable Object storage in the Worker. The core does not
     * know which, and must not: it is shared by both and imports nothing from
     * `node:`.
     * @type {(() => void)|null}
     */
    this.onEvents = null;
    /**
     * Called when something the coordinator must not forget has changed —
     * today only a minted runner ticket, which is spent by a job that starts
     * minutes later and may cross a restart or a Durable Object eviction on
     * the way. Same shape and the same reason as `onEvents`: the core does not
     * know whether storage is a file or a Durable Object, and must not.
     * @type {(() => void)|null}
     */
    this.onStateChanged = null;
  }

  /**
   * The custody list as everything here reads it: member id → the addresses
   * that may start as it, or null while no list has been heard.
   *
   * @returns {Map<string, string[]>|null}
   */
  get memberCustody() {
    return this.custody.list;
  }

  /** Hold this list in place of the one held, as a box's key answer does (#onHostKeys); null puts it aside. */
  set memberCustody(list) {
    if (this.custody.replace(list, this.now())) this.onStateChanged?.();
  }

  // --- hosts ---------------------------------------------------------------

  /**
   * @param {string} hostId
   * @param {(msg: object) => void} send
   */
  hostConnected(hostId, send) {
    // THE ENROLMENT IS WHAT KNOWS, and until now nothing asked it. `connect`
    // has taken an `ephemeral` flag since the framework was built and no caller
    // ever passed one — so the registry's default of `false` applied to every
    // host, and `disconnect` kept the entry for a runner exactly as it would
    // for a real box. The retirement code could not fire, one layer below the
    // place the flag was already being dropped.
    const enrolled = this.hostIds?.get(hostId) ?? null;
    // AND WHO IT MAY ACT FOR, which the enrolment also knows and placement did
    // not: every credential and errand went to any permanent box, a box a
    // member enrolled for themselves included. See actsFor in hosts.js.
    const person = actsFor(enrolled, (email) => this.#isOperator(email));
    // A TEMPORARY HOST DIALLING BACK is news, because its drop was: the ring
    // otherwise showed a runner enrol once and then nothing, across a gap in
    // which the fleet had answered "not a host this fleet knows" about it.
    const dropped = this.registry.recentlyDropped?.(hostId);
    this.registry.connect(hostId, send, {
      ephemeral: Boolean(enrolled?.ephemeral),
      owner: enrolled?.owner ?? null,
      actsFor: person,
      // From its owner's pool (enrolVm), so the registry can tell it from a
      // GitHub runner when it says what is wrong with it (registry.js,
      // poolMachineReason).
      madeOnPool: String(enrolled?.enrolledBy || '').startsWith('vm:'),
    });
    // A PAGE THROUGH A BOX THAT DIALLED AGAIN is a page with a hole in it:
    // whatever was in flight on the old socket is gone, and a box that
    // restarted has forgotten it. Closed, with a sentence, so the phone offers
    // Open again rather than waiting on connections nobody will answer.
    this.browses.closeForHost(hostId, `${hostId} reconnected to the fleet, so the page it was carrying closed. Open it again.`);
    // A box that refused a forgetting as a verb it did not know is asked
    // again from its first report on this connection (#askForget).
    this.#forgetNotBefore.delete(hostId);
    // And told which fleet it is in from its first report that says it can
    // read the answer (#tellFleet), on this connection as on the last.
    this.#fleetTold.delete(hostId);
    this.log.info(`coordinator: ${hostId} connected`);
    if (dropped) this.record({ event: 'host.returned', hostId, text: `temporary host dialled back ${Math.round(dropped.ageMs / 1000)}s after dropping its connection` });
    // WHAT THIS HOST NEEDS AND MUST NOT KEEP. One frame, a fixed set of named
    // values, sent on every connect — so a host enrolled tomorrow gets it by
    // connecting, nothing is at rest on any box, and rotating a value here is a
    // deploy rather than a fan-out to N machines somebody has to remember.
    //
    // Failure is not fatal to the connection: a host with no client secret
    // cannot renew a GitHub token and can do everything else, and refusing the
    // socket over it would turn a degraded capability into an offline box.
    //
    // THE CLIENT SECRETS ONLY TO AN OPERATOR'S PERMANENT BOX. They are the
    // fleet's, not anybody's, and they went to every machine that connected:
    // a box a member enrolled with a pin they minted, and every runner. The
    // case for a host holding one at all (docs/github-app.md) is that the box
    // already holds the refresh tokens it renews, which is true of a box the
    // fleet runs and not of a machine one member controls, and stays true
    // after that member is revoked. What it costs that member: a GitHub or
    // Cloudflare connection made by sign-in on their own box is not renewed
    // there, and says so (#storeAuthorizedToken); on the fleet's boxes it is.
    try {
      const operator = !enrolled?.ephemeral && person === null;
      const frame = buildConfigFrame({
        githubClientSecret: operator ? this.githubApp?.clientSecret : undefined,
        cloudflareClientSecret: operator ? this.cloudflareOauth?.clientSecret : undefined,
        runnerRepo: this.runnerRepo,
      });
      if (frame) send(frame);
    } catch (e) {
      this.log.warn(`coordinator: could not send config to ${hostId}: ${/** @type {Error} */ (e).message}`);
    }
  }

  /** Boxes told which fleet they are in on their present connection (#tellFleet). @type {Set<string>} */
  #fleetTold = new Set();

  /**
   * TELL A BOX WHICH FLEET IT IS IN (protocol 27), once a connection, from
   * the first report that says it speaks 27 or above.
   *
   * Not in the frame sent on connect, because then nothing has said what the
   * box speaks: a box from before 27 does not know the key, drops it and
   * says so in its journal on every connect, and a box at 27 pins the first
   * id it hears (config-frame.js). So the id goes in a frame of its own,
   * after the box's first report, to a box that can read it, and never when
   * this fleet has none (single mode): nothing is said rather than something
   * made up.
   *
   * @param {string} hostId @param {any} health
   */
  #tellFleet(hostId, health) {
    if (!this.fleetId || this.#fleetTold.has(hostId)) return;
    const speaks = Number(health?.protocol);
    if (!(Number.isInteger(speaks) && speaks >= FLEET_PROTOCOL)) return;
    const entry = this.registry.hosts.get(hostId);
    if (!entry?.connected || typeof entry.send !== 'function') return;
    const frame = buildConfigFrame({ fleet: this.fleetId });
    if (!frame) return;
    this.#fleetTold.add(hostId);
    try {
      entry.send(frame);
    } catch (e) {
      this.#fleetTold.delete(hostId);
      this.log.warn(`coordinator: could not tell ${hostId} which fleet it is in: ${/** @type {Error} */ (e).message}`);
    }
  }

  /**
   * WHETHER A BOX CAN CHECK WHAT WAS SIGNED FOR THIS FLEET (protocol 27): a
   * signature or a grant whose bytes carry this fleet's id. Three ways it
   * cannot, each its own sentence (fleetUnreadable):
   *
   *   old     below 27, so it rebuilds the bytes without the fleet
   *   untold  27 or above, and not yet told which fleet it is in on this
   *           connection (#tellFleet). Its health from the last one still
   *           says 27 after it dials again, which is why the protocol alone
   *           was not enough: what it was told then, it may not hold now
   *   other   its own report names another fleet, the one it is pinned to,
   *           whether or not it has just refused this one's
   *
   * Any of the three is sent the request without what it cannot check,
   * which is what it would call forged.
   *
   * @param {any} host
   * @returns {{ ok: true } | { ok: false, why: 'old'|'untold'|'other', theirs?: string|null }}
   */
  #readsFleet(host) {
    const speaks = Number(host?.health?.protocol);
    if (!(Number.isInteger(speaks) && speaks >= FLEET_PROTOCOL)) return { ok: false, why: 'old' };
    const told = /** @type {any} */ (host?.health?.fleet);
    const theirs = typeof told?.id === 'string' && told.id ? told.id : null;
    if (told?.refused || (theirs !== null && theirs !== this.fleetId)) return { ok: false, why: 'other', theirs };
    if (!this.#fleetTold.has(String(host?.hostId ?? ''))) return { ok: false, why: 'untold' };
    return { ok: true };
  }

  /**
   * Take a host out of the fleet: its key stops being accepted and it leaves
   * the live picture in the same act.
   *
   * Both coordinators used to revoke the key and then treat the socket closing
   * as an ordinary disconnect, which left the entry in `registry` as `offline`
   * — still listed, still in `snapshot()`, until a restart. The two halves
   * belong together, so they are one method, and the event is recorded here
   * rather than by whichever coordinator remembered to.
   *
   * @param {string} hostId
   * @returns {boolean} false when there was nothing live to revoke
   */
  revokeHost(hostId) {
    const gone = this.hostIds.revoke(hostId);
    if (!gone) return false;
    this.registry.remove(hostId);
    // A setup it was running ends with it (#setupOn would refuse it anyway).
    for (const [job, rec] of this.setups) if (rec.hostId === hostId) this.#endSetup(job, `${hostId} was removed from the fleet, so the setup it was running ended.`);
    this.record({ event: 'host.revoked', hostId });
    return true;
  }

  /** @param {string} hostId @param {string} reason */
  hostDisconnected(hostId, reason) {
    // A RELAY TO A MACHINE THAT HAS GONE carries nothing, and the phone is
    // told so rather than left pumping bytes at a socket nobody reads.
    this.relays.closeForHost(hostId, `${hostId} left the fleet's socket, so nothing reaches it through this phone now.`);
    this.tunnels.closeForHost(hostId, `${hostId} left the fleet, so the console it was carrying closed. Open it again.`);
    this.browses.closeForHost(hostId, `${hostId} left the fleet, so the page it was carrying closed. Open it again.`);
    const ephemeral = this.registry.get(hostId)?.ephemeral === true;
    this.registry.disconnect(hostId, reason);
    this.log.warn(`coordinator: ${hostId} disconnected (${reason})`);
    // A TEMPORARY HOST THAT SAID GOODBYE is retired now: the host closes with
    // 1000 only as it shuts down (transports/websocket.js), so its key need
    // not outlive the job by the ten minutes retireStranded waits. Any other
    // close is a dropped connection, which a runner dials back from on the
    // key it enrolled with.
    if (ephemeral && /^socket closed: 1000\b/.test(reason)) this.ephemeralHostRetired(hostId, reason);
    // A DROP IS RECORDED, as a goodbye is. Without this the ring had no word
    // of a runner leaving mid-job, and a person reading it after the fact saw
    // a session simply stop being mentioned.
    else if (ephemeral) {
      this.record({ event: 'host.dropped', hostId, text: `temporary host dropped its connection (${reason}); it keeps its key and may dial back` });
      // A MACHINE FROM A POOL whose pool already shows it gone, by the last
      // look a box reported, is retired now rather than kept for a dial-back
      // that cannot come.
      this.#retireMachinesGone({ machine: hostId });
    }
  }

  /**
   * An ephemeral host has gone for good: forget its key as well as its entry.
   *
   * Without this the registry is clean and `enrolled` fills up instead — one
   * dead key per CI job, for ever, each of them a credential that would still
   * be accepted if the private half ever leaked out of a build log. A
   * throwaway host's key should not outlive the throwaway host.
   *
   * @param {string} hostId @param {string} reason
   */
  ephemeralHostRetired(hostId, reason) {
    this.hostIds.revoke(hostId);
    this.missingSince.delete(hostId);
    // Gone for good is gone from the dropped list too: a retired runner's
    // sessions are not somewhere it might dial back to.
    this.registry.remove(hostId);
    this.record({ event: 'host.retired', hostId, text: `temporary host went away (${reason})` });
    this.log.info(`coordinator: retired temporary host ${hostId} (${reason})`);
    // WRITTEN NOW, not at the next host's connect, which is when the key store
    // used to be saved: an eviction in between brought the key back, and the
    // machine with it, as a row that said "not reporting" for ever.
    this.onStateChanged?.();
  }

  /**
   * A MACHINE FROM A POOL THAT ITS POOL NO LONGER HAS is retired now, not
   * ten minutes on. The box holding the pool removes a machine at its end,
   * disks and all (xo-pools.js, sweep), and the machine's socket drops as it
   * is stopped; a drop is a runner's mid-job hiccup, so retireStranded gave
   * it the ten minutes a runner gets to dial back, and for those ten minutes
   * it sat under Machines as "not reporting", with nothing to say. Asked:
   * "it should be gone as soon as its time expires."
   *
   * WHAT IS BELIEVED, because a wrong retirement revokes a live machine's
   * key: a box that may act for the machine's owner (xoFor), reporting the
   * pool the machine was last listed on as reachable, with its pools showing,
   * and the machine not among its machines. A pool Xen Orchestra has lost
   * shows no machines either, and that is not it; a machine still connected
   * is not gone whatever a look says; and one no box has listed since this
   * coordinator came up waits for retireStranded as before. Where each was
   * last seen is kept in memory as the boxes report (vmSeenOn), and the
   * box's word is taken only for a pool it may speak for.
   *
   * A box of the person's own has no pools to show, and its list of the
   * containers it runs is the whole answer once it has looked at all, so its
   * entry is believed without one (docs/api-engines.md).
   *
   * Run on each box's report, for every machine, and on a machine's drop,
   * against every box's last report.
   *
   * @param {{ reporter?: string, machine?: string }} of
   */
  #retireMachinesGone({ reporter, machine } = {}) {
    const boxes = reporter ? [this.registry.get(reporter)] : this.registry.reachable();
    for (const h of this.hostIds?.serialise?.() ?? []) {
      if (!h?.ephemeral || h.revokedAt || !String(h.enrolledBy || '').startsWith('vm:')) continue;
      if (machine && h.hostId !== machine) continue;
      if (this.registry.get(h.hostId)?.connected) continue;
      const address = this.vmSeenOn.get(h.hostId);
      if (!address) continue;
      const owner = String(h.owner || '').toLowerCase();
      for (const box of boxes) {
        if (!box || box.ephemeral) continue;
        const looks = xoFor(box, owner).filter((/** @type {any} */ e) => e?.address === address && e.reachable === true && Array.isArray(e.pools) && (e.pools.length > 0 || placeKind(e) === 'sandbox') && Array.isArray(e.machines));
        if (!looks.length || looks.some((/** @type {any} */ e) => e.machines.some((/** @type {any} */ m) => m?.name === h.hostId))) continue;
        this.vmSeenOn.delete(h.hostId);
        this.ephemeralHostRetired(h.hostId, `its pool no longer has it, by ${box.hostId}’s look`);
        break;
      }
    }
  }

  /**
   * Where each machine from a pool is, as a box just reported it: the pool
   * address each is listed on, for #retireMachinesGone. A machine's own
   * report lists none; a box's lists the pools it holds. Taken only as the
   * retirement takes it: of a machine this fleet enrolled, from a box that
   * may act for its owner, under an entry that is the owner's, so a box
   * that may not speak for a person cannot move their machine to a pool of
   * its own choosing. Bounded, oldest first out, and a name goes when its
   * machine is retired.
   *
   * @param {string} hostId @param {any} health
   */
  #noteMachinesSeen(hostId, health) {
    const box = this.registry.get(hostId);
    if (!box || box.ephemeral || !Array.isArray(health?.xo)) return;
    for (const e of health.xo) {
      if (typeof e?.address !== 'string' || !Array.isArray(e.machines)) continue;
      const entryOwner = String(e.owner || '').toLowerCase();
      for (const m of e.machines) {
        const name = String(m?.name || '');
        if (!/^vm-[0-9a-f]{12}$/.test(name)) continue;
        const owner = String(this.hostIds?.get(name)?.owner || '').toLowerCase();
        if (!owner || owner !== entryOwner || !mayActFor(box, owner)) continue;
        this.vmSeenOn.delete(name);
        this.vmSeenOn.set(name, e.address);
      }
    }
    while (this.vmSeenOn.size > MAX_VM_SEEN_ON) this.vmSeenOn.delete(/** @type {string} */ (this.vmSeenOn.keys().next().value));
  }

  /**
   * TEMPORARY MACHINES THE COORDINATOR NEVER SAW GO, retired as a disconnect
   * would have retired them. A deploy or an eviction drops every socket at
   * once, and no close reaches the coordinator that comes up after it, so a
   * session machine that went in that window kept its key and sat under
   * Machines as "not reporting", one row per machine, for good.
   *
   * MISSING SINCE IT WAS FIRST SEEN MISSING, not since it last connected:
   * after a restart every machine is missing at once, and one connected for
   * hours would be retired before it had a chance to dial back in. A machine
   * missing for STRANDED_MS from this coordinator's point of view has had
   * that chance. Called on the coordinator's timer.
   *
   * @returns {string[]} the hosts retired
   */
  retireStranded() {
    const now = this.now();
    /** @type {string[]} */
    const retired = [];
    const enrolled = new Set();
    for (const h of this.hostIds?.serialise?.() ?? []) {
      if (!h?.ephemeral || h.revokedAt) continue;
      enrolled.add(h.hostId);
      if (this.registry.get(h.hostId)?.connected) {
        this.missingSince.delete(h.hostId);
        continue;
      }
      const since = this.missingSince.get(h.hostId);
      if (since === undefined) {
        this.missingSince.set(h.hostId, now);
        continue;
      }
      if (now - since < STRANDED_MS) continue;
      this.ephemeralHostRetired(h.hostId, `not back within ${STRANDED_MS / 60_000} minutes of the coordinator last hearing from it`);
      retired.push(h.hostId);
    }
    for (const id of this.missingSince.keys()) if (!enrolled.has(id)) this.missingSince.delete(id);
    return retired;
  }

  /**
   * Anything a host sends us.
   *
   * Three kinds, and the split matters: a `reply` answers something we asked,
   * `health` is volunteered, and an `event` is the host telling us something
   * happened that a human may want to know about right now. Only the last one
   * can wake a phone.
   *
   * @param {string} hostId
   * @param {any} msg
   */
  async onHostMessage(hostId, msg) {
    if (!msg || typeof msg !== 'object') return;

    if (msg.kind === 'health' && msg.health) {
      // A HAND-BACK OWED SINCE IT WAS AWAY, asked on the first report it makes
      // after it returns (#forgetPerson), and asked from that report as the
      // box made it: recordHealth below files every creator the box may no
      // longer act for under its one person (believedCreator), after which
      // nobody could tell which session was whose. A box that is the fleet's
      // again, its admin back, owes nothing.
      //
      // ONLY A REPORT THAT CAN SAY WHOSE EACH SESSION IS PAYS IT. A sidecar
      // pushes health as soon as its socket is up, so the first frame after a
      // reboot often comes from a hub not yet answering: sessions null, which
      // is "cannot tell", not "none". Read as none, it asked nothing, the debt
      // was cleared, and the next full report filed the member's session under
      // the removed admin (seventh audit). Such a frame leaves the debt owed.
      const owed = this.hostIds?.get(hostId);
      const entry = this.registry.hosts.get(hostId);
      if (owed?.handBackPending && entry?.connected && listsSessions(msg.health)) {
        if (entry.actsFor) this.#handBack(entry, entry.actsFor, msg.health, { back: true, asOf: owed.handBackPending });
        delete owed.handBackPending;
        this.onStateChanged?.();
      }
      // A FORGETTING OWED SINCE SOMEBODY WAS REMOVED (#forgetOnBoxes), asked
      // of a box that was away for it, or that did not confirm it, or that was
      // too old to and has since reconnected. Any report whose hub is
      // answering will do: the box finds the sessions itself.
      if (
        typeof owed?.forgetFrom === 'number' && !owed.revokedAt && entry?.connected &&
        msg.health.hub?.reachable !== false && !(this.now() < (this.#forgetNotBefore.get(hostId) ?? 0))
      ) {
        void this.#askForget(entry);
      }
      const moved = this.registry.recordHealth(hostId, msg.health);
      this.#tellFleet(hostId, msg.health);
      // A TASK WHOSE SESSION THIS BOX NO LONGER LISTS is not being worked on
      // (docs/tasks.md, "The lock follows the box's word").
      this.#sweepTasks();
      // WHAT ITS MEMBERS' SESSIONS HAVE COST SINCE IT LAST SAID (docs/budgets.md).
      this.#countSpend(hostId, msg.health);
      // The outcome, not just the input: recordHealth silently ignores a host
      // the registry does not know, and during the outage that silence was
      // indistinguishable from the frame never arriving.
      const known = this.registry.list().find((h) => h.hostId === hostId);
      this.log.info(`coordinator: health from ${hostId} → ${known ? `${known.state}` : 'IGNORED — not in registry'}`);
      // A BOX THAT CANNOT START SESSIONS IS AT LEAST AS WORTH SAYING AS A
      // SESSION THAT NEEDS AN ANSWER, and until now it was said only in a
      // journal. deb132's shared credential expired on a Saturday afternoon;
      // fleetwright warned about it hourly for thirty hours, the coordinator
      // marked the host degraded, the app showed it — three storeys down in
      // Settings — and nobody was told. docs/psychology.md §7 is exactly this:
      // silence has to be trustworthy before it is comfortable, and a warning
      // that reaches a log file is silence.
      if (moved) await this.#onHostState(hostId, moved);
      // A POOL XEN ORCHESTRA NO LONGER SHOWS, said to the person whose it is.
      // Asked for: "When Xen shows no pool, reconnecting all hosts usually
      // fixes it. Why don't we do it instead of me logging in?" The box sees
      // it with the fleet's own token; the fleet says so once, and the phone
      // offers the reconnect (#onPoolsSeen).
      if (Array.isArray(msg.health?.xo)) await this.#onPoolsSeen(hostId);
      // AND A MACHINE THE POOL NO LONGER HAS, retired by this look rather
      // than ten minutes after its socket dropped (#retireMachinesGone).
      if (Array.isArray(msg.health?.xo)) {
        this.#noteMachinesSeen(hostId, msg.health);
        this.#retireMachinesGone({ reporter: hostId });
      }
      // A RUNNER THAT WAS ASKED FOR WITH A SESSION gets it now. Only once the
      // hub answers: a frame from a box whose hub is still starting would place
      // the start and have it refused.
      if (this.runnerStarts.has(hostId) && msg.health?.hub?.reachable !== false) {
        void this.#startOnRunner(hostId);
      }
      // MACHINES KEPT READY are topped up from a box that holds a pool, at
      // most once a minute: that box's frames are what say a pool can be
      // reached, and a new one is asked of it there and then.
      if (Array.isArray(msg.health?.xo) && msg.health.xo.length && this.vmStandby.wishes.size && this.now() - this.standbyCheckedAt > 60_000) {
        this.standbyCheckedAt = this.now();
        void this.topUpStandby().catch((e) => this.log.warn(`coordinator: could not top up ready machines: ${e?.message || e}`));
      }
      return;
    }

    if (msg.kind === 'event') return this.#onHostEvent(hostId, msg);

    // A RUNNER ASKING FOR A REPOSITORY TOKEN. The one host-initiated request in
    // the protocol, and it is answered on the same socket by a `minted` frame.
    if (msg.kind === 'mint') return this.#onRunnerMint(hostId, msg);
    // AND FOR ITS OWNER'S CLAUDE LOGIN, answered the same way.
    if (msg.kind === 'claude-login') return this.#onRunnerClaude(hostId, msg);
    // ANY BOX ASKING FOR WHAT ITS PEOPLE APPROVED IT TO HOLD, the same way.
    if (msg.kind === 'vault') return this.#onHostVault(hostId, msg);
    // AND WHETHER A STILL PANE NOBODY CAN READ IS A PERSON BEING ASKED, which
    // is the one question here that costs money (decide.js).
    if (msg.kind === 'decide') return this.#onHostDecide(hostId, msg);
    // AND A SESSION IN A TREE ASKING TO START, READ, LIST OR STOP ITS OWN
    // (protocol 26, docs/session-trees.md), answered by `sessionanswer`.
    if (msg.kind === 'sessionask') return this.#onSessionAsk(hostId, msg);
    if (msg.kind === 'keys') return this.#onHostKeys(hostId, msg);
    // AND THE BOX RUNNING A POLICY JOB, for the pin its pool's own machine
    // enrols with.
    if (msg.kind === 'holder-pin') return this.#onHolderPin(hostId, msg);
    // AND FOR THE TOKEN ITS MACHINE IMAGE'S BUILD VM REPORTS ITS INSTALL WITH.
    if (msg.kind === 'image-reporter') return this.#onImageReporter(hostId, msg);
    // AND THE BOX RUNNING A SETUP THROUGH SOMEBODY'S PHONE, for its bytes:
    // TLS it opened itself, which only it and Xen Orchestra can read.
    if (msg.kind === 'relay') return this.relays.fromHost(hostId, msg);
    // AND THE BOX CARRYING A CONSOLE TO A PHONE AWAY: TLS the phone opened.
    if (msg.kind === 'tunnel') return this.tunnels.fromHost(hostId, msg);
    // AND THE BOX CARRYING A WEB VIEW'S CONNECTIONS (browse.js).
    if (msg.kind === 'browse') return this.browses.fromHost(hostId, msg);

    // THE HEARTBEAT. "Are you there" wants "yes" and nothing else: no state
    // moves, no event is recorded, no log line — twenty hosts ask three times a
    // minute, for weeks. Answered here so both coordinators answer it
    // identically; on Cloudflare the runtime's auto-response usually gets there
    // first and this branch is what runs when it does not. A pong arriving here
    // is a host echoing us, and is dropped in the same silence.
    if (msg.kind === 'ping') {
      const host = this.registry.hosts.get(hostId);
      if (host?.connected && typeof host.send === 'function') {
        // The constant, not a fresh object: the sidecar compares bytes.
        try { host.send(JSON.parse(HEARTBEAT_PONG)); } catch { /* the socket is going; its close says so */ }
      }
      return;
    }
    if (msg.kind === 'pong') return;

    if (msg.kind !== 'reply' || typeof msg.id !== 'string') {
      this.log.warn(`coordinator: ${hostId} sent something that is not a reply, health or event`);
      return;
    }
    const waiter = this.pending.get(msg.id);
    if (!waiter) {
      // WARN, not debug. In the Worker, debug is a no-op — so when every reply
      // in an outage was somehow "late", the one line that said so was being
      // thrown away. A late reply is rare and interesting; a debug level that
      // eats it in production is how that stops being true.
      this.log.warn(`coordinator: late reply from ${hostId} for ${msg.id} — nothing was waiting`);
      return;
    }
    // ONLY FROM THE HOST IT WAS SENT TO. A waiter was found by id alone, and a
    // caller chooses the id on /api/intent, so a member's own box could answer
    // a start sent to another box under an id it already knew: the start
    // resolved with its reply, and the sessions in it, createdBy included,
    // were filed under the other box (dispatch, noteSessions), which made a
    // second member's session look like the first's to the ownership check
    // on peek, stop and answer. Dropped, and the waiter left for its own host.
    if (waiter.hostId !== hostId) {
      this.log.warn(`coordinator: ${hostId} replied to ${msg.id}, which was sent to ${waiter.hostId}; ignored`);
      return;
    }
    this.pending.delete(msg.id);
    this.clearTimer(waiter.timer);
    waiter.resolve({ ...msg, hostId });
  }

  /**
   * A host says something happened. This is §3's third meaning of "wake" — the
   * one that makes a phone app worth having, because it is the only one the
   * person is not already watching for.
   *
   * @param {string} hostId
   * @param {any} msg
   */
  async #onHostEvent(hostId, msg) {
    // ONBOARDING PROGRESS IS ITS OWN AUDIENCE: the job's owner, on the surfaces
    // that show progress, never the ring every phone reads.
    if (msg.event === 'xosetup.progress') return this.#onSetupProgress(hostId, msg);
    if (msg.event === 'xosetup.holder-removed') return this.#onHolderRemoved(hostId, msg);
    // AND SO IS AN ENGINE SIGN-IN ENDING: that member's custodians, on their
    // phones, and never the ring every phone reads.
    if (msg.event === 'engine.signin') return this.#onEngineSignin(hostId, msg);
    // A HOST REPORTS ON ITS SESSIONS, AND THAT IS ALL IT REPORTS. Every event a
    // sidecar sends is `session.*` and names the session (watcher.js); the
    // rest of the ring, enrolments, revocations, refusals, is the
    // coordinator's to write. This took any type and any name, uncapped, so a
    // box a member enrolled could write `client.revoked` in its own words into
    // every member's feed, or one 110,000-character name that left the stored
    // ring holding nothing else (second Workers audit).
    const type = String(msg.event || '');
    if (!HOST_EVENT_RE.test(type) || typeof msg.name !== 'string' || !SESSION_NAME_RE.test(msg.name)) {
      this.log.warn(`coordinator: ${hostId} sent an event that is not about one of its sessions (${type.slice(0, 40) || 'no type'})`);
      return;
    }
    const event = {
      hostId,
      event: type,
      name: msg.name,
      // ONE LINE, as the box wrote it and no more. This text reaches an admin's
      // agent through fleet_events, and with its newlines kept a member's box
      // could write a second line laid out as a fleet record of its own,
      // attribution and all (seventh audit). sessionLabel keeps one line for
      // the same reason.
      text: msg.text ? oneLine(msg.text, 500) : null,
      // A REMOTE CONTROL LINK OR NOTHING. It was kept as the box sent it, cut
      // to 500 and no more, and it rides to the phones in the push and to an
      // agent in the record: any text a member's box liked, newlines and all,
      // in the field a screen opens (eighth audit). The hub finds the link
      // with RC_URL_RE, so that is what a link is here too (rcLink).
      url: rcLink(msg.url),
      // The NAME of the profile a session was started with, when the host
      // says. A name, never content — docs/wanted.md's rule for profiles —
      // and the one fact that says whether "back at its prompt" is a job
      // handed over coming back finished, or a turn in a conversation.
      ...(msg.profile ? { profile: String(msg.profile).slice(0, 80) } : {}),
      // The same fact for a session handed its words directly (v7 `task`):
      // whether it had a job, never what the job said.
      ...(msg.tasked === true ? { tasked: true } : {}),
      // WHICH TASK the session is work on (v20, docs/tasks.md): its id, and
      // never the result, which is read below and kept on the task. The feed
      // is read by more people than may see a task.
      ...(typeof msg.taskId === 'string' && TASK_ID_RE.test(msg.taskId) ? { taskId: msg.taskId } : {}),
      // HOW ITS TURN ENDED (v21, docs/engines.md), held to a TurnEnded's own
      // shape; and for a session that moved to another of its member's
      // engines, from which to which and why. Engine names and one of eight
      // reasons: nothing a box can write a sentence of its own into.
      ...(cleanTurn(msg.turn) ? { turn: cleanTurn(msg.turn) } : {}),
      ...(type === 'session.engine' && Object.hasOwn(ENGINES, String(msg.from)) && Object.hasOwn(ENGINES, String(msg.to))
        ? { from: String(msg.from), to: String(msg.to), reason: cleanTurn({ engine: msg.from, reason: msg.reason })?.reason ?? null }
        : {}),
      at: this.now(),
    };
    if (event.event === 'session.engine') {
      // Not about one of its member's engines: not an event at all.
      if (!event.from) return;
      const why = event.reason ? turnWords({ engine: event.from, reason: /** @type {any} */ (event.reason), detail: null, model: null, usage: null, resetsAt: null }) : '';
      event.text = `${why ? `${why} ` : ''}Continuing on ${ENGINES[/** @type {keyof typeof ENGINES} */ (event.to)].says}, from a handoff note in the workspace.`;
      if (event.taskId && this.tasks.onEngine(hostId, event.name, { task: event.taskId, from: event.from, to: String(event.to), reason: event.reason ?? '' })) this.onStateChanged?.();
    }
    if (event.taskId) this.#onTaskSession(hostId, event, msg.result);
    // A SESSION REFUSED A SITE ITS LIST DOES NOT HOLD (protocol 31,
    // docs/egress.md "Told when a site is blocked"). The ring gets the fact
    // in the coordinator's own words and never the site: the feed is read
    // by more people than may see which sites a session asked for, and a
    // box could put anything in its text. The site rides to the session's
    // own person in the push, sealed to their phone or left out (push.js
    // SITE_FIELDS), and only from a box that speaks 31.
    /** @type {Record<string, string>} */
    let blocked = {};
    if (event.event === 'session.egress-blocked') {
      const site = allowSite(msg.site);
      // `siteKind`, not `kind`, which is the message's own (`event`).
      const kind = msg.siteKind === 'http' ? 'http' : msg.siteKind === 'https' ? 'https' : null;
      const speaks = Number(this.registry.get(hostId)?.health?.protocol);
      if (!site || !kind || !(speaks >= EGRESS_ALLOW_PROTOCOL)) return;
      const more = Number.isSafeInteger(msg.more) && msg.more > 0 ? Math.min(msg.more, 9999) : 0;
      // REFUSED FOR THE MACHINE'S OWN NETWORK (protocol 33), not for the
      // list: the site is on it, and its name led to an address there. Said
      // as that, so nobody allows again a site that is already allowed; and
      // believed only from a box that speaks 33, whose proxy has the rule.
      const lan = msg.siteWhy === 'lan' && speaks >= EGRESS_LAN_PROTOCOL;
      event.text = lan ? EGRESS_LAN_BLOCKED_SAYS : EGRESS_BLOCKED_SAYS;
      blocked = { site, siteKind: kind, ...(lan ? { siteWhy: 'lan' } : {}), ...(more ? { more: String(more) } : {}) };
    }
    // A MESSAGE WAITING, TYPED OR DROPPED (protocol 34): the sentence is
    // written HERE, from a count, an address and one word of a fixed few,
    // and anything else a box said about it is not repeated. The box's own
    // `text` is replaced whatever it was: this is the one place a message's
    // sender is named to the people who read the feed, and a box that could
    // word it could name anybody it liked as having said anything. A box
    // under 34 has no message to report, so its word for one is not kept.
    if (MESSAGE_EVENTS.includes(event.event)) {
      const speaks = Number(this.registry.get(hostId)?.health?.protocol);
      const said = messageEventText(event.event, msg);
      if (!said || !(speaks >= SEND_PROTOCOL)) return;
      event.text = said;
    }
    // A SESSION'S CHECKPOINTS ARE NOT BEING PUSHED (protocol 35). A code from
    // a fixed list and never the box's sentence, for the reason
    // `session.engine` carries a reason and not a text: this goes to a lock
    // screen and into a feed more people read than may see the repository.
    // The words are this coordinator's, one per code; an unknown code, or
    // any code from a box under 35, is not an event at all.
    if (event.event === 'session.checkpoint-failed') {
      const speaks = Number(this.registry.get(hostId)?.health?.protocol);
      const said = checkpointEventText(msg);
      if (!said || !(speaks >= CHECKPOINT_PROTOCOL)) return;
      event.text = said;
    }
    // AN MCP TASK FOLLOWING THIS MESSAGE OR SESSION is told, from the event
    // and not from the ring, which a busy fleet can roll past between two of
    // its client's polls (mcp-tasks.js). After the checks above, so what it
    // is told is what the feed believed.
    if (this.#onMcpTaskEvent(hostId, event, msg)) this.onStateChanged?.();
    // A TEMPORARY MACHINE THAT HAS FINISHED IS COSTING MONEY, and that is the
    // one sentence its owner needs more than "done". The host cannot know it
    // is temporary — the registry does, from the provision that made it — so
    // the text is completed here, where both halves are in hand.
    const ephemeral = Boolean(this.registry.get(hostId)?.ephemeral);
    if (event.event === 'session.ready' && ephemeral) {
      event.text = `${event.text || 'is back at its prompt'}. This is a temporary machine, and it keeps running, and costing, until it is stopped or its time is up.`;
    }
    // WHICH QUESTION, carried alongside rather than into the event.
    //
    // The host has always sent this and this method has always dropped it,
    // which is why a notification could say what a session was asking and not
    // which asking it was. An answer needs the id — the host refuses one aimed
    // at a question that has since been replaced — and the two buttons need to
    // know which digit each of them types.
    //
    // NOT ON `event`, deliberately. That object goes into the ring, which is
    // served by /api/events and read back by every phone the scoping rules let
    // through; push is filtered to the session's owner a few lines into
    // #notify, and this is the narrower of the two audiences. Putting it on the
    // event would widen who can see it for no reader that wants it there.
    const prompt = promptForPush(msg.prompt);
    // Bounded: a coordinator is not a log server, and an unbounded array in a
    // Durable Object is a memory leak with a long fuse.
    //
    // AND SHARED OUT. One ring with the oldest out meant any host's frames
    // pushed out the coordinator's own records, and 200 of them erased the
    // fleet's only history of who enrolled and revoked what. So a host's news
    // displaces its own oldest once it holds HOST_EVENTS_EACH, and hosts' news
    // displaces hosts' once together they hold HOST_EVENTS: whatever hosts
    // send, the coordinator's records keep the rest of the ring (#makeRoom).
    this.#makeRoom(event);
    this.events.push(event);
    if (this.events.length > 200) this.events.splice(0, this.events.length - 200);
    // Persisted by whoever owns storage — a file on a box, DO storage in the
    // Worker. The ring used to be RAM only, so "a phone that was asleep can
    // catch up" was false the moment anything restarted.
    this.onEvents?.();

    this.log.info(`coordinator: ${hostId} ${event.event}${event.name ? ` ${event.name}` : ''}`);
    // BACK AT ITS PROMPT IS NEWS TWICE AND NOISE OTHERWISE. A session that was
    // handed a job (a task or a profile) coming back is the "done" both beta testers
    // asked for; a session on a temporary machine coming back is a bill
    // still running. A turn in a conversation somebody is driving by hand is
    // neither — they are looking at it — and a buzz per turn is how the one
    // notification that matters gets switched off with the rest. The ring
    // keeps all of them; only the phone is selective.
    const worth = event.event !== 'session.ready' || Boolean(event.profile) || event.tasked === true || ephemeral;
    // WHO SENT A MESSAGE THAT WAS NEVER TYPED is who is told (#notify), so
    // the box's word for them goes along, held to an address's shape.
    const sender = event.event === 'session.message-dropped' ? senderAddress(msg.by) : null;
    if (this.push && worth && NOTIFIABLE.has(event.event) && this.#mayPush(hostId, event)) await this.#notify(event, prompt, blocked, sender);
  }

  /**
   * May a box's session event, or a change in its health (#onHostState),
   * buzz a phone now? The ring has it either way.
   *
   * EVERY OTHER THING A BOX MAKES THE FLEET SAY HAS A BOUND, and this had
   * none: a fault is announced once an hour (#onHostState), a reserved name's
   * request once per REFUSAL_EVERY_MS (holderJoin), and a session event once
   * per frame. A box chooses its frames, and naming a session it does not
   * hold leaves the event unattributed, which is every admin device (#notify).
   * 610 frames from one member's box were 598 pushes to the admin's phone,
   * and on a fleet using the relay the whole of its 600 an hour, so another
   * member's real question from their own box was refused for the rest of
   * the hour (fifth Workers audit).
   *
   * THE SAME NEWS ONCE PER HOST_PUSH_QUIET_MS, per box, session and kind. The
   * watcher speaks on a transition and polls every twenty seconds, so it
   * cannot say one kind twice about one session sooner than two polls apart:
   * it has to see the session leave that state in between. The window is
   * shorter than two polls, so only a repeat no honest box sends waits.
   *
   * AND HOST_PUSHES_EACH IN ANY HOUR PER PERSON, across all of their boxes,
   * because one member may hold 25 (hosts.js) and a bound per box was the
   * same bound twenty-five times. The person is the one the box acts for
   * (actsFor, on its registry entry); an operator's box acts for nobody in
   * particular and an admin's runner for the fleet, so each of those is
   * bounded by its own name, which keeps an operator's twenty boxes from
   * sharing one allowance.
   *
   * Counted only for what is about to be sent, and remembered only for as
   * long as it bounds anything, as #hostStateSaidAt is: a pass sweeps out
   * what has aged past its window, so each map holds at most what was pushed
   * inside it.
   *
   * @param {string} hostId @param {{ event: string, name: string }} event
   */
  #mayPush(hostId, event) {
    const now = this.now();
    const key = `${hostId}\n${event.name}\n${event.event}`;
    if (now - (this.#pushedAt.get(key) ?? -Infinity) < HOST_PUSH_QUIET_MS) return false;
    const person = this.registry.get(hostId)?.actsFor;
    const who = person && !this.#isOperator(person) ? person : `host:${hostId}`;
    const recent = (this.#pushesBy.get(who) || []).filter((t) => now - t < HOST_PUSH_WINDOW_MS);
    if (recent.length >= HOST_PUSHES_EACH) {
      this.#pushesBy.set(who, recent);
      this.log.warn(`coordinator: ${hostId} ${event.event} ${event.name} kept and not pushed: ${who} has had ${recent.length} in the last hour`);
      return false;
    }
    for (const [k, at] of this.#pushedAt) if (now - at >= HOST_PUSH_QUIET_MS) this.#pushedAt.delete(k);
    for (const [k, times] of this.#pushesBy) if (now - times[times.length - 1] >= HOST_PUSH_WINDOW_MS) this.#pushesBy.delete(k);
    this.#pushedAt.set(key, now);
    recent.push(now);
    this.#pushesBy.set(who, recent);
    // Spent where storage can see it (serialisePushLimits).
    this.onStateChanged?.();
    return true;
  }

  /** When each box's last push about each session, of each kind, was sent (#mayPush). @type {Map<string, number>} */
  #pushedAt = new Map();
  /** When each person's, or operator box's, pushes in the last hour were sent (#mayPush). @type {Map<string, number[]>} */
  #pushesBy = new Map();

  /**
   * The hour's allowances already spent, for storage: each person's pushes
   * (#mayPush) and the pool losses said to each (#poolLost).
   *
   * THEY LIVED ONLY IN MEMORY, and a Durable Object is rebuilt on every
   * deploy and whenever it is evicted between messages. So HOST_PUSHES_EACH
   * and POOLS_LOST_EACH were each an allowance per rebuild rather than per
   * hour, and the relay's 600 an hour that they share out was as safe as the
   * object was long-lived (seventh audit).
   *
   * Only the times still inside their window, and at most
   * MAX_PUSH_LIMIT_ROWS of each, the most recently spent first. A person
   * dropped past that starts their hour again after a rebuild, which is what
   * everybody did before this was kept. The 30-second repeat quiet and the
   * hour's quiet on a host's fault are not here: the first is over before a
   * rebuild matters, and the second is read from the event ring as well
   * (#onHostState).
   *
   * THE STORAGE SAID TO BE DISCONNECTED goes with them (#storageLostSay):
   * its hour's quiet and allowance, as the pools', and whether its recovery
   * is still to be said, which a rebuild would otherwise forget, leaving a
   * person told their storage was out and never told it came back. At most
   * MAX_STORAGE_LOST_ROWS, the most recently said first.
   *
   * @returns {{ pushes: Array<[string, number[]]>, poolsLost: Array<[string, number]>, storageLost: Array<[string, { at: number, name: string, open: boolean, hosts: string[] }]> }}
   */
  serialisePushLimits() {
    const now = this.now();
    const pushes = [...this.#pushesBy]
      .map(([who, times]) => /** @type {[string, number[]]} */ ([who, times.filter((t) => now - t < HOST_PUSH_WINDOW_MS)]))
      .filter(([, times]) => times.length)
      .sort((a, b) => b[1][b[1].length - 1] - a[1][a[1].length - 1])
      .slice(0, MAX_PUSH_LIMIT_ROWS);
    const poolsLost = [...this.#poolLostSaidAt]
      .filter(([, at]) => now - at < POOL_LOST_QUIET_MS)
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_PUSH_LIMIT_ROWS);
    const storageLost = [...this.#storageLost]
      .filter(([, v]) => storageRowLive(v, now))
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, MAX_STORAGE_LOST_ROWS)
      .map(([k, v]) => /** @type {[string, { at: number, name: string, open: boolean, hosts: string[] }]} */ ([k, { at: v.at, name: v.name, open: v.open, hosts: [...v.hosts] }]));
    return { pushes, poolsLost, storageLost };
  }

  /**
   * Back from storage, each row checked as if a stranger wrote it, and only
   * what is still inside its window.
   *
   * @param {unknown} saved
   */
  restorePushLimits(saved) {
    const now = this.now();
    const rows = (/** @type {unknown} */ list) => (Array.isArray(list) ? list.slice(0, MAX_PUSH_LIMIT_ROWS) : []);
    const at = (/** @type {unknown} */ t, /** @type {number} */ window) => typeof t === 'number' && Number.isFinite(t) && t <= now && now - t < window;
    const s = /** @type {any} */ (saved);
    for (const row of rows(s?.pushes)) {
      if (!Array.isArray(row) || typeof row[0] !== 'string' || row[0].length > 260 || !Array.isArray(row[1])) continue;
      const times = row[1].filter((/** @type {unknown} */ t) => at(t, HOST_PUSH_WINDOW_MS)).sort((/** @type {number} */ a, /** @type {number} */ b) => a - b).slice(-HOST_PUSHES_EACH);
      if (times.length) this.#pushesBy.set(row[0], times);
    }
    for (const row of rows(s?.poolsLost)) {
      if (!Array.isArray(row) || typeof row[0] !== 'string' || row[0].length > 520 || !row[0].includes('\n') || !at(row[1], POOL_LOST_QUIET_MS)) continue;
      this.#poolLostSaidAt.set(row[0], row[1]);
    }
    // A person, an address and an SR for a key, and the rest of the row only
    // in the shapes #storageLostSay writes.
    for (const row of Array.isArray(s?.storageLost) ? s.storageLost.slice(0, MAX_STORAGE_LOST_ROWS) : []) {
      if (!Array.isArray(row) || typeof row[0] !== 'string' || row[0].length > 600 || row[0].split('\n').length !== 3) continue;
      const v = row[1];
      if (!v || typeof v !== 'object' || typeof v.open !== 'boolean' || !at(v.at, STORAGE_OPEN_MS) || !storageRowLive(v, now)) continue;
      if (typeof v.name !== 'string' || !v.name || v.name.length > 80 || /[\u0000-\u001f\u007f]/.test(v.name)) continue;
      const hosts = Array.isArray(v.hosts) ? v.hosts.filter((/** @type {unknown} */ h) => typeof h === 'string' && h.length > 0 && h.length <= 64).slice(0, 4) : [];
      this.#storageLost.set(row[0], { at: v.at, name: v.name, open: v.open, hosts });
    }
  }

  /**
   * Whether each person's Xen Orchestra has Fleetwright's reconnect
   * watchdog, for storage: what the job that last learned it said, when,
   * and from which box (#learnWatchdog). The most recently learned first,
   * and at most MAX_XO_WATCHDOGS of them.
   *
   * ITS OWN KEY, because it outlives everything else here. A setup job is
   * forgotten after a day (serialiseSetups) and a pool loss said is forgotten
   * after an hour (serialisePushLimits); the watchdog's being on a Xen
   * Orchestra is true until somebody reinstalls it, and the push that needs
   * the answer comes months after the setup that learned it.
   *
   * @returns {Array<[string, { watchdog: XoWatchdogState, at: number, hostId: string }]>}
   */
  serialiseXoWatchdogs() {
    return [...this.#xoWatchdogs].sort((a, b) => b[1].at - a[1].at).slice(0, MAX_XO_WATCHDOGS);
  }

  /**
   * Back from storage, each row checked as if a stranger wrote it: an owner
   * and address for a key, a word from the fixed list, a time that has
   * happened, a box's name.
   *
   * @param {unknown} saved
   */
  restoreXoWatchdogs(saved) {
    if (!Array.isArray(saved)) return;
    const now = this.now();
    for (const row of saved.slice(0, MAX_XO_WATCHDOGS)) {
      if (!Array.isArray(row) || typeof row[0] !== 'string' || row[0].length > 520 || !row[0].includes('\n')) continue;
      const v = row[1];
      if (!v || typeof v !== 'object' || !XO_WATCHDOG_STATES.includes(v.watchdog)) continue;
      if (typeof v.at !== 'number' || !Number.isFinite(v.at) || v.at > now || typeof v.hostId !== 'string' || v.hostId.length > 64) continue;
      this.#xoWatchdogs.set(row[0], { watchdog: v.watchdog, at: v.at, hostId: v.hostId });
    }
  }

  /**
   * A job on a box learned whether a Xen Orchestra has the reconnect
   * watchdog, and said so in its progress: kept, by the job's owner and the
   * address, so the push about a pool that Xen Orchestra loses can say
   * whether it should come back on its own (#poolLost).
   *
   * THE BOX CANNOT TELL AT THE TIME. A pool's loss is seen with the fleet's
   * limited token, and plugins are an admin's to list; setup, which has the
   * admin sign-in for a minute, learns it and used to throw the answer away
   * with the job. So it is learned here, from the one job that knows, and
   * kept past the job.
   *
   * FROM THE BOX RUNNING THE JOB, FOR THE JOB'S OWNER (#onSetupProgress
   * already held it to that), and about the address the box names: the same
   * trust the box's health frames get for `xo[].address`. What a false
   * answer could do is word one push wrongly, towards a Reconnect button
   * that was there anyway.
   *
   * @param {string} hostId @param {string|null} owner @param {any} msg
   */
  #learnWatchdog(hostId, owner, msg) {
    if (!owner) return;
    const watchdog = XO_WATCHDOG_STATES.includes(msg?.watchdog) ? /** @type {XoWatchdogState} */ (msg.watchdog) : null;
    const address = typeof msg?.address === 'string' && msg.address.length <= 260 && XO_ADDRESS_RE.test(msg.address) ? msg.address : null;
    if (!watchdog || !address) return;
    const key = `${owner}\n${address}`;
    // The oldest answer goes when the store is full, never the one just given.
    if (!this.#xoWatchdogs.has(key) && this.#xoWatchdogs.size >= MAX_XO_WATCHDOGS) {
      this.#xoWatchdogs.delete([...this.#xoWatchdogs].sort((a, b) => a[1].at - b[1].at)[0][0]);
    }
    this.#xoWatchdogs.set(key, { watchdog, at: this.now(), hostId });
    this.onStateChanged?.();
  }

  /**
   * A host changed state. Say so, once, in words about what it means.
   *
   * @param {string} hostId
   * @param {{ from: string, to: string, reason: string, reasonCode?: string, fault?: string }} moved
   */
  async #onHostState(hostId, moved) {
    // NOT AGAIN, FOR THE SAME REASON, WITHIN THE HOUR.
    //
    // The registry's memory of a host's previous state is reset by `connect()`,
    // so every reconnect looks like a fresh transition — and a degraded box
    // reconnects for all the ordinary reasons: a service restart, an update, a
    // socket blip, the coordinator itself being replaced. That is the "cries
    // wolf" failure the watcher's transition rule exists to avoid, arriving
    // through the one path that had no such rule.

    // RECOVERY IS WORTH SAYING TOO. A person told a box is broken and never
    // told it came back checks manually forever after, which is the anxiety
    // this product exists to remove rather than relocate.
    const recovered = moved.to === 'healthy';
    // NOT EVERY TRANSITION IS NEWS, and the registry is right to report them
    // all — deciding what is worth a person's attention is this function's job,
    // not its bookkeeping's.
    //
    // `unknown` is what a host looks like while it is being restarted,
    // including by an update somebody just asked for. Going INTO it says
    // nothing (we lost contact, briefly, on purpose), and coming OUT of it into
    // health is the other half of the same non-event: every connect,
    // every deploy, every restart would ring a phone to say a box is fine.
    //
    // Coming out of unknown into DEGRADED is news, which is why this is not
    // simply "ignore anything touching unknown": a box that reboots and comes
    // back signed out is exactly the thing nobody found out about for thirty
    // hours.
    if (moved.to === 'unknown') return;
    if (moved.from === 'unknown' && recovered) return;

    // SUPPRESSED FROM THE EVENT RING, WHICH SURVIVES A RESTART. The first
    // version of this kept an in-memory map — and the coordinator is a Durable
    // Object that is replaced on every deploy, of which there were six in a
    // day. Every deploy emptied the map and re-announced every standing fault,
    // which is most of what "still spamming" was.
    //
    // The ring is already persisted for exactly this class of question, and a
    // notification we sent IS an event in it, so there is nothing new to store.
    const text = recovered
      ? `${hostId} is reporting normally again.`
      // The reason, verbatim: the registry works hard to make it specific, and
      // a notification saying "degraded" sends somebody to find out what this
      // line already knows.
      : `${hostId} cannot start sessions: ${moved.reason}`;
    // ONCE PER FAULT, WHATEVER THE BOX SAYS ABOUT IT. This matched the whole
    // sentence, and the sentence carries the box's own hub reason: a box
    // sending a new one in every frame was never quiet, and each frame was a
    // record and a push to the admin's phone (third Workers audit). So the
    // fault is the coordinator's words alone (`fault`, registry.js), of which
    // there are a handful: a fault that changes is still news inside the
    // hour, and the box's words changing is not. They still reach the host's
    // row, which the apps show; it is the announcement that waits.
    //
    // And remembered here as well as in the ring, because the ring is not a
    // memory the box cannot touch: its own session events displace its own
    // oldest (#makeRoom), this record among them.
    const kind = recovered ? 'host.recovered' : 'host.degraded';
    const said = recovered ? text : `${hostId} cannot start sessions: ${moved.fault ?? moved.reason}`;
    const key = `${kind}\n${said}`;
    const now = this.now();
    const quiet = now - (this.#hostStateSaidAt.get(key) ?? -Infinity) < HOST_STATE_QUIET_MS
      || this.events.some(
        (e) => e.hostId === hostId && e.event === kind && String(e.text).startsWith(said) && now - e.at < HOST_STATE_QUIET_MS,
      );
    if (quiet) return;
    for (const [k, at] of this.#hostStateSaidAt) if (now - at >= HOST_STATE_QUIET_MS) this.#hostStateSaidAt.delete(k);
    this.#hostStateSaidAt.set(key, now);
    const event = this.record({
      hostId,
      event: kind,
      name: hostId,
      text,
    });
    // `record` writes to the ring; it does not notify. Only host-originated
    // events did, which is part of how this whole class of fact stayed
    // invisible — the coordinator's own observations went to a log and a list
    // nobody opens.
    //
    // AND COUNTED WITH THE BOX'S OTHER PUSHES. The quiet hour above is only as
    // good as `fault` is free of the box's words, and twice now it was not: the
    // hub reason, then the protocol integers, each a new fault per frame and a
    // push per fault to every admin device, outside the allowance the same
    // box's session events were held to (sixth Workers audit). So a health
    // change spends the box's person's, or operator box's, HOST_PUSHES_EACH
    // like any session event, and a fault added later that lets the box's
    // words in is bounded by that rather than by nothing. Keyed by what was
    // said, so a different fault inside HOST_PUSH_QUIET_MS is still news.
    //
    // WITH THE REGISTRY'S ONE WORD FOR THE FAULT (reasonCode), beside the
    // sentence in the body, so a phone can title the notification from it
    // and keep the sentence for the details (docs/design-system.md, "Words").
    // Not on the ring entry: record() keeps a fixed shape, and the word is
    // read from the host's row there.
    if (this.push && NOTIFIABLE.has(event.event) && this.#mayPush(hostId, { event: kind, name: said })) {
      await this.#notify(event, null, moved.reasonCode ? { reasonCode: moved.reasonCode } : {});
    }
  }

  /** When each host's last announcement of each fault was made (#onHostState). */
  #hostStateSaidAt = new Map();

  /**
   * A box's look at the pools it holds a token for, from its health frame.
   * A pool Xen Orchestra stopped showing is said to its owner; a pool that
   * shows again after that is said too.
   *
   * WHY IT HAPPENS, AND WHY IT IS WORTH A PUSH. Xen Orchestra keeps one
   * connection to each pool master, and when a master restarts, moves or
   * changes its certificate that connection can stay disconnected, or stuck
   * connecting, with nothing visibly wrong: Xen Orchestra answers and shows
   * no pool. The fleet's machines on that pool cannot be made or reached
   * until somebody signs in as admin and reconnects its servers. The person
   * asked for the fleet to notice and offer that, rather than finding out
   * when something they started fails.
   *
   * ONLY WHAT A BOX THAT MAY ACT FOR THE OWNER SAYS (xoFor), as for every
   * other use of `xo[]`: a box another member enrolled could otherwise put a
   * pool of theirs on this person's phone, with a Reconnect button that
   * opens the admin sign-in.
   *
   * ONLY A LOOK THAT GOT AN ANSWER. `reachable: false` is the box unable to
   * reach Xen Orchestra, which is its network's news and not the pool's;
   * null is cannot tell. Neither is evidence a pool is gone (C-5).
   *
   * AND ONLY AFTER POOL_LOST_AFTER_MS, by the box's `missingFor`, a duration
   * so the two clocks need not agree: a master restarting for an update is
   * gone for a minute or two and back by itself, and saying so would be the
   * cry of wolf that gets the real one ignored. A box that sees no pools at
   * all and remembers none sends no duration, so for that one the fleet
   * counts from the first frame it saw it in.
   *
   * @param {string} hostId
   */
  async #onPoolsSeen(hostId) {
    const host = this.registry.get(hostId);
    if (!host?.health) return;
    const now = this.now();
    /** @type {Set<string>} */
    const empty = new Set();
    /** @type {Set<string>} */
    const out = new Set();
    const owners = new Set((host.health.xo ?? []).map((/** @type {any} */ e) => String(e?.owner || '').toLowerCase()));
    for (const owner of owners) {
      if (owner.length > 254 || !emailOf(owner)) continue;
      for (const e of xoFor(host, owner)) {
        const address = String(e?.address || '');
        const pools = /** @type {any} */ (e).pools;
        if (e?.reachable !== true || !Array.isArray(pools) || address.length > 260 || !XO_ADDRESS_RE.test(address)) continue;
        const missing = Array.isArray(/** @type {any} */ (e).missing) ? /** @type {any[]} */ (/** @type {any} */ (e).missing) : [];
        // The same look says what storage it sees disconnected: the same
        // trust, the same answer from Xen Orchestra (#onStorageSeen).
        await this.#onStorageSeen(hostId, owner, address, e, pools.length > 0 && !missing.length, out);
        if (pools.length && !missing.length) {
          await this.#poolBack(hostId, owner, address, pools.length);
          continue;
        }
        const said = Number(/** @type {any} */ (e).missingFor);
        let missingFor = Number.isFinite(said) && said >= 0 ? said : null;
        if (missingFor === null && !pools.length) {
          const key = `${hostId}\n${owner}\n${address}`;
          const since = this.#poolsEmptySince.get(key)?.since ?? now;
          this.#poolsEmptySince.set(key, { since, seen: now });
          empty.add(key);
          missingFor = now - since;
        }
        if (missingFor !== null && missingFor >= POOL_LOST_AFTER_MS) await this.#poolLost(hostId, owner, address, pools.length, missing);
      }
    }
    // Remembered only while this box keeps seeing it, and swept once nothing
    // has refreshed it within the hour (a box that went away).
    for (const [k, v] of this.#poolsEmptySince) {
      if ((k.startsWith(`${hostId}\n`) && !empty.has(k)) || now - v.seen >= POOL_LOST_QUIET_MS) this.#poolsEmptySince.delete(k);
    }
    // And each storage repository's own count, the same way: a frame from
    // this box that no longer lists it out, or a look that did not reach Xen
    // Orchestra, starts it again.
    for (const [k, v] of this.#storageOutSince) {
      if ((k.startsWith(`${hostId}\n`) && !out.has(k)) || now - v.seen >= POOL_LOST_QUIET_MS) this.#storageOutSince.delete(k);
    }
  }

  /**
   * Storage Xen Orchestra has not had connected on all its hosts, from one
   * look by a box: said once it has been out for STORAGE_LOST_AFTER_MS, and
   * said to be back when a box that saw it out sees it connected again.
   *
   * ASKED FOR, beside the pools' push: "Just like we have the reconnect
   * watchdog for pools have watchdog for hosts followed by sr[s]", and for
   * storage "Both, and a button too": the watchdog plugs a connection by
   * itself, this push is for when that has not worked, and its Reconnect
   * opens the same reconnect the pools' does, whose last step plugs storage.
   *
   * READ AS `missing` IS READ (#onPoolsSeen calls this only for a look a
   * box may make for the owner, xoFor, that reached Xen Orchestra). The box
   * lists an SR as `storage: [{ id, name, out, of }]` only when some of its
   * connections (PBDs) are unplugged and it can see them all; an SR whose
   * connections its token cannot see is cannot tell, and not listed (C-5).
   *
   * BY EACH SR'S OWN COUNT. The box sends `storageFor`, how long the longest
   * has been out, which is that SR's when it is the only one listed. With
   * several, the coordinator does not know which one that is, so each is
   * counted from the first frame of this box's that listed it, and a push
   * never says a repository was out for fifteen minutes on the strength of
   * another's.
   *
   * BACK ONLY FROM A BOX THAT SAW IT OUT, and only from a look in which
   * every pool shows. The box lists nothing when all is connected, and a box
   * from before storage was read lists nothing ever, as does any box whose
   * pool has gone missing along with its storage: none of those is evidence
   * the storage came back. A box that listed this SR out and now does not,
   * with all its pools in sight, is.
   *
   * @param {string} hostId @param {string} owner @param {string} address
   * @param {any} e the box's `xo[]` entry
   * @param {boolean} whole whether every pool this look knows of shows
   * @param {Set<string>} counted the counts this frame kept (#onPoolsSeen sweeps the rest)
   */
  async #onStorageSeen(hostId, owner, address, e, whole, counted) {
    const now = this.now();
    const listed = narrowStorage(e?.storage);
    const said = Number(e?.storageFor);
    const longest = listed.length === 1 && Number.isFinite(said) && said >= 0 ? said : 0;
    /** @type {typeof listed} */
    const due = [];
    for (const s of listed) {
      const k = `${hostId}\n${owner}\n${address}\n${s.id}`;
      const since = this.#storageOutSince.get(k)?.since ?? now;
      this.#storageOutSince.set(k, { since, seen: now });
      counted.add(k);
      if (Math.max(now - since, longest) >= STORAGE_LOST_AFTER_MS) due.push(s);
    }
    if (due.length) await this.#storageLostSay(hostId, owner, address, due);
    if (!whole) return;
    const prefix = `${owner}\n${address}\n`;
    const still = new Set(listed.map((s) => s.id));
    const back = [...this.#storageLost]
      .filter(([k, v]) => k.startsWith(prefix) && v.open && v.hosts.includes(hostId) && !still.has(k.slice(prefix.length)));
    if (back.length) await this.#storageBack(hostId, owner, address, back);
  }

  /**
   * Say storage is disconnected: once per person, address and SR per
   * POOL_LOST_QUIET_MS, and no more than POOLS_LOST_EACH of them per person
   * in that hour, as #poolLost says pools for the same reasons. Several SRs
   * due in one look are one push.
   *
   * @param {string} hostId @param {string} owner @param {string} address
   * @param {Array<{ id: string, name: string, out: number, of: number }>} due
   */
  async #storageLostSay(hostId, owner, address, due) {
    const now = this.now();
    const keyOf = (/** @type {{ id: string }} */ s) => `${owner}\n${address}\n${s.id}`;
    for (const [k, v] of this.#storageLost) if (!storageRowLive(v, now)) this.#storageLost.delete(k);
    // A second box seeing one already said may say it is back as well.
    for (const s of due) {
      const row = this.#storageLost.get(keyOf(s));
      if (row?.open && !row.hosts.includes(hostId) && row.hosts.length < 4) row.hosts.push(hostId);
    }
    let fresh = due.filter((s) => now - (this.#storageLost.get(keyOf(s))?.at ?? -Infinity) >= POOL_LOST_QUIET_MS);
    if (!fresh.length) return;
    const theirs = [...this.#storageLost].filter(([k, v]) => k.startsWith(`${owner}\n`) && now - v.at < POOL_LOST_QUIET_MS);
    const left = POOLS_LOST_EACH - theirs.length;
    if (fresh.length > left) {
      this.log.warn(`coordinator: ${hostId} says ${address} lost storage, ${fresh.length - Math.max(left, 0)} kept quiet: ${owner} has had ${theirs.length} in the last hour`);
      fresh = fresh.slice(0, Math.max(left, 0));
      if (!fresh.length) return;
    }
    for (const s of fresh) {
      // OPEN UNTIL IT IS SEEN CONNECTED, so the recovery is said once, and
      // bounded per person: their oldest open loss goes first.
      const open = [...this.#storageLost].filter(([k, v]) => k.startsWith(`${owner}\n`) && v.open).sort((a, b) => a[1].at - b[1].at);
      if (open.length >= POOLS_LOST_EACH) open[0][1].open = false;
      this.#storageLost.set(keyOf(s), { at: now, name: s.name, open: true, hosts: [hostId] });
    }
    this.onStateChanged?.();

    // WHAT IS OUT, as a person would say it, and how much of it. Never that
    // the watchdog will fix it: it already had fifteen minutes to.
    const minutes = Math.round(STORAGE_LOST_AFTER_MS / 60_000);
    const one = fresh.length === 1 ? fresh[0] : null;
    const where = one
      ? one.of === 1 ? 'on its host' : one.out === one.of ? `on any of its ${one.of} hosts` : `on ${one.out} of its ${one.of} hosts`
      : 'on all of their hosts';
    const text = `Xen Orchestra at ${address} has not had ${spokenList(fresh.map((s) => s.name))} connected ${where} for ${minutes} minutes, as ${hostId} sees it. Reconnect plugs ${one ? 'it' : 'them'} in again.`;
    // THE OWNER'S, and the box's share of the ring, as a pool's loss is.
    this.record({ event: 'xo.storage-lost', hostId, name: address, actor: owner, text });
    await this.#pushPool(owner, {
      title: one ? `${one.name} is disconnected` : `${fresh.length} storage repositories are disconnected`,
      body: text,
      data: { kind: 'storage-lost', name: `storage-lost-${address}`, hostId, address },
    }, { reconnect: true });
  }

  /**
   * Say storage said to be disconnected is connected again, once, under the
   * same `name` as the loss so Android replaces the one with the other.
   *
   * @param {string} hostId @param {string} owner @param {string} address
   * @param {Array<[string, { name: string, open: boolean }]>} back
   */
  async #storageBack(hostId, owner, address, back) {
    for (const [, v] of back) v.open = false;
    this.onStateChanged?.();
    const names = back.map(([, v]) => v.name);
    const text = `${spokenList(names)} ${names.length === 1 ? 'is' : 'are'} connected on all ${names.length === 1 ? 'its' : 'their'} hosts again.`;
    this.record({ event: 'xo.storage-back', hostId, name: address, actor: owner, text });
    await this.#pushPool(owner, {
      title: 'Storage back',
      body: text,
      data: { kind: 'storage-back', name: `storage-lost-${address}`, hostId, address },
    });
  }

  /**
   * Say a pool is gone from Xen Orchestra: once per person and address per
   * POOL_LOST_QUIET_MS, however many of their boxes hold it.
   *
   * KEYED BY OWNER AND ADDRESS, NOT BY BOX. Two boxes holding one pool see
   * it go together, and two pushes about one pool is one too many. Quiet
   * from the ring, which survives a deploy, and from a map, which survives
   * the box's own session events displacing the record (#onHostState says
   * both at more length).
   *
   * AND NO MORE THAN POOLS_LOST_EACH ADDRESSES PER PERSON IN THE HOUR. The
   * addresses are the box's word: a box a member enrolled can name any
   * number of them for its own person, and every push goes to the admins'
   * phones as well as theirs.
   *
   * @param {string} hostId @param {string} owner @param {string} address
   * @param {number} shown how many pools the box still sees there
   * @param {any[]} missing the pools it saw before and no longer does
   */
  async #poolLost(hostId, owner, address, shown, missing) {
    const key = `${owner}\n${address}`;
    const now = this.now();
    const quiet = now - (this.#poolLostSaidAt.get(key) ?? -Infinity) < POOL_LOST_QUIET_MS
      || this.events.some((e) => e.event === 'xo.pool-lost' && e.actor === owner && e.name === address && now - e.at < POOL_LOST_QUIET_MS);
    if (quiet) return;
    for (const [k, at] of this.#poolLostSaidAt) if (now - at >= POOL_LOST_QUIET_MS) this.#poolLostSaidAt.delete(k);
    const theirs = [...this.#poolLostSaidAt.keys()].filter((k) => k.startsWith(`${owner}\n`));
    if (theirs.length >= POOLS_LOST_EACH) {
      this.log.warn(`coordinator: ${hostId} says ${address} lost a pool, kept quiet: ${owner} has had ${theirs.length} in the last hour`);
      return;
    }
    this.#poolLostSaidAt.set(key, now);
    this.onStateChanged?.();
    // OPEN UNTIL IT SHOWS AGAIN, so the recovery is said once. Bounded per
    // person as the announcements are: their oldest open loss goes first.
    const open = [...this.#poolsLost].filter(([k]) => k.startsWith(`${owner}\n`));
    if (open.length >= POOLS_LOST_EACH) this.#poolsLost.delete(open.sort((a, b) => a[1] - b[1])[0][0]);
    this.#poolsLost.set(key, now);

    // WHAT IS GONE, by the names the box remembers, as a person would say
    // them: Xen Orchestra answers, so it is never said to be down.
    const names = missing.slice(0, 3)
      .map((m) => String(m?.name || m?.id || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 80))
      .filter(Boolean);
    const gone = names.length < Math.min(missing.length, 3)
      ? `${missing.length} of its pools`
      : missing.length <= 2
        ? names.join(' and ')
        : `${names[0]}, ${names[1]} and ${missing.length === 3 ? names[2] : `${missing.length - 2} more`}`;
    // AND WHETHER IT SHOULD COME BACK BY ITSELF, when a job on a box learned
    // it (#learnWatchdog): asked for, "has to be a better way, is this a
    // known issue?", about a push that sent a person to press Reconnect on a
    // Xen Orchestra whose watchdog was about to do it. With the watchdog on
    // it, the push says to wait and what it is when waiting does not help;
    // without, that nothing will try and where both fixes are; and when no
    // job has looked, what it always said. "Should", for `loaded` as for
    // `added`: `added` is on its disk and was never seen loaded, and `loaded`
    // is what setup saw the day it ran (C-5).
    const them = shown === 0 || missing.length !== 1 ? 'them' : 'it';
    const usually = `Reconnecting its servers usually brings ${them} back.`;
    const known = this.#xoWatchdogs.get(key)?.watchdog ?? null;
    const then = known === 'absent'
      ? `This Xen Orchestra has no reconnect watchdog, so nothing will try on its own. Reconnect from the pool’s page brings ${them} back, and Add the reconnect watchdog there makes this fix itself next time.`
      : known
        ? `${usually} Its reconnect watchdog should bring ${them} back by itself within a few minutes. If this stays, it is something the watchdog leaves to a person: a refused password, a pool already connected through another server, or the pool master itself.`
        : usually;
    const text = shown === 0
      ? `Xen Orchestra at ${address} answers ${hostId} but shows none of its pools. ${then}`
      : `Xen Orchestra at ${address} answers ${hostId} but no longer shows ${gone}. ${then}`;
    // THE OWNER'S, so other members do not see it (visibleEvents), and the
    // box's share of the ring, because the box chooses when it happens
    // (hostReported).
    this.record({ event: 'xo.pool-lost', hostId, name: address, actor: owner, text });
    await this.#pushPool(owner, {
      title: shown === 0 ? `${address} shows no pools` : missing.length === 1 && names.length ? `${address} no longer shows ${names[0]}` : `${address} no longer shows ${missing.length} pools`,
      body: text,
      data: { kind: 'pool-lost', name: `pool-lost-${address}`, hostId, address },
    }, { reconnect: true });
  }

  /**
   * Say a pool is back, once, after it was said to be gone: a person told a
   * pool is missing and never told it returned checks by hand forever after
   * (#onHostState). The same `name` as the loss, so where a platform
   * collapses by name the good news replaces the bad.
   *
   * @param {string} hostId @param {string} owner @param {string} address @param {number} shown
   */
  async #poolBack(hostId, owner, address, shown) {
    const key = `${owner}\n${address}`;
    const last = this.events.filter((e) => (e.event === 'xo.pool-lost' || e.event === 'xo.pool-back') && e.actor === owner && e.name === address).at(-1);
    if (!this.#poolsLost.has(key) && last?.event !== 'xo.pool-lost') return;
    this.#poolsLost.delete(key);
    const text = `Xen Orchestra at ${address} shows ${shown === 1 ? 'its pool' : `${shown} pools`} to ${hostId} again.`;
    this.record({ event: 'xo.pool-back', hostId, name: address, actor: owner, text });
    await this.#pushPool(owner, {
      title: 'Pools back',
      body: text,
      data: { kind: 'pool-back', name: `pool-lost-${address}`, hostId, address },
    });
  }

  /**
   * A pool's news, to its owner's phones and the admins' (#devicesOf), as a
   * holder's request is (#pushHolderAsk).
   *
   * DRAWN BY THE APP, the loss and the recovery alike. On Android a push
   * with a category is handed to the app to draw and one without is drawn
   * by the system, and a notification the system drew does not replace one
   * the app drew under the same name: "Pools back" would sit under the loss
   * instead of taking its place.
   *
   * THE RECONNECT BUTTON, only where it can be pressed: reconnecting needs
   * the admin sign-in and only an admin may run `xosetup`. So a loss goes to
   * an admin's phones with the button and to a member's without it, the
   * member's own pool included: the admins are the ones who can reconnect
   * it, and their phones are the ones that get something to press.
   *
   * @param {string} owner @param {{ title: string, body: string, data: Record<string, string> }} message
   * @param {{ reconnect?: boolean }} [opts]
   */
  async #pushPool(owner, message, { reconnect = false } = {}) {
    if (!this.push) return;
    const devices = this.#devicesOf(owner);
    if (!devices.length) return;
    const admins = reconnect ? devices.filter((d) => !d.clientId || Boolean(this.clients.clients.get(d.clientId)?.admin)) : [];
    const others = devices.filter((d) => !admins.includes(d));
    try {
      if (admins.length) await this.push.send(admins, { ...message, category: POOL_RECONNECT_CATEGORY, drawnByApp: true });
      if (others.length) await this.push.send(others, { ...message, drawnByApp: true });
    } catch (e) {
      this.log.warn(`coordinator: push failed: ${/** @type {Error} */ (e).message}`);
    }
  }

  /** Since when each box has seen no pools at an address, for a box that sends no duration (#onPoolsSeen). @type {Map<string, { since: number, seen: number }>} */
  #poolsEmptySince = new Map();
  /** When each person's last word about each address's pools being gone was said (#poolLost). @type {Map<string, number>} */
  #poolLostSaidAt = new Map();
  /** The losses said and not yet followed by a recovery, by person and address (#poolBack). @type {Map<string, number>} */
  #poolsLost = new Map();
  /** Whether each person's Xen Orchestra has the reconnect watchdog, by person and address, as the last job to learn it said (#learnWatchdog). @type {Map<string, { watchdog: XoWatchdogState, at: number, hostId: string }>} */
  #xoWatchdogs = new Map();
  /** Since when each box has listed each storage repository out, by box, person, address and SR (#onStorageSeen). @type {Map<string, { since: number, seen: number }>} */
  #storageOutSince = new Map();
  /**
   * The storage said to be disconnected, by person, address and SR: when it
   * was last said, its name for the recovery, whether that recovery is still
   * to be said, and which boxes saw it out (#storageLostSay, #storageBack).
   * @type {Map<string, { at: number, name: string, open: boolean, hosts: string[] }>}
   */
  #storageLost = new Map();

  /**
   * Record something the coordinator itself did, as opposed to something a
   * host reported.
   *
   * Enrolment and revocation belong in the same stream as sessions starting
   * and stopping: when somebody asks "how did that machine get in", the answer
   * should be in one place and not in a log nobody kept.
   *
   * @param {{ event: string, hostId?: string|null, name?: string|null, text?: string|null, fingerprint?: string, actor?: string|null, verb?: string|null, url?: string|null }} entry
   */
  record(entry) {
    const event = {
      hostId: entry.hostId ?? 'coordinator',
      event: String(entry.event),
      name: entry.name ?? null,
      text: entry.text ?? (entry.fingerprint ? `fingerprint ${entry.fingerprint}` : null),
      // WHO, and WHAT THEY ASKED FOR. Both were already in hand and both were
      // thrown away: every intent arrives carrying a verified email since
      // sign-in, and it was forwarded to a host and forgotten. So the fleet
      // could tell you a session stopped and never who stopped it.
      actor: entry.actor ?? null,
      verb: entry.verb ?? null,
      url: entry.url ?? null,
      at: this.now(),
    };
    this.#makeRoom(event);
    this.events.push(event);
    if (this.events.length > 200) this.events.splice(0, this.events.length - 200);
    this.log.info(`coordinator: ${event.event}${event.hostId !== 'coordinator' ? ` ${event.hostId}` : ''}`);
    this.onEvents?.();
    return event;
  }

  /**
   * Make room in the ring for one more entry from whoever this one is from,
   * at the expense of that writer's own oldest when they hold their share.
   *
   * A host's news: its own oldest once it holds HOST_EVENTS_EACH, any host's
   * once hosts together hold HOST_EVENTS (#onHostEvent says why). Its health
   * changes count here too, written by record() from #onHostState, because
   * the box chooses how often they happen (hostReported).
   *
   * AND A PERSON'S RECORDS, the same way. The coordinator's own share had no
   * bound per writer, and several of its records are written at a member's
   * request: every pin minted is an `enrol.minted`, minting never fails (the
   * twentieth waiting pin drops the minter's own oldest), so 200 of them
   * from one member replaced every enrolment, revocation and approval in
   * memory and in storage, and a rebuilt Fleet loaded only the mints (third
   * Workers audit). So whoever an entry names as its actor keeps at most
   * ACTOR_EVENTS_EACH, and what they do next displaces their own. An
   * operator's records are the fleet's, as an operator's boxes are
   * (actsFor).
   *
   * RECORDS NAMING NOBODY were left out as no one person's share to spend,
   * and some of them are written at a member's request: a phone
   * re-registering without its push key and then with it, a box re-keyed
   * with a pin bound to it, a temporary host going away. Each cycled the
   * whole ring from one member's credential (fourth Workers audit). The ones
   * a member asks for now name them; what still names nobody keeps
   * ACTOR_EVENTS_EACH of each kind, so no one kind of it, `host.retired` or
   * one added later, can be the whole ring.
   *
   * The ring is what #saveEvents stores, so a share kept here is kept there.
   *
   * @param {{ hostId: string, event: string, actor?: string|null }} event
   */
  #makeRoom(event) {
    /** @type {any} */
    let drop = null;
    if (hostReported(event)) {
      const mine = this.events.filter((e) => hostReported(e) && e.hostId === event.hostId);
      const hosts = this.events.filter(hostReported);
      drop = mine.length >= HOST_EVENTS_EACH ? mine[0] : hosts.length >= HOST_EVENTS ? hosts[0] : null;
    } else if (event.actor) {
      const who = String(event.actor).toLowerCase();
      if (this.#isOperator(who)) return;
      const theirs = this.events.filter((e) => !hostReported(e) && String(e.actor || '').toLowerCase() === who);
      if (theirs.length >= ACTOR_EVENTS_EACH) drop = theirs[0];
    } else {
      const same = this.events.filter((e) => !hostReported(e) && !e.actor && e.event === event.event);
      if (same.length >= ACTOR_EVENTS_EACH) drop = same[0];
    }
    if (drop) this.events.splice(this.events.indexOf(drop), 1);
  }

  /**
   * A refused host connection, which reaches the ring only when it is news.
   *
   * Every failed proof used to be recorded. Trying costs nothing: the upgrade
   * needs no credential, and a host id nobody enrolled is refused at a Map
   * lookup, before any nonce or signature. So 200 made-up names replaced the
   * whole stored ring, enrolments and revocations included, and the loss
   * outlived a restart; 50 filled every member's catch-up page with names the
   * stranger chose. Measured against the real Durable Object in the security
   * audit of the Workers, run 1.
   *
   * A stranger is a line in the log and nothing more: there is no host to
   * report on, and the ring is for things that happened to this fleet. A host
   * that IS enrolled (a bad signature, a stale challenge) is news its
   * operator wants, but once per REFUSAL_EVERY_MS says it as well as a
   * hundred times does, and the number of enrolled hosts bounds the rest.
   *
   * A REVOKED ROW IS A STRANGER TOO. Its row is kept thirty days so the 401
   * can say "revoked", every retired runner leaves one, and none of them is
   * counted against the live-host ceiling, so "the number of enrolled hosts"
   * was not what bounded this: each row was one more ring entry every ten
   * minutes for anybody holding the names, which every member is shown in
   * host.retired. Thirty cycled the stored ring in about seventy minutes in
   * the second Workers audit. The revocation is already in the ring.
   *
   * @param {string} hostId
   * @param {string} reason
   */
  recordRefusal(hostId, reason) {
    const id = String(hostId || '');
    const row = this.hostIds.get(id);
    if (!row || row.revokedAt) {
      this.log.warn(`coordinator: refused a connection for ${id || '(no host id)'}: ${reason}`);
      return null;
    }
    const now = this.now();
    if (now - (this.#refusedAt.get(id) ?? -Infinity) < REFUSAL_EVERY_MS) return null;
    for (const [other, at] of this.#refusedAt) if (now - at >= REFUSAL_EVERY_MS) this.#refusedAt.delete(other);
    this.#refusedAt.set(id, now);
    return this.record({ event: 'host.refused', hostId: id, text: reason });
  }

  /** When each enrolled host's last refusal was recorded (recordRefusal). */
  #refusedAt = new Map();

  /**
   * @param {Record<string, any>} event
   * @param {{ id: string, kind: string, answers: string, category: string }|null} [prompt]
   *   what the session is asking, when it is asking something answerable
   * @param {Record<string, string>} [extra]  data the event does not carry:
   *   a host's reasonCode, or the site a session was refused (sealed only)
   * @param {string|null} [sender]  for a message that was never typed, the
   *   address its box says sent it (senderAddress)
   */
  async #notify(event, prompt = null, extra = {}, sender = null) {
    // WHOSE SESSION THIS IS, resolved from the registry rather than carried on
    // the event, because the host does not send it. A session the fleet has not
    // heard of yet, or one nobody is recorded as having started, is
    // unattributed — which everywhere else in this file means "the fleet's,
    // which is to say the admin's".
    //
    // FROM THE BOX THAT SENT IT. This took the first claim on the name in the
    // whole fleet, and names are not unique across one: an event from the
    // second box holding `build` went to whoever owned `build` on the first,
    // question and Remote Control link included, and a box holding no such
    // session could put its own words on that person's phone. A box speaks
    // for its own sessions only; naming one it does not hold leaves the event
    // unattributed, which is the admin's devices and nobody else's.
    const claim = event.name
      ? this.registry.findSessions(event.name).find((c) => c.host?.hostId === event.hostId) ?? null
      : null;
    // AND ONLY FOR SOMEBODY THAT BOX MAY ACT FOR. The creator is the box's
    // own word, so a box a member enrolled could name another member as the
    // creator of a session of its own and put its own text, Remote Control
    // link and answer buttons on that member's phone. The registry files a
    // creator a box may not speak for under the one person it does act for
    // when the report arrives (hosts.js believedCreator), so this reads the
    // same answer the listings and the pinned verbs do.
    const owner = claim?.createdBy ?? null;

    // FILTERED FOR WHOSE PHONE IT IS, which it was not.
    //
    // This filtered on revocation alone, so every registered device in the
    // fleet received every session's notification — the session name, the host,
    // and since prompts started carrying the question, the QUESTION. On a lock
    // screen. docs/security.md says a member is "Explicitly NOT trusted to: See
    // or act on another member's sessions", and `list`, `/api/hosts` and
    // `/api/events` all enforce that. Push was a fourth route and was not.
    //
    // It is the worst of the four to have missed. The others require somebody
    // to go and look; this one arrives.
    //
    // A HOST-LEVEL EVENT STILL GOES TO EVERYONE, matching visibleEvents: which
    // machines exist and what state they are in is fleet topology, not
    // somebody's private work, and a box going offline is exactly the thing
    // everybody needs to be told about.
    const devices = event.event === 'session.message-dropped' ? this.#toldOfDrop(claim, sender) : [...this.devices.values()].filter((d) => {
      const client = d.clientId ? this.clients.clients.get(d.clientId) : null;
      // Belt as well as braces: a registration that somehow outlives its
      // credential must not be told what a session is asking.
      if (d.clientId && client?.revokedAt) return false;
      if (!event.name) return true;
      // No clientId means it was registered with the admin token, and an
      // unattributed registration belongs to whoever operates the box — the
      // same rule ownedBy() applies to an unattributed record.
      if (!d.clientId || client?.admin) return true;
      return ownedBy(owner, { email: String(d.actor || '').replace(/^fleet:/, ''), admin: false });
    });
    if (!devices.length) return;
    const body = describeEvent(event);
    // WHICH SITE, for a session refused one (#onHostEvent): said under a
    // seal, and to a phone with no key the event's own words (push.js).
    const site = typeof extra.site === 'string' ? extra.site : null;
    const more = Number(extra.more ?? 0);
    const lan = extra.siteWhy === 'lan';
    try {
      await this.push?.send(devices, {
        // "deb132 on deb132" — a host event's name IS the host, and this
        // template was written for sessions, where the two differ. Reported
        // from a lock screen within minutes of host events shipping.
        title: event.name && event.name !== event.hostId ? `${event.name} on ${event.hostId}` : event.hostId,
        ...(site ? { body: lan ? egressLanBlockedBody(site, more) : egressBlockedBody(site, more), clearBody: body } : { body }),
        // Which two buttons, or none. The senders draw nothing without it.
        ...(prompt ? { category: prompt.category } : {}),
        data: {
          event: event.event,
          name: event.name ?? '',
          hostId: event.hostId,
          url: event.url ?? '',
          // ONLY WHEN THERE IS SOMETHING TO ANSWER. An empty promptId on every
          // host event is four bytes of nothing in a payload both providers cap
          // at 4 KB, and it is also a lie an app would have to test for: a key
          // that is present and empty reads as "answerable, badly" rather than
          // "not that kind of notification".
          //
          // AND ONLY UNDER A SEAL. One message goes to every device here, and
          // a device with no push key is sent it with these three and the
          // answer category taken off (envelopeFor, clearCategory in push.js):
          // read on the way to one phone, they were what a forged push to
          // another needed (docs/security.md, G15).
          ...(prompt ? { promptId: prompt.id, promptKind: prompt.kind, answers: prompt.answers } : {}),
          // What the caller knows and the event does not carry: a host's
          // reasonCode on host.degraded (#onHostState). Nothing, for the rest.
          ...extra,
        },
      });
    } catch (e) {
      // A push provider being down must never take the coordinator with it.
      this.log.warn(`coordinator: push failed: ${/** @type {Error} */ (e).message}`);
    }
  }

  /**
   * Whose phones hear that a message was never typed: its sender's, and its
   * session's person's, and nobody else's. The words were theirs, not the
   * fleet's, so not every admin, and not a registration made with the admin
   * token, which names nobody.
   *
   * WHO SENT IT IS THE BOX'S WORD (the event's `by`), so it is believed only
   * for somebody the coordinator would have let send to this session
   * (scheduler.js mayActOn, the rule `send` itself is held to): a box that
   * names anyone else as the sender puts nothing on their phone. The
   * session's person is its starter for a session that runs as a member,
   * whose creator is the member's account and nobody's phone. A session the
   * box does not hold tells nobody; the ring has the event either way.
   *
   * @param {any} claim  the sending box's claim on the session, or null
   * @param {string|null} sender  senderAddress of the event's `by`
   */
  #toldOfDrop(claim, sender) {
    if (!claim) return [];
    /** @type {Set<string>} */
    const told = new Set();
    const person = senderAddress(typeof claim.member === 'string' && claim.member ? claim.startedBy : claim.createdBy);
    if (person) told.add(person);
    if (sender && mayActOn(claim, { email: sender, members: this.#startsAs({ email: sender }) })) told.add(sender);
    return [...this.devices.values()].filter((d) => {
      const client = d.clientId ? this.clients.clients.get(d.clientId) : null;
      if (!client || client.revokedAt) return false;
      return told.has(String(d.actor || '').replace(/^fleet:/, '').toLowerCase());
    });
  }

  /**
   * One phase of hypervisor onboarding. docs/hypervisors.md.
   *
   * `begin` is placed like anything pinned: the machine the caller chose, or
   * the only one there is. Every later phase goes to the machine that answered
   * `begin`, from the job record, whatever the caller asked for — the sealed
   * sign-in can only be opened there — and only for the person who began it.
   * A job this coordinator does not know is refused in the same words as one
   * that is somebody else's.
   *
   * @param {any} spec
   * @param {Record<string, any>} params
   * @returns {Promise<any>}
   */
  async #setup(spec, params) {
    const phase = String(params.phase);
    const owner = spec.requester?.email ? String(spec.requester.email).toLowerCase() : null;
    // `deploy` is a `begin` too, for a pool with no Xen Orchestra, and so is
    // `watchdog`, for adding the reconnect watchdog to one that predates it:
    // placed the same way, and their jobs recorded the same way.
    // And `pve`, for setting up a Proxmox VE node for a phone that cannot
    // reach it (src/fleet/host/pve-setup.js).
    if (phase === 'begin' || phase === 'deploy' || phase === 'watchdog' || phase === 'pve') {
      if (!params.address) {
        return { ok: false, error: { code: 'bad_params' }, text: phase === 'pve' ? 'Say where the node answers SSH: xosetup pve needs an address.' : `Say where Xen Orchestra answers: xosetup ${phase} needs an address.` };
      }
      // THROUGH THE PHONE: the job runs on the relay's machine, whatever the
      // caller asked for, and the relay is its for as long as it lives. Never
      // over plain HTTP, where the sign-in would cross the phone and this
      // coordinator readable; the machine refuses it too.
      /** @type {import('./relays.js').Relay|null} */
      let relay = null;
      if (params.relay) {
        if (params.plain) {
          return {
            ok: false,
            error: { code: 'relay_plain' },
            text: 'A phone carries only HTTPS: over plain HTTP the sign-in would cross the phone and the fleet readable. Give Xen Orchestra HTTPS first.',
          };
        }
        const claimed = this.relays.claim(params.relay, { owner, device: spec.device ?? null, address: String(params.address), use: 'begin' });
        if (!claimed.ok) return claimed;
        relay = claimed.relay;
      }
      const prefer = relay ? relay.hostId : typeof spec.preferHost === 'string' ? spec.preferHost : '';
      const placement = place(this.registry, { ...spec, preferHost: prefer }, { preferHost: prefer, requester: spec.requester ?? null });
      if (placement.kind !== 'host' || !placement.host) {
        if (relay) this.relays.close(relay.id, 'The machine this relay was for is not connected now, so setup did not begin.');
        return { ok: false, error: { code: placement.code || 'no_hosts', ...(placement.why ? { why: placement.why } : {}) }, text: placement.reason || 'No machine can run the setup.' };
      }
      const hostId = placement.host.hostId;
      /** @type {any} */
      const answer = await this.dispatch({ ...spec, preferHost: hostId, setupRouted: true });
      // A MACHINE OLDER THAN INSTALLING refuses the phase as a value it does
      // not know, in words about a parameter. Said instead as what it is.
      if ((phase === 'deploy' || phase === 'watchdog' || phase === 'pve') && answer?.ok === false && answer?.error?.code === 'bad_params') {
        return {
          ok: false,
          error: { code: 'host_outdated' },
          text: `${hostId} is too old to ${phase === 'deploy' ? 'install Xen Orchestra' : phase === 'pve' ? 'set up Proxmox VE' : 'add the reconnect watchdog'}. Update it and ask again.`,
          hostId,
        };
      }
      const job = answer?.xosetup?.job;
      if (answer?.ok !== false && typeof job === 'string' && XOSETUP_JOB_RE.test(job)) {
        this.#pruneSetups();
        this.setups.set(job, { hostId, enrolment: this.#enrolmentOf(hostId), owner, startedAt: this.now(), last: null, activities: [] });
        if (relay) this.relays.bind(relay.id, job);
        this.onStateChanged?.();
      } else if (relay) {
        this.relays.close(relay.id, 'Setup did not begin, so this phone is carrying nothing for it.');
      }
      return answer ? { ...answer, hostId } : answer;
    }
    const job = String(params.job || '');
    const rec = this.setups.get(job);
    if (!rec || rec.owner !== owner) {
      return {
        ok: false,
        error: { code: 'unknown_job' },
        text: 'No setup with that id is running for you. Start again from Add a hypervisor.',
      };
    }
    // NOT TO WHOEVER HOLDS THE NAME NOW. The phase carries the job id, which
    // is what a box shows to be given a holder pin in the owner's name.
    if (!this.#setupOn(job, rec, rec.hostId)) {
      return {
        ok: false,
        error: { code: 'unknown_job' },
        text: `${rec.hostId} has been re-enrolled or removed since this setup began, so the setup ended with it. Start again from Add a hypervisor.`,
      };
    }
    /** @type {any} */
    const answer = await this.dispatch({ ...spec, preferHost: rec.hostId, setupRouted: true });
    // A JOB THAT HAS ENDED needs no relay, whichever phase said so: a policy
    // job reports no progress until it applies, so its status is often the
    // first this coordinator hears of the end.
    if (ENDED_SETUP.has(answer?.xosetup?.state)) this.relays.closeForJob(job, 'The job using this relay ended, so it was closed.');
    return answer ? { ...answer, hostId: rec.hostId } : answer;
  }

  /**
   * A machine that can reach an address through a phone: connected,
   * permanent, and new enough to speak relays. The one asked for when it is
   * one of those; otherwise a healthy one first, then by name, so the same
   * fleet offers the same machine.
   *
   * OFFERED ONLY FROM THE MACHINES THAT MAY ACT FOR WHOEVER ASKED (hosts.js
   * mayActFor), which for an admin is the fleet's own. The setup it carries
   * ends with the admin's Xen Orchestra sign-in sealed to a key that machine
   * made, and the offer was the first permanent box by name, so a box a member
   * enrolled as `aaa-…` was the one both apps put on the button. Named, it is
   * held to the same rule: `begin` is placed by it (scheduler.js), so a relay
   * to a machine that may not act for the person could carry nothing.
   *
   * @param {string|null} prefer @param {string|null} who
   */
  #relayHost(prefer, who) {
    const able = this.registry.reachable().filter((h) => !h.ephemeral && Number(h.health?.protocol) >= RELAY_PROTOCOL);
    const own = able.filter((h) => mayActFor(h, who));
    if (prefer) return own.find((h) => h.hostId === prefer) ?? null;
    own.sort((a, b) => Number(b.state === 'healthy') - Number(a.state === 'healthy') || a.hostId.localeCompare(b.hostId));
    return own[0] ?? null;
  }

  /**
   * A phone opening a relay to an address on its own network, for a pool no
   * machine in the fleet reached. docs/hypervisors.md, "Through the phone".
   *
   * WHO MAY is who may add a hypervisor, an admin, and only from a phone
   * signed in as a person: the break-glass token has no phone to carry it
   * and no name to own it. The relay is this phone's socket; `send` and
   * `close` are that socket's, and the answer is sent down it as well as
   * returned, so both coordinators say the same thing in the same place.
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester
   * @param {string|null} device  the verified credential's id
   * @param {{ address?: unknown, host?: unknown }} ask
   * @param {{ send: (msg: Record<string, unknown>) => void, close: (code: number, reason: string) => void }} phone
   * @returns {{ ok: true, relay: string, hostId: string, address: string, expiresAt: number } | { ok: false, error: { code: string }, text: string }}
   */
  openRelay(requester, device, ask, phone) {
    /** @param {{ ok: false, error: { code: string }, text: string }} r */
    const refuse = (r) => {
      try {
        phone.send({ op: 'closed', error: r.error, text: r.text });
        phone.close(1008, r.error.code);
      } catch { /* the socket is already going */ }
      return r;
    };
    const owner = requester?.email ? String(requester.email).toLowerCase() : null;
    if (!owner || !device) {
      return refuse({ ok: false, error: { code: 'not_signed_in' }, text: 'A relay is carried by the phone of a signed-in person. Sign in on this phone first.' });
    }
    if (!requester?.admin) return refuse({ ok: false, error: { code: 'not_admin' }, text: 'Only this fleet’s admin can add a hypervisor.' });
    const address = typeof ask?.address === 'string' ? ask.address : '';
    if (address.length > 260 || !XO_ADDRESS_RE.test(address)) {
      return refuse({ ok: false, error: { code: 'bad_params' }, text: 'Say where Xen Orchestra answers: a host name or address, with an optional port.' });
    }
    const prefer = typeof ask?.host === 'string' && ask.host ? ask.host : null;
    const host = this.#relayHost(prefer, owner);
    if (!host) {
      return refuse({
        ok: false,
        error: { code: 'no_hosts' },
        text: prefer
          ? `${prefer} cannot work through a phone now: it is offline, older than protocol ${RELAY_PROTOCOL}, or a box a member enrolled for themselves. An offline or older one can be updated and asked again.`
          : `No machine of the fleet’s own can work through a phone yet: each is offline, older than protocol ${RELAY_PROTOCOL}, or a box a member enrolled for themselves. Update one and try again.`,
      });
    }
    const started = this.relays.start({ owner, device, hostId: host.hostId, address, toPhone: phone.send, closePhone: phone.close });
    if (!started.ok) return refuse(started);
    // ON THE RECORD, because it is a connection from inside somebody's network
    // that this coordinator now carries. Who and which machine, not where.
    this.record({ event: 'relay.opened', actor: owner, hostId: host.hostId, text: `${owner}'s phone opened a relay for ${host.hostId}` });
    /** @type {{ ok: true, relay: string, hostId: string, address: string, expiresAt: number }} */
    const ready = { ok: true, relay: started.relay.id, hostId: host.hostId, address, expiresAt: started.relay.expiresAt };
    try {
      phone.send({ op: 'ready', ...ready, maxBytes: RELAY_MAX_BYTES });
    } catch { /* the socket is going; its close ends the relay */ }
    return ready;
  }

  /**
   * A phone away from a pool opening its VM's console through a box that
   * holds the pool (tunnels.js). docs/manage.md, "The console".
   *
   * WHO MAY is the pool's owner, from a phone signed in as them: the box
   * dials only an address it holds THIS person's token for, and is chosen
   * from the boxes that reported holding it, as the page's are (#poolPage).
   * The answer is sent down the socket as well as returned.
   *
   * @param {{ email?: string|null }|null} requester
   * @param {string|null} device
   * @param {{ address?: unknown, machine?: unknown }} ask
   * @param {{ send: (msg: Record<string, unknown>) => void, close: (code: number, reason: string) => void }} phone
   * @returns {{ ok: true, tunnel: string, hostId: string } | { ok: false, error: { code: string }, text: string }}
   */
  openTunnel(requester, device, ask, phone) {
    /** @param {{ ok: false, error: { code: string }, text: string }} r */
    const refuse = (r) => {
      try {
        phone.send({ op: 'closed', error: r.error, text: r.text });
        phone.close(1008, r.error.code);
      } catch { /* the socket is already going */ }
      return r;
    };
    const owner = requester?.email ? String(requester.email).toLowerCase() : null;
    if (!owner || !device) {
      return refuse({ ok: false, error: { code: 'not_signed_in' }, text: 'A console from away is opened by the phone of a signed-in person. Sign in on this phone first.' });
    }
    const address = typeof ask?.address === 'string' ? ask.address : '';
    if (address.length > 260 || !XO_ADDRESS_RE.test(address)) {
      return refuse({ ok: false, error: { code: 'bad_params' }, text: 'Say which pool: the address Xen Orchestra answers on.' });
    }
    // SSH TO A MACHINE OF THEIRS on that pool, when one is named
    // (docs/hypervisors.md, "SSH in the app"): the same boxes, and the box
    // checks the machine is this person's and running before it dials.
    const machine = ask?.machine === undefined || ask?.machine === null || ask?.machine === '' ? null : String(ask.machine);
    if (machine !== null && !/^vm-[0-9a-f]{12}$/.test(machine)) {
      return refuse({ ok: false, error: { code: 'bad_params' }, text: 'Say which machine: its name, vm- and twelve hex digits.' });
    }
    /** @type {Array<{ host: any, reached: boolean }>} */
    const holders = [];
    let older = 0;
    for (const host of this.registry.reachable()) {
      if (host.ephemeral || !Array.isArray(host.health?.xo)) continue;
      const entry = xoFor(host, owner).find((/** @type {any} */ e) => String(e?.address || '') === address);
      if (!entry) continue;
      if (Number(host.health?.protocol) < TUNNEL_PROTOCOL) {
        older += 1;
        continue;
      }
      holders.push({ host, reached: entry.reachable === true });
    }
    if (!holders.length) {
      return refuse({
        ok: false,
        error: { code: older ? 'host_outdated' : 'no_hosts' },
        text: older
          ? `The machines holding your token for ${address} are too old to carry a console from away. Update one and open it again.`
          : `No connected machine holds your token for ${address}, so no console can be carried from away. A machine you approved in your vault for it holds one once it is connected.`,
      });
    }
    // THE ONE THAT LAST REACHED THE POOL, as the page asks first.
    holders.sort((a, b) => Number(b.reached) - Number(a.reached) || a.host.hostId.localeCompare(b.host.hostId));
    const hostId = holders[0].host.hostId;
    const started = this.tunnels.start({ owner, device, hostId, address, machine, toPhone: phone.send, closePhone: phone.close });
    if (!started.ok) return refuse(started);
    this.record({ event: 'console.away', actor: owner, hostId, text: machine ? `${owner} opened SSH to ${machine} from away through ${hostId}` : `${owner} opened a console from away through ${hostId}` });
    try {
      phone.send({ op: 'ready', tunnel: started.tunnel.id, hostId, maxBytes: TUNNEL_MAX_BYTES, ttlMs: TUNNEL_TTL_MS });
    } catch { /* the socket is going; its close ends the tunnel */ }
    this.tunnels.dial(started.tunnel.id);
    return { ok: true, tunnel: started.tunnel.id, hostId };
  }

  /** A message on a phone's console socket. @param {string} tunnel @param {unknown} raw */
  tunnelFromPhone(tunnel, raw) {
    this.tunnels.fromPhone(tunnel, raw);
  }

  /** A phone's console socket closed. @param {string} tunnel */
  tunnelPhoneGone(tunnel) {
    this.tunnels.phoneGone(tunnel);
  }

  /**
   * A web view on a phone whose connections leave from one of the person's
   * machines (browse.js). docs/browse.md.
   *
   * WHAT IT OPENS ON, and who may. A session's own ports, for the person whose
   * session it is, on a box that contains its sessions (`health.browse.
   * sessions`). The box's listed names and the public web, for somebody who
   * administers the box (hosts.js administers), where its owner turned either
   * on. One socket can be both: a session's page that loads what it pulls from
   * elsewhere. Neither, and nothing is opened. Where each connection goes is
   * the box's to decide, every time; this only chooses which rules it is
   * asked to apply. The answer is sent down the socket as well as returned.
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester
   * @param {string|null} device
   * @param {{ host?: unknown, session?: unknown }} ask
   * @param {{ send: (msg: Record<string, unknown>) => void, close: (code: number, reason: string) => void }} phone
   * @returns {{ ok: true, browse: string, hostId: string } | { ok: false, error: { code: string }, text: string }}
   */
  openBrowse(requester, device, ask, phone) {
    /** @param {{ ok: false, error: { code: string }, text: string }} r */
    const refuse = (r) => {
      try {
        phone.send({ op: 'closed', error: r.error, text: r.text });
        phone.close(1008, r.error.code);
      } catch { /* the socket is already going */ }
      return r;
    };
    const owner = requester?.email ? String(requester.email).toLowerCase() : null;
    if (!owner || !device) {
      return refuse({ ok: false, error: { code: 'not_signed_in' }, text: 'A page through a machine is opened by the phone of a signed-in person. Sign in on this phone first.' });
    }
    const hostId = typeof ask?.host === 'string' ? ask.host : '';
    const session = typeof ask?.session === 'string' && ask.session ? ask.session : null;
    if (!hostId || hostId.length > 128 || (session !== null && !SESSION_NAME_RE.test(session))) {
      return refuse({ ok: false, error: { code: 'bad_params' }, text: 'Say which machine, and which of your sessions if it is one.' });
    }
    const entry = this.registry.hosts.get(hostId);
    if (!entry || !entry.connected || !mayActFor(entry, owner)) {
      return refuse({ ok: false, error: { code: 'no_hosts' }, text: `${hostId} is not connected to the fleet now, so no page can go through it.` });
    }
    const health = /** @type {any} */ (entry.health);
    if (!health || Number(health.protocol) < BROWSE_PROTOCOL || !health.browse || typeof health.browse !== 'object') {
      return refuse({ ok: false, error: { code: 'host_outdated' }, text: `${hostId} is too old to open pages for a phone. Update it and open the page again.` });
    }
    const opens = /** @type {{ sessions?: unknown, web?: unknown, hosts?: unknown }} */ (health.browse);
    if (session !== null) {
      // THE PERSON'S OWN SESSION, as the box reported it: not somebody else's,
      // not even for the fleet's admin, because the box opens a session's
      // ports only for the person who started it.
      const row = (Array.isArray(health.sessions) ? health.sessions : []).find((/** @type {any} */ s) => s?.name === session);
      const theirs = row ? String(row.createdBy || '').toLowerCase() : '';
      if (!row || (theirs !== `fleet:${owner}` && theirs !== owner)) {
        return refuse({ ok: false, error: { code: 'not_found' }, text: `${hostId} reports no session of yours called ${session}.` });
      }
      if (row.status !== 'running') {
        return refuse({ ok: false, error: { code: 'not_running' }, text: `${session} is not running, so nothing is listening in it. Resume it first.` });
      }
      if (opens.sessions !== true) {
        return refuse({ ok: false, error: { code: 'not_contained' }, text: `${hostId} does not run sessions in containers, so a session there shares the machine's own addresses and its ports are not opened from a phone.` });
      }
    }
    const listed = Array.isArray(opens.hosts) ? opens.hosts.length : 0;
    const box = administers(entry, requester) && (opens.web === true || listed > 0);
    if (session === null && !box) {
      return refuse({
        ok: false,
        error: { code: 'nothing_to_open' },
        text: administers(entry, requester)
          ? `${hostId} opens no pages: its owner has listed no addresses and has not turned on the web (FLEETWRIGHT_BROWSE_HOSTS, FLEETWRIGHT_BROWSE_WEB).`
          : `Only people who administer ${hostId} open pages through it. A session of yours there can still open its own ports.`,
      });
    }
    const started = this.browses.start({ owner, device, hostId, session, box, toPhone: phone.send, closePhone: phone.close });
    if (!started.ok) return refuse(started);
    // ON THE RECORD: connections from a person's phone now leave from a box.
    // Who, which machine and which session, never which pages.
    this.record({ event: 'browse.opened', actor: owner, hostId, text: `${owner} opened a page through ${hostId}${session ? ` on ${session}` : ''}` });
    try {
      phone.send({
        op: 'ready',
        browse: started.browse.id,
        hostId,
        session,
        // WHAT THE BOX OPENS FOR THIS PERSON, so the screen can say it: its
        // listed names and whether it opens the web, only where those rules
        // apply to them.
        opens: box ? { web: opens.web === true, hosts: Array.isArray(opens.hosts) ? opens.hosts : [] } : null,
        maxBytes: BROWSE_MAX_BYTES,
        maxStreams: BROWSE_MAX_STREAMS,
        ttlMs: BROWSE_TTL_MS,
      });
    } catch { /* the socket is going; its close ends it */ }
    this.browses.ask(started.browse.id);
    return { ok: true, browse: started.browse.id, hostId };
  }

  /** A message on a phone's browse socket. @param {string} browse @param {unknown} raw */
  browseFromPhone(browse, raw) {
    this.browses.fromPhone(browse, raw);
  }

  /** A phone's browse socket closed. @param {string} browse */
  browsePhoneGone(browse) {
    this.browses.phoneGone(browse);
  }

  /** A message on a phone's relay socket. @param {string} relay @param {unknown} raw */
  relayFromPhone(relay, raw) {
    this.relays.fromPhone(relay, raw);
  }

  /** A phone's relay socket closed. @param {string} relay */
  relayPhoneGone(relay) {
    this.relays.phoneGone(relay);
  }

  /**
   * `xoprobe` through a phone: the relay's machine, and only it, reaches the
   * address over the relay. The relay's one probe, whatever the answer, so a
   * relay cannot be turned into a scanner of the phone's network one probe
   * at a time; it may then carry one `begin`.
   *
   * @param {any} spec @param {Record<string, any>} params
   */
  async #probeThrough(spec, params) {
    const owner = spec.requester?.email ? String(spec.requester.email).toLowerCase() : null;
    const claimed = this.relays.claim(params.relay, { owner, device: spec.device ?? null, address: String(params.address), use: 'probe' });
    if (!claimed.ok) return claimed;
    const relay = claimed.relay;
    const host = this.registry.get(relay.hostId);
    if (!host?.connected) {
      const text = `${relay.hostId} is not connected now, so nothing can reach the address through this phone.`;
      this.relays.close(relay.id, text);
      return { ok: false, error: { code: 'host_unavailable', why: 'offline' }, text };
    }
    const outdated = this.#cannotCarry(host, spec);
    if (outdated) {
      this.relays.close(relay.id, outdated.text);
      return outdated;
    }
    /** @type {any} */
    let r;
    try {
      r = await this.send(host, spec, RELAY_PROBE_TIMEOUT_MS);
    } catch (e) {
      r = { ok: false, error: { code: 'host_timeout' }, text: /** @type {Error} */ (e).message };
    } finally {
      this.relays.probed(relay.id);
    }
    const probe = r?.xoprobe && typeof r.xoprobe === 'object' ? { hostId: host.hostId, ...narrowProbe(r.xoprobe), through: 'phone' } : null;
    const text = typeof r?.text === 'string' ? r.text.slice(0, 500) : '';
    return {
      ok: r?.ok !== false,
      hostId: host.hostId,
      ...(probe ? { probes: [probe] } : {}),
      hosts: [{ hostId: host.hostId, ok: r?.ok !== false, text, error: r?.error }],
      text,
    };
  }

  /**
   * Which enrolment of a name this is: its key and when it was let in, so a
   * re-key or a readmission under the same name is a different machine. Null
   * for a host connected without an enrolment, which only tests do.
   *
   * @param {string} hostId
   * @returns {string|null}
   */
  #enrolmentOf(hostId) {
    const enrolled = this.hostIds?.get(hostId);
    if (!enrolled) return null;
    if (enrolled.revokedAt) return 'revoked';
    return `${enrolled.fingerprint}@${enrolled.enrolledAt}`;
  }

  /**
   * Is this job still `hostId`'s, on the enrolment that began it?
   *
   * A setup job's authority was keyed by host name alone, for a day. Any
   * member can mint a pin bound to an existing name, and redeeming it
   * replaces that name's key; the re-keyed box then acted for the member and
   * still passed every name check, so the admin's later phases took it the
   * job id, and with that id it was minted a holder pin in the admin's name,
   * which enrols a machine of operator tier and is sent the fleet's OAuth
   * client secrets. The same check gave it image-report tokens and the
   * admin's phones for its progress. So the job is bound to the key and the
   * moment the name was let in, and a re-key, readmission or revocation of
   * the name ends it here, wherever it is first noticed.
   *
   * @param {string} job @param {any} rec @param {string} hostId
   */
  #setupOn(job, rec, hostId) {
    if (!rec || rec.hostId !== hostId) return false;
    if ((rec.enrolment ?? null) !== this.#enrolmentOf(hostId)) {
      this.#endSetup(job, `${hostId} was re-enrolled since this setup began, so the setup ended.`);
      return false;
    }
    // AND STILL ACTS FOR WHOEVER BEGAN IT. Removing the admin who enrolled a
    // box changes neither its name nor its key, so a live admin's setup on it
    // outlived its tier: the box, now its removed admin's alone, could still
    // write that job's progress and a "done" with nothing behind it to every
    // admin's phone, and mint its report tokens (seventh audit). The holder
    // pin already asked this (#onHolderPin); every frame now does.
    const entry = this.registry.hosts.get(hostId);
    if (entry && !mayActFor(entry, rec.owner)) {
      this.#endSetup(job, `${hostId} no longer acts for whoever began this setup, so the setup ended.`);
      return false;
    }
    return true;
  }

  /** A setup job is over: forgotten, and any relay it held closed. @param {string} job @param {string} why */
  #endSetup(job, why) {
    this.setups.delete(job);
    this.relays.closeForJob(job, why);
    this.onStateChanged?.();
  }

  /** Forget jobs a day old, and keep the map bounded whatever happens. */
  #pruneSetups() {
    const cutoff = this.now() - SETUP_TTL_MS;
    for (const [job, rec] of this.setups) if (rec.startedAt < cutoff) this.setups.delete(job);
    while (this.setups.size >= MAX_SETUPS) this.setups.delete(/** @type {string} */ (this.setups.keys().next().value));
  }

  /** The setup jobs, for storage. @returns {Array<[string, any]>} */
  serialiseSetups() {
    const cutoff = this.now() - SETUP_TTL_MS;
    return [...this.setups.entries()].filter(([, r]) => r.startedAt >= cutoff);
  }

  /**
   * Back from storage, each row checked as if a stranger wrote it: a row that
   * does not have the shape is dropped rather than half-believed.
   *
   * @param {unknown} entries
   */
  restoreSetups(entries) {
    if (!Array.isArray(entries)) return;
    const cutoff = this.now() - SETUP_TTL_MS;
    for (const e of entries.slice(-MAX_SETUPS)) {
      if (!Array.isArray(e) || !XOSETUP_JOB_RE.test(String(e[0])) || !e[1] || typeof e[1] !== 'object') continue;
      const r = e[1];
      if (typeof r.hostId !== 'string' || !(Number(r.startedAt) >= cutoff)) continue;
      const reporter = narrowReporter(r.reporter);
      this.setups.set(e[0], {
        hostId: r.hostId,
        // A row from before jobs were bound to an enrolment has none, and so
        // matches no enrolled machine: its job ends at its next phase.
        enrolment: typeof r.enrolment === 'string' ? r.enrolment : null,
        owner: typeof r.owner === 'string' ? r.owner : null,
        startedAt: Number(r.startedAt),
        last: r.last ? narrowProgress(r.last) : null,
        activities: Array.isArray(r.activities) ? r.activities.filter((/** @type {unknown} */ t) => typeof t === 'string' && /^[0-9a-f]{64,400}$/.test(t)).slice(-4) : [],
        // KEPT ACROSS A RESTART, or a build VM halfway through its install
        // would be refused for the rest of it because the object was evicted.
        ...(reporter ? { reporter } : {}),
        ...(Number.isInteger(r.reporters) && r.reporters > 0 ? { reporters: Math.min(r.reporters, MAX_IMAGE_REPORTERS) } : {}),
        // And the holder pins asked for, which serialiseSetups always wrote
        // and this did not read back, so an eviction gave a job its three again.
        ...(Number.isInteger(r.holderPins) && r.holderPins > 0 ? { holderPins: Math.min(r.holderPins, MAX_HOLDER_PINS + 1) } : {}),
      });
    }
  }

  /**
   * A host says an onboarding job moved. Narrowed, then shown to the job's
   * owner: a Live Activity update on iOS, an ongoing notification on Android,
   * and an ordinary notification on both when it ends.
   *
   * ONLY FROM THE MACHINE RUNNING IT. Any other host naming the job is
   * ignored, so one machine cannot paint progress onto another's setup.
   *
   * @param {string} hostId
   * @param {any} msg
   */
  async #onSetupProgress(hostId, msg) {
    const job = String(msg.job || '');
    const rec = this.setups.get(job);
    if (!rec || !this.#setupOn(job, rec, hostId)) {
      this.log.warn(`coordinator: ${hostId} reported progress for a setup it is not running`);
      return;
    }
    const progress = narrowProgress(msg);
    if (!progress) return;
    rec.last = progress;
    this.onStateChanged?.();
    // What the job learned about the watchdog on the way, kept past the job.
    this.#learnWatchdog(hostId, rec.owner, msg);
    if (ENDED_SETUP.has(progress.state)) {
      this.relays.closeForJob(job, 'The job using this relay ended, so it was closed.');
      // A build VM's token is the job's, and goes with it.
      delete rec.reporter;
    }
    if (!this.push) return;

    const ended = progress.state !== 'running';
    // THE LIVE ACTIVITY: numbers and keys, never words a lock screen should
    // not show — see ActivityUpdate in push.js for why it cannot be sealed.
    // NEWS AT ONCE, THE BAR AT A PACE (ACTIVITY_FILL_EVERY_MS): a change of
    // step, part, build, what the bytes are doing or state is sent now at
    // priority 10; the bar moving, and the megabytes with it, at priority 5,
    // at most every thirty seconds.
    const news = `${progress.step}|${progress.phase}|${progress.state}|${progress.build}|${progress.stage}|${progress.doing}`;
    const fresh = ended || news !== rec.activityNews;
    const due = fresh || this.now() - (rec.activityAt ?? 0) >= ACTIVITY_FILL_EVERY_MS;
    if (rec.activities.length && this.push.activity && due) {
      rec.activityNews = news;
      rec.activityAt = this.now();
      try {
        const r = await this.push.activity(rec.activities, {
          event: ended ? 'end' : 'update',
          state: {
            step: progress.step,
            of: progress.of,
            phase: progress.phase,
            state: progress.state,
            ...(progress.fill === null ? {} : { fill: progress.fill }),
            ...(progress.build === null ? {} : { build: progress.build }),
            ...(progress.stage === null || progress.stages === null ? {} : { stage: progress.stage, stages: progress.stages }),
            ...(progress.doing === null || progress.done === null || progress.total === null ? {} : { doing: progress.doing, done: progress.done, total: progress.total }),
          },
          priority: fresh ? 10 : 5,
          ...(ended ? { dismissAt: this.now() + 15 * 60_000 } : {}),
        });
        if (r.dead.length) rec.activities = rec.activities.filter((t) => !r.dead.includes(t));
      } catch (e) {
        this.log.warn(`coordinator: live activity update failed: ${/** @type {Error} */ (e).message}`);
      }
    }

    const devices = this.#devicesOf(rec.owner);
    // Android draws progress as one ongoing notification the app keeps up to
    // date, so every step goes there. iOS has the Live Activity for that and
    // hears only the end, as an ordinary notification.
    const targets = ended ? devices : devices.filter((d) => d.platform !== 'ios');
    if (!targets.length) return;
    const title = { policy: POLICY_TITLES, deploy: DEPLOY_TITLES, watchdog: WATCHDOG_TITLES, pve: PVE_TITLES, reconnect: RECONNECT_TITLES, setup: SETUP_TITLES }[progress.purpose][progress.state];
    const body = progress.text || `Step ${Math.min(progress.step + 1, progress.of)} of ${progress.of}`;
    try {
      await this.push.send(targets, {
        title,
        body,
        // Android draws progress itself, as one ongoing notification; a tray
        // notification per step would sit on top of it whenever the app is in
        // the background, which is the whole time it matters.
        drawnByApp: true,
        data: {
          kind: 'xosetup',
          // The collapse key both providers read: each step replaces the last.
          name: `xosetup-${job}`,
          job,
          hostId,
          step: String(progress.step),
          of: String(progress.of),
          ...(progress.fill === null ? {} : { fill: String(progress.fill) }),
          ...(progress.build === null ? {} : { build: progress.build }),
          ...(progress.stage === null || progress.stages === null ? {} : { stage: String(progress.stage), stages: String(progress.stages) }),
          ...(progress.doing === null ? {} : { doing: progress.doing, done: String(progress.done), total: String(progress.total) }),
          phase: progress.phase,
          state: progress.state,
          purpose: progress.purpose,
        },
      });
    } catch (e) {
      this.log.warn(`coordinator: push failed: ${/** @type {Error} */ (e).message}`);
    }
  }

  /**
   * The policy job removed a pool's own machine to make it again, and says
   * which, by the name this coordinator gave it (xo-holder.js, ensureHolder).
   *
   * A holder that had joined was an enrolled host under that name, and
   * deleting the VM left the host under Machines for good: "unknown", then
   * "not reporting", beside the new one, with nothing to say why. Asked
   * for: "Recreating holder didn't delete old one". Retired here, as a
   * temporary host that went away is (ephemeralHostRetired), so the row goes.
   *
   * HELD TO THE JOB AND TO THE OWNER. The event comes from the box running
   * the job, on the enrolment that began it, while its owner is in the
   * fleet (#setupOn and the holder pin's checks), and the name is one of a
   * pool's own machine let in for that owner (`holder:<email>`) or enrolled
   * by them, so a box can retire nothing else: not another person's holder,
   * not a box, not itself. A name this coordinator never enrolled, or one
   * already revoked, is nothing to do.
   *
   * @param {string} hostId @param {any} msg
   */
  #onHolderRemoved(hostId, msg) {
    const job = String(msg.job || '');
    const rec = XOSETUP_JOB_RE.test(job) ? this.setups.get(job) : undefined;
    const name = String(msg.hostId || '');
    if (!rec || !this.#setupOn(job, rec, hostId) || !rec.owner || !this.#hasLiveCredential(String(rec.owner).toLowerCase())) {
      this.log.warn(`coordinator: ${hostId} reported a holder removed for a setup it is not running`);
      return;
    }
    if (!HOLDER_ID_RE.test(name) || name === hostId) return;
    const enrolled = this.hostIds?.get(name);
    if (!enrolled || enrolled.revokedAt || enrolled.ephemeral) return;
    const by = String(enrolled.enrolledBy || '');
    const theirs = (by.startsWith('holder:') ? by.slice('holder:'.length) : by).toLowerCase();
    if (theirs !== String(rec.owner).toLowerCase()) {
      this.log.warn(`coordinator: ${hostId} reported ${name} removed, which is not ${rec.owner}'s pool machine`);
      return;
    }
    if (!this.revokeHost(name)) return;
    this.missingSince.delete(name);
    this.record({ event: 'host.retired', hostId: name, text: `the pool’s own machine was removed by ${hostId} to make it again` });
    this.log.info(`coordinator: retired ${name}, removed by ${hostId} to make the pool’s own machine again`);
    this.onStateChanged?.();
  }

  /**
   * A phone registers the push token of the Live Activity it started for a
   * job, so progress reaches the Lock Screen and the Dynamic Island while the
   * app is closed. Answers with where the job has got to, so an activity that
   * starts late starts right.
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester
   * @param {any} body
   */
  registerSetupActivity(requester, body) {
    const job = String(body?.job || '');
    const token = String(body?.token || '').toLowerCase();
    if (!XOSETUP_JOB_RE.test(job) || !/^[0-9a-f]{64,400}$/.test(token)) {
      return { ok: false, error: { code: 'bad_params' }, text: 'That is not a setup job and a Live Activity token.' };
    }
    const owner = requester?.email ? String(requester.email).toLowerCase() : null;
    const rec = this.setups.get(job);
    if (!rec || rec.owner !== owner) {
      return { ok: false, error: { code: 'unknown_job' }, text: 'No setup with that id is running for you.' };
    }
    if (!rec.activities.includes(token)) {
      rec.activities.push(token);
      // A phone that reinstalls or restarts the activity gets a new token;
      // four is more than one person's phones and still bounded.
      if (rec.activities.length > 4) rec.activities.splice(0, rec.activities.length - 4);
      this.onStateChanged?.();
    }
    return { ok: true, job, hostId: rec.hostId, progress: rec.last };
  }

  /**
   * The registered devices of one person, by verified email — or, for null,
   * the operator's: unattributed means the fleet's, here as in #notify.
   *
   * @param {string|null} owner
   */
  #devicesOf(owner) {
    return [...this.devices.values()].filter((d) => {
      const client = d.clientId ? this.clients.clients.get(d.clientId) : null;
      if (d.clientId && client?.revokedAt) return false;
      if (!d.clientId || client?.admin) return owner === null || Boolean(client?.admin) || !d.clientId;
      return String(d.actor || '').replace(/^fleet:/, '').toLowerCase() === owner;
    });
  }

  /**
   * Send a notification on demand, so a person can find out whether push works
   * without waiting for a session to need them at three in the morning.
   *
   * This is the only way to test the delivery chain end to end. Every other
   * notification is a side effect of something happening on a host, so a
   * failure anywhere between the app's registration and the provider is
   * invisible until the moment it matters most and nobody hears it. A button
   * that answers "did that arrive?" turns a silent failure into a question
   * with an answer.
   *
   * @param {string} [token] one device, or every device the requester may
   *   reach if omitted — their own for a member, the whole fleet for an admin
   * @param {{ id?: string, email?: string, admin?: boolean } | null} [requester]
   * @returns {Promise<{ ok: boolean, sent?: number, dead?: number, error?: object, text: string }>}
   */
  async testPush(token, requester = null) {
    const all = [...this.devices.values()].filter((d) => this.deviceReachableBy(d, requester));
    const devices = token ? all.filter((d) => d.token === token) : all;

    if (!devices.length) {
      return {
        ok: false,
        error: { code: 'no_devices' },
        text: token
          ? 'That device is not registered. Open the app and let it register first.'
          : 'No device is registered for push yet.',
      };
    }
    if (!this.push) {
      return { ok: false, error: { code: 'no_pusher' }, text: 'This coordinator has no push sender configured.' };
    }

    try {
      const result = await this.push.send(devices, {
        title: 'Fleetwright',
        body: 'Test notification — push is working.',
        data: { event: 'test', name: '', hostId: '', url: '' },
      });
      if (result.dead?.length) this.pruneDevices(result.dead);

      // THE RELAY SAID NO, which is not "nothing is configured" (C-5): it is
      // configured, it was asked, and it gave a reason, which is said here
      // with its code. Over its cap is the one a person waits out.
      if (!(result.sent > 0) && result.refused) {
        return {
          ok: false,
          sent: 0,
          error: { code: 'relay_refused', relay: result.refused },
          text: result.refused === 'limited'
            ? 'Nothing was sent. The push relay is limiting this fleet for the rest of the hour (limited).'
            : `Nothing was sent. The push relay refused it (${result.refused}). See the coordinator's log and docs/push.md.`,
        };
      }

      // sent: 0 with no error is the interesting case, and it is the one a
      // logging pusher produces — configured to log, so nothing was ever going
      // to arrive. Saying "sent" there would be a lie a person then spends an
      // hour on.
      return result.sent > 0
        ? { ok: true, sent: result.sent, dead: result.dead?.length ?? 0, text: `Sent to ${result.sent} device(s).` }
        : {
            ok: false,
            sent: 0,
            error: { code: 'not_delivered' },
            text:
              result.dead?.length
                ? 'The push provider rejected that token as dead; the registration was removed. Reopen the app to register again.'
                : 'Nothing was sent. This coordinator is logging notifications rather than delivering them — see docs/push.md.',
          };
    } catch (e) {
      return { ok: false, error: { code: 'push_failed' }, text: `Push failed: ${/** @type {Error} */ (e).message}` };
    }
  }

  /**
   * Turn a verified identity into a credential for this device.
   *
   * The ID token is spent here and never stored: everything afterwards uses the
   * client token, so revoking a phone is a local act and no request needs the
   * identity provider to be reachable.
   *
   * @param {{ email: string, name?: string|null, appleSub?: string|null }} who
   *   `appleSub`, from a sign-in Apple signed, is kept on the credential so a
   *   withdrawal at Apple, which names the person by it alone, finds them
   * @param {string} [deviceName]
   */
  async issueClient(who, deviceName) {
    const label = String(deviceName || '').trim() || who.name || who.email;
    // THE FIRST ADMIN OF A FRESH FLEET IS THE PERSON NAMED FOR IT, and only
    // them (decided 2026-12-10). It was the first person to sign in, whoever
    // that was, which on a fleet whose allowlist is a domain made the founding
    // a race any colleague could win; and the admin token was the other way
    // to be one. Both are gone: FLEETWRIGHT_FIRST_ADMIN names an address, and
    // that address's verified sign-in is made admin. Anybody else who signs
    // in first, allowlisted or not, is a member.
    //
    // Not a role system — there are two levels and this is the top one. It is
    // a guardrail against mistakes and against a colleague having a bad day,
    // NOT a security control, because it is enforced inside the coordinator —
    // the component docs/trust.md assumes compromised.
    //
    // AND ADMIN FOLLOWS THE PERSON, NOT THE CREDENTIAL ROW. It was granted to
    // the first credential ever issued and then stuck to that row — so signing
    // out and back in on the same phone DEMOTED THE FLEET'S OWNER: the old row
    // still held admin, hasAdmin() said "taken", and the new credential came
    // out a plain member whose every host removal answered 403. Silently, in
    // the app's case.
    //
    // The email on a credential is verified by the identity provider before it
    // is ever stored, which is exactly what makes it usable as the thing role
    // attaches to. And it deliberately follows across REVOKED rows: revocation
    // exists for lost devices, so an admin whose every phone went signs in as
    // the admin again. Removing a person is two acts: taking them off the
    // allowlist or the invites, so they cannot sign in again, and revoking what
    // they hold, which is the half this object sees. Until they sign in again
    // their machines are not the fleet's (#isOperator), and signing in puts
    // them back (#retier below).
    //
    // everHadAdmin, not hasAdmin: the founding of a fleet happens once.
    // Checking live admins reopened it — revoke the owner's lost phone and the
    // next person to sign in inherited the fleet.
    //
    // RECOVERY is the same setting on a fleet that has had an admin: whoever
    // can deploy names an address that is not an admin, and its next verified
    // sign-in is made admin once, recorded as `admin.recovered`. It replaces
    // the admin token for "nobody can administer this fleet any more", and it
    // asks for what the token never did: a real sign-in by a named person.
    // Spent when used, so a setting left in place does nothing further;
    // naming a different address is a new act and is honoured once more.
    //
    // THE OPERATOR'S RECOVERY ADMIN is a second name beside that one, never
    // in its place. It makes an admin only of a fleet that HAS had one and
    // lost them: a fleet still waiting for its founder is founded by its
    // founder, and a name the operator gave first would otherwise have
    // become the founder with nobody told. Used once, and then forgotten
    // (recoveryAdmin above), and recorded as a recovery, never a founding.
    const email = String(who.email || '').toLowerCase().trim();
    const named = this.firstAdmin !== null && email === this.firstAdmin && this.firstAdminUsed !== this.firstAdmin;
    const already = this.clients.emailHasAdmin(email);
    const founding = named && !this.clients.everHadAdmin();
    const recovering = named && !founding && !already;
    const rescue = this.recoveryAdmin !== null && email === this.recoveryAdmin;
    const restored = rescue && !already && !founding && this.clients.everHadAdmin();
    const admin = already || founding || recovering || restored;
    const issued = await this.clients.issue(`${label} (${who.email})`, { admin, email: who.email, appleSub: who.appleSub ?? null });
    // A FULL STORE REFUSES THE SIGN-IN RATHER THAN HALF-COMPLETING IT. The
    // caller already spent their ID token to get here, so this is the one
    // place the refusal has to be legible: minting a credential the save
    // cannot persist is precisely the fleet-wide sign-in failure the ceiling
    // exists to prevent (#351).
    if (issued.ok === false) {
      this.record({
        event: 'clients.full',
        actor: who.email,
        text: issued.code === 'person_full'
          ? `${who.email} could not sign in: they hold as many credentials as one person may`
          : `${who.email} could not sign in: this fleet is holding as many credentials as it can store`,
      });
      return issued;
    }
    const { client, token } = issued;
    // Recorded on the client so an intent can say who sent it without another
    // lookup, and so a revocation list reads as people rather than ids.
    client.email = who.email;
    // Spent only once the credential exists, so a refused sign-in leaves the
    // named address its one go. Stored with the clients (worker/src/fleet-do.js).
    if (founding || recovering) this.firstAdminUsed = this.firstAdmin;
    // The operator's name, spent by this sign-in. Its address goes on the
    // fleet's own allowlist, where its admins can see it and take it off: it
    // was allowed only by being named, and an admin who could not sign in a
    // second time would be no recovery at all.
    if (rescue && admin) {
      this.recoveryAdmin = null;
      if (restored) this.settings.admit(email);
    }
    this.log.info(`coordinator: issued a credential to ${who.email} for ${label}${founding ? ' (admin, named as first)' : recovering || restored ? ' (admin, recovered)' : ''}`);
    if (founding) this.record({ event: 'client.admin', actor: who.email, text: `${who.email} was named as this fleet's first admin, and is its admin` });
    if (recovering) this.record({ event: 'admin.recovered', actor: who.email, text: `${who.email} was named by whoever deploys this fleet, and is now an admin` });
    if (restored) this.record({ event: 'admin.recovered', actor: who.email, text: `${who.email} was named a recovery admin by the operator, at this fleet's request, and is now an admin` });
    if (admin) this.#retier();
    return { token, client: { id: client.id, name: client.name, createdAt: client.createdAt, admin: client.admin } };
  }

  // --- devices -------------------------------------------------------------

  /**
   * Register a phone for push. Keyed by the push address rather than by a
   * device id we mint, because the address is what actually identifies a
   * delivery target — and a reinstall gives the same phone a new one, which
   * should not accumulate as a second registration that fails forever.
   *
   * `token` is the field name and no longer the whole story: FCM is moving to
   * addressing a message by Firebase installation ID, and its `token` field
   * accepts either during the transition. The name is kept because renaming a
   * protocol parameter is a flag day — an old client sending `token` to a new
   * coordinator expecting `fid` fails AFTER the version handshake agreed, which
   * is the worst-shaped failure this protocol has.
   *
   * `pushKey` is the phone's P-256 public key, and supplying it is what makes
   * this device's notifications unreadable to Apple, Google and anything we
   * ever put in between. OPTIONAL, and it has to stay optional: an installed
   * app that predates encryption registers without one and must keep working,
   * which is why the sender falls back rather than refusing. See
   * docs/push-encryption.md.
   *
   * VALIDATED HERE rather than at send time. A key that cannot be imported is
   * a registration that fails on every notification forever, and the moment to
   * say so is while somebody is looking at a settings screen — not silently,
   * hours later, when a session needs an answer.
   *
   * `requester` is who is asking, as the route knows them (the same object
   * testPush and unregisterDevice take); `null` is the admin token. A caller
   * that names only `clientId` is that credential and nothing more.
   *
   * @param {{ platform: string, token: string, actor?: string, clientId?: string, pushKey?: string,
   *   requester?: { id?: string, email?: string, admin?: boolean } | null }} reg
   */
  async registerDevice({ platform, token: given, actor, clientId, pushKey, requester }) {
    if (!['ios', 'android', 'web'].includes(platform)) {
      return { ok: false, error: `unknown platform ${JSON.stringify(platform)}` };
    }
    if (typeof given !== 'string' || !given) return { ok: false, error: 'a push token is required' };
    // THE KEY IS THE CANONICAL TOKEN, never the string as sent — see
    // canonicalPushToken for the alias that got past the check below.
    const token = canonicalPushToken(platform, given);
    if (!token) {
      return { ok: false, error: `that is not ${platform === 'ios' ? 'an APNs device token' : 'an FCM token'}` };
    }
    if (pushKey !== undefined && pushKey !== null && pushKey !== '') {
      const checked = await checkPublicKey(pushKey);
      if (!checked.ok) return { ok: false, error: checked.error };
    }
    const existing = this.devices.get(token);
    // A TOKEN BELONGS TO THE CREDENTIAL THAT REGISTERED IT. Rows are keyed by
    // push token, so any member who learned another phone's token could
    // re-register it under their own credential: the victim's row is
    // replaced, revoking the victim no longer removes it, and revoking the
    // attacker silently kills the victim's push (#351). Refused by name. The
    // admin token has no credential and may re-register anything — and when
    // it does, the row keeps the credential it had, so it stays revocable
    // rather than becoming the unrevocable admin row the same issue names.
    //
    // DECIDED BY deviceReachableBy, the rule testPush and unregisterDevice
    // ask. This had a weaker one of its own that asked only whether the row
    // HAD a credential, so a row the admin token made, which those two refuse
    // to a member, was any member's to re-key: the operator's phone stopped
    // getting the operator's notifications, and went quiet for good when that
    // member was revoked. The same rule also lets a person's new credential
    // take over their own phone's row, which a phone that signed in again and
    // kept its token was refused before.
    //
    // An admin credential does not get its reach-everything here. Removing a
    // member's phone is what the admin seat is for; re-keying it to the admin
    // would send that phone every session in the fleet. So an admin claims
    // what anyone may, plus the rows with no credential, which are the
    // admin's. A row from before credentials that names nobody is refused to
    // the member whose phone it is, and an admin removes it once: nothing here
    // can tell it from the operator's own, which is the row this protects.
    const asker = requester !== undefined ? requester : clientId ? { id: clientId } : null;
    if (existing && asker && !this.deviceReachableBy(existing, existing.clientId ? { ...asker, admin: false } : asker)) {
      return { ok: false, error: 'that push token is registered to another device', code: 'not_yours' };
    }
    const owner = clientId ?? existing?.clientId;
    // WHO ASKED, as the actor of what this request records, so it counts in
    // their share of the ring (#makeRoom). From the credential, never the
    // body: the admin token's registration names nobody.
    const askedBy = clientId ? this.clients.clients.get(clientId)?.email ?? null : null;

    // A CEILING THAT REFUSES RATHER THAN FORGETS, which is the whole difference
    // between this key and the one above it.
    //
    // `mcpClients` is bounded by evicting the oldest row, and that is safe
    // there: a dropped OAuth client gets `invalid_client` and registers again,
    // within the same second, without anybody noticing. Evicting a DEVICE row
    // silently stops somebody's notifications, and this product's entire
    // argument rests on the phone being woken. So the store fills and says so.
    //
    // Only a registration that would actually GROW it is refused. A phone
    // re-registering on the token it already holds replaces a row; a phone
    // whose address changed frees its old row in the sweep below; both are net
    // zero and neither can be locked out by a full fleet. What is refused is a
    // genuinely new phone on a fleet that has run out of room, which is a thing
    // an operator has to be told rather than a thing to absorb.
    const grows = !existing && !(owner && [...this.devices.values()].some((d) => d.clientId === owner));
    if (grows && this.devices.size >= MAX_DEVICES) {
      this.record({
        event: 'devices.full',
        actor: askedBy,
        text:
          `a ${platform} device could not register: this fleet is holding ${MAX_DEVICES} push ` +
          'registrations, which is the most it can store in one record. Remove the phones that ' +
          'have gone before adding another.',
      });
      return {
        ok: false,
        code: 'devices_full',
        error:
          `This fleet is already holding ${MAX_DEVICES} push registrations, which is as many as it can ` +
          'store. An admin can remove the ones that belong to phones that have gone.',
      };
    }

    // A DEVICE THAT HAD A KEY AND CAME BACK WITHOUT ONE is not inherited from —
    // see below, the reason is a reinstall — but it was also not RECORDED, and
    // that is the half #351 named. The row quietly reverts to plaintext
    // notifications and nothing anywhere says so, which is the one shape a
    // security property must never fail in. Whether it is a reinstall (right)
    // or a key that failed to generate this launch (wrong) cannot be told apart
    // from here, so this says what happened and not what it means.
    if (existing?.pushKey && !pushKey) {
      this.record({
        event: 'device.plaintext',
        actor: askedBy,
        text:
          `a ${platform} device re-registered without an encryption key, so its notifications are ` +
          'no longer sealed to it. A reinstall does this and is expected; the same phone doing it ' +
          'twice is not.',
      });
    }

    const device = {
      id: existing?.id ?? this.newId(),
      platform: /** @type {any} */ (platform),
      token,
      ...(actor ? { actor } : !clientId && existing?.actor ? { actor: existing.actor } : {}),
      // WHICH CREDENTIAL THIS BELONGS TO, so revoking a phone can stop the
      // fleet talking to it. Without this a revoked device kept receiving
      // session names — and since prompts started carrying the question, the
      // questions themselves. Revoking a lost phone removed its ability to ASK
      // and left its ability to be TOLD, which is the wrong half.
      ...(owner ? { clientId: owner } : {}),
      // KEPT ONLY WHEN SUPPLIED THIS TIME, never inherited from `existing`.
      //
      // An Android phone that reinstalls loses its private key, because a
      // Keystore entry goes with the app, so carrying the old public key
      // forward would encrypt every future notification to a key nobody
      // holds. The failure would be silent and permanent: delivery succeeds,
      // decryption fails, and the person sees the fallback text forever. An
      // iPhone's Keychain item outlives the app, and the reinstalled app
      // reads it back and sends it again, so it needs nothing carried for it
      // either. What a phone sends is the only key it can vouch for.
      ...(pushKey ? { pushKey } : {}),
      registeredAt: existing?.registeredAt ?? this.now(),
    };
    this.devices.set(token, device);
    // ONE PHONE, ONE ROW. The map is keyed by the push address, so a phone
    // whose address changed leaves its old row behind — and the old row is not
    // obviously dead. FCM keeps accepting a superseded registration token for a
    // while, so the fleet would deliver every notification twice to the same
    // phone until the day FCM finally said UNREGISTERED. Nobody would read that
    // as stale state; they would read it as the fleet being broken.
    //
    // This is not hypothetical: FCM is moving from registration tokens to the
    // Firebase installation ID, and every phone crosses that line once, on the
    // update that changes what it registers.
    //
    // clientId is the credential issued to this phone, so it is the only thing
    // here that identifies the DEVICE rather than the address. Where it is
    // missing the rows are left alone — an unauthenticated registration cannot
    // tell "the same phone" from "a different one", and guessing deletes
    // somebody else's.
    if (owner) {
      for (const [key, other] of this.devices) {
        if (key !== token && other.clientId === owner) {
          this.devices.delete(key);
          this.log.info(`coordinator: dropped superseded ${other.platform} device ${other.id}`);
        }
      }
    }
    this.log.info(`coordinator: registered ${platform} device ${device.id}`);
    return { ok: true, deviceId: device.id };
  }

  /**
   * May this requester act on this device?
   *
   * A device belongs to the credential that registered it and to the person
   * that credential names, so a second phone on the same account counts. One
   * registered with the admin token has no credential and belongs to whoever
   * holds that token. An admin reaches everything — removing other people's
   * devices is what the admin seat is for.
   *
   * THIS USED TO BE NOBODY'S QUESTION. The destructive-route guard covers
   * `/api/hosts/` and `/api/clients/` and never mentioned devices, so any
   * member could unregister any phone by its token, or send a test to every
   * phone in the fleet. Filed as #351; the check lives here so both
   * coordinators ask it the same way.
   *
   * `null` is the break-glass admin token, which the route layer never wraps
   * in a client row.
   *
   * @param {{ clientId?: string, actor?: string }} device
   * @param {{ id?: string, email?: string, admin?: boolean } | null} [requester]
   */
  deviceReachableBy(device, requester = null) {
    if (!requester || requester.admin) return true;
    if (device.clientId && device.clientId === requester.id) return true;
    const email = String(device.actor || '').replace(/^fleet:/, '').toLowerCase();
    return Boolean(email && requester.email && email === requester.email.toLowerCase());
  }

  /**
   * @param {string} token
   * @param {{ id?: string, email?: string, admin?: boolean } | null} [requester]
   * @returns {{ ok: true } | { ok: false, error: { code: 'not_registered' | 'not_yours' } }}
   */
  unregisterDevice(token, requester = null) {
    const device = this.devices.get(token);
    if (!device) return { ok: false, error: { code: 'not_registered' } };
    if (!this.deviceReachableBy(device, requester)) return { ok: false, error: { code: 'not_yours' } };
    this.devices.delete(token);
    return { ok: true };
  }

  /**
   * The credential list, as the requester may see it: everybody's to an admin
   * and the shared token, a member's own devices to a member.
   *
   * It used to be the whole list for anyone signed in, so any member could
   * read every colleague's email, which of them is the admin, and when each
   * phone was last used. Invites are refused to members for exactly that
   * reason (a list of who was invited is a list of colleagues), and /api/hosts
   * and /api/events already answer each person with their own. Filtering
   * rather than refusing keeps the Devices screen, which a member opens to
   * see and remove their own phones.
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester
   */
  clientsFor(requester) {
    const all = this.clients.list();
    if (!requester || requester.admin) return all;
    const mine = String(requester.email || '').toLowerCase();
    return mine ? all.filter((c) => String(c.email || '').toLowerCase() === mine) : [];
  }

  /**
   * The pins waiting to be spent, the same way: all of them to an admin and
   * the shared token, a member's own to a member. Each one names the email
   * of whoever minted it, and its first three digits, so the whole list was
   * the colleague list clientsFor stopped handing out.
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester
   */
  pinsFor(requester) {
    const all = this.enrollment.outstanding();
    if (!requester || requester.admin) return all;
    const mine = String(requester.email || '').toLowerCase();
    return mine ? all.filter((p) => emailOf(p.actor) === mine) : [];
  }

  /**
   * Withdraw a waiting pin, by the id pinsFor lists: any of them for an admin
   * and the shared token, a member's own for a member, so a member cannot
   * learn that a pin they were not shown exists by cancelling it.
   *
   * @param {string} id
   * @param {{ email?: string|null, admin?: boolean }|null} requester
   * @returns {boolean}
   */
  cancelPin(id, requester) {
    const mine = String(requester?.email || '').toLowerCase();
    const gone = this.enrollment.cancel(String(id || ''), (p) => !requester || Boolean(requester.admin) || (Boolean(mine) && emailOf(p.actor) === mine));
    if (!gone) return false;
    this.record({ event: 'enrol.cancelled', actor: requester?.email ?? null, text: `a ${gone.purpose} pin was cancelled by ${requester?.email || 'the admin token'}` });
    return true;
  }

  /**
   * Make a join token: one new permanent machine, under the name the person
   * gives it, joining with nobody there (join-tokens.js).
   *
   * Under the pin's rules: whoever may mint a host pin may mint one, and it is
   * recorded under them. The name must be new to the fleet, revoked rows
   * included. An account, when named, is checked as a pin's is and reaches
   * the box only inside the install line, so with no line to carry it the
   * request is refused before a token exists.
   *
   * @param {{ requester: { email?: string|null, admin?: boolean }|null, body: any, origin: string|null, installUrl: string|null|undefined }} spec
   * @returns {Promise<{ status: number, body: Record<string, any> }>}
   */
  async mintJoinToken({ requester, body, origin, installUrl }) {
    const asked = this.joinTokens.check(body, (hostId) => Boolean(this.hostIds.get(hostId)));
    if (!asked.ok) return { status: asked.status, body: { ok: false, error: { code: asked.code }, text: asked.text } };
    if (asked.runAs !== null && !canInstall({ origin, installUrl })) {
      return { status: 409, body: { ok: false, error: { code: 'no_installer' }, text: RUN_AS_NO_INSTALLER } };
    }
    const actor = requester?.email ? String(requester.email).toLowerCase() : null;
    const made = await this.joinTokens.mint({ hostId: asked.hostId, actor, hours: asked.hours, runAs: asked.runAs });
    if (!made.ok) return { status: made.status, body: { ok: false, error: { code: made.code }, text: made.text } };
    const runsAs = made.runAs ? `, to run as ${made.runAs}` : '';
    this.record({
      event: 'enrol.minted',
      hostId: null,
      actor,
      text: `a join token for a new machine named ${made.hostId} was made by ${actor || 'a credential with no address'}${runsAs}, good for ${asked.hours} hour${asked.hours === 1 ? '' : 's'}`,
    });
    const line = { origin, installUrl, token: made.token, hostId: made.hostId, runAs: made.runAs };
    return {
      status: 200,
      body: {
        ok: true,
        id: made.id,
        // SHOWN ONCE, like every other secret this coordinator issues: only its
        // hash is kept, so nothing can hand it back after this reply.
        token: made.token,
        hostId: made.hostId,
        runAs: made.runAs,
        expiresAt: made.expiresAt,
        install: joinInstallCommand(line),
        cloudInit: joinCloudConfig(line),
      },
    };
  }

  /**
   * The join tokens waiting, as pinsFor answers pins: all of them to an admin,
   * a member's own to a member.
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester
   */
  joinTokensFor(requester) {
    const all = this.joinTokens.outstanding();
    if (!requester || requester.admin) return all;
    const mine = String(requester.email || '').toLowerCase();
    return mine ? all.filter((t) => emailOf(t.actor) === mine) : [];
  }

  /**
   * Withdraw a waiting join token, as cancelPin withdraws a pin.
   *
   * @param {string} id
   * @param {{ email?: string|null, admin?: boolean }|null} requester
   * @returns {boolean}
   */
  cancelJoinToken(id, requester) {
    const mine = String(requester?.email || '').toLowerCase();
    const gone = this.joinTokens.cancel(String(id || ''), (t) => !requester || Boolean(requester.admin) || (Boolean(mine) && emailOf(t.actor) === mine));
    if (!gone) return false;
    this.record({ event: 'enrol.cancelled', actor: requester?.email ?? null, text: `the join token for ${gone.hostId} was cancelled by ${requester?.email || 'the admin token'}` });
    return true;
  }

  /**
   * A machine joining with a join token: `{ token, publicJwk, hostId? }`.
   *
   * The token is the whole of what admits it, so everything that can be
   * refused without spending it is refused first: a name that is not the
   * token's (a typo in a cloud-init file should not cost the token) and a key
   * that is not one. A name that has come to exist since the mint, by a pin,
   * spends it: no later presentation could succeed.
   *
   * @param {any} body
   * @returns {Promise<{ status: number, body: Record<string, any>, revoked?: string }>}
   */
  async enrolJoin(body) {
    const presented = String(body?.token || '');
    const refuse = () => ({
      status: 403,
      body: {
        ok: false,
        error: { code: 'bad_token' },
        text: 'That join token is not one this fleet made, or it has been used, cancelled or has expired. Make another in the app, under Add a machine.',
      },
    });
    if (!JoinTokens.looksLikeToken(presented)) return refuse();
    const waiting = await this.joinTokens.peek(presented);
    if (!waiting) {
      const spent = await this.joinTokens.spentFor(presented);
      return spent ? this.#joinTokenSpentTwice(spent, body?.publicJwk) : refuse();
    }
    const named = body?.hostId === undefined || body?.hostId === null ? '' : String(body.hostId);
    if (named && named !== waiting.hostId) {
      return {
        status: 403,
        body: { ok: false, error: { code: 'wrong_name' }, text: 'That join token was made for a different machine name. Use the name it was made for, or leave the name out.' },
      };
    }
    const key = body?.publicJwk;
    if (!key || key.kty !== 'EC' || key.crv !== 'P-256' || !key.x || !key.y || key.d) {
      return { status: 400, body: { ok: false, error: { code: 'bad_request' }, text: 'expected a P-256 public key, and only its public half' } };
    }
    const token = await this.joinTokens.redeem(presented, { key });
    if (!token) {
      // LOST A RACE to another presentation of the same token, which spent
      // it in the await: answered exactly as a presentation a moment later is.
      const spent = await this.joinTokens.spentFor(presented);
      return spent ? this.#joinTokenSpentTwice(spent, key) : refuse();
    }
    if (this.hostIds.get(token.hostId)) {
      this.joinTokens.unspend(token.id);
      return { status: 409, body: { ok: false, error: { code: 'name_taken' }, text: `${token.hostId} joined the fleet another way since this token was made, so it is spent. Make another for a new name.` } };
    }
    const result = await this.hostIds.enrol({ hostId: token.hostId, publicJwk: key, enrolledBy: token.actor, owner: null, ephemeral: false, madeOn: token.madeOn ?? null });
    if (!result.ok || !result.host) {
      // NOTHING WAS ADMITTED, so presenting it again is not a copy. It is
      // still spent: the fleet's room is what failed, and "make another"
      // is the safe answer once there is some.
      this.joinTokens.unspend(token.id);
      const full = 'code' in result ? result.code : null;
      return { status: full ? 507 : 400, body: { ok: false, error: { code: full ?? 'bad_request' }, text: result.error } };
    }
    // A COPY ARRIVED WHILE THIS ONE WAS BEING WRITTEN (#joinTokenSpentTwice
    // found no host yet to take out): it is taken out now, and this answer
    // is the copy's, because nothing tells which of the two was the machine.
    const spent = this.joinTokens.spent.get(token.id);
    if (spent?.contested) {
      delete spent.contested;
      return this.#joinTokenSpentTwice(spent, null);
    }
    this.record({
      event: 'host.enrolled',
      hostId: token.hostId,
      fingerprint: result.host.fingerprint,
      actor: emailOf(token.actor),
      text: `${token.hostId} joined with the join token ${token.actor || 'a credential with no address'} made for it`,
    });
    return { status: 200, body: { ok: true, hostId: token.hostId, fingerprint: result.host.fingerprint, text: `Enrolled ${token.hostId}.` } };
  }

  /**
   * A join token presented after it was spent: two parties held it, and
   * nothing here can tell which of them is the machine. So the copy is
   * refused, said where the person who made it and the fleet's admins read
   * the events, and the host the first spend admitted is taken out, because
   * it is as likely to be the copy as the machine. A machine lost that way
   * is added again with a new token; a copy left in is somebody else's
   * machine in the fleet under a name the person chose.
   *
   * THE SAME KEY AGAIN IS THE SAME MACHINE, whose answer was lost on the way
   * back, and it is answered as it was the first time. Its key is public, so
   * somebody else presenting it gains a name they cannot sign as.
   *
   * @param {import('./join-tokens.js').SpentJoin} spent
   * @param {any} publicJwk  null for the spend that won, answering for a copy
   * @returns {{ status: number, body: Record<string, any>, revoked?: string }}
   */
  #joinTokenSpentTwice(spent, publicJwk) {
    const enrolled = this.hostIds.get(spent.hostId);
    if (publicJwk && enrolled && !enrolled.revokedAt && enrolled.publicJwk?.x === publicJwk?.x && enrolled.publicJwk?.y === publicJwk?.y) {
      return { status: 200, body: { ok: true, hostId: spent.hostId, fingerprint: enrolled.fingerprint, text: `Enrolled ${spent.hostId}.` } };
    }
    // STILL BEING WRITTEN: the spend that won has not admitted its host yet.
    // The same key is that machine asking again, told to ask once more; any
    // other key marks the spend contested, and the winner takes its own host
    // out the moment it is written (enrolJoin).
    if (publicJwk && !enrolled && spent.key) {
      if (spent.key.x === publicJwk.x && spent.key.y === publicJwk.y) {
        return { status: 409, body: { ok: false, error: { code: 'in_progress' }, text: `${spent.hostId} is joining with this key now. Ask again in a moment.` } };
      }
      spent.contested = true;
    }
    const removed = this.revokeHost(spent.hostId);
    const who = spent.actor || 'a credential with no address';
    this.record({
      event: 'host.refused',
      hostId: spent.hostId,
      actor: emailOf(spent.actor),
      text:
        `the join token ${who} made for ${spent.hostId} was presented again after it had been used, so something other than the machine ` +
        `had a copy of it. ${removed ? `${spent.hostId} was taken out of the fleet, since it may be the copy` : `${spent.hostId} was not in the fleet any more`}. ` +
        'Make a new token for the machine, and keep it out of anything others can read.',
    });
    this.log.warn(`coordinator: the join token for ${spent.hostId} was presented twice; ${removed ? 'revoked it' : 'it was not enrolled'}`);
    return {
      status: 403,
      body: {
        ok: false,
        error: { code: 'token_reused' },
        text: 'That join token was used already, by something else holding a copy of it, so this machine is not let in and the one that was has been taken out. Make a new token in the app.',
      },
      ...(removed ? { revoked: spent.hostId } : {}),
    };
  }

  /**
   * Every enrolled host, to everybody: a phone approving a box for its
   * person's vault needs each host's name, fingerprint and key. Who added a
   * host and whose temporary host it is are emails, and a member is shown
   * them only when they are the member's own. An attribution naming nobody,
   * a repository's runner or a machine image, stays.
   *
   * A member gets the fields a phone shows and nothing else, named here
   * rather than by what is taken out. A record that hid two fields and passed
   * the rest passed every field added after it: the GitHub account id that
   * started somebody else's runner sat beside the owner it hid (seventh
   * audit), and handBackPending named every box of an operator since removed.
   * A runner's actor id is shown to the person whose runner it is.
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester
   */
  enrolledHostsFor(requester) {
    // AND THE PROTOCOL EACH LAST SAID IT SPEAKS, or null when it has not
    // reported since this coordinator started (C-5: cannot tell, not none):
    // the browser's signing page signs for the fleet (protocol 27) only for a
    // box that can check such a signature, and has no other list to read it
    // from (sign-page.js).
    const all = this.hostIds.list().map((h) => {
      const speaks = Number(this.registry.hosts.get(h.hostId)?.health?.protocol);
      return { ...h, protocol: Number.isInteger(speaks) ? speaks : null };
    });
    if (!requester || requester.admin) return all;
    const mine = String(requester.email || '').toLowerCase();
    /** @param {unknown} v `alice@…`, `holder:alice@…`, `actions:owner/repo` */
    const who = (v) => emailOf(String(v || '').replace(/^[a-z]+:/i, ''));
    /** @param {unknown} v */
    const shown = (v) => (!who(v) || who(v) === mine ? v : null);
    return all.map((h) => ({
      hostId: h.hostId,
      fingerprint: h.fingerprint,
      publicJwk: h.publicJwk,
      enrolledBy: shown(h.enrolledBy),
      ...('owner' in h ? { owner: shown(h.owner) } : {}),
      enrolledAt: h.enrolledAt,
      lastSeenAt: h.lastSeenAt,
      revokedAt: h.revokedAt,
      ...('ephemeral' in h ? { ephemeral: h.ephemeral } : {}),
      ...(h.actorId && h.owner && who(h.owner) === mine ? { actorId: h.actorId } : {}),
      protocol: h.protocol,
    }));
  }

  /**
   * A person who withdrew consent at Apple, or deleted their Apple account:
   * everybody whose credentials that Apple user id bought, signed out
   * (revokePerson). `matched` is how many addresses that was, which is none
   * for a person this fleet has never seen sign in with Apple.
   *
   * @param {{ sub?: string|null, email?: string|null }} who @param {string} type
   * @returns {{ matched: number, revoked: number, devices: number, hosts: string[] }}
   */
  withdrawnAtApple({ sub = null, email = null }, type) {
    // BY APPLE'S USER ID FIRST: a withdrawal carries `sub` and no email
    // (Apple, "Processing changes for Sign in with Apple accounts"), and the
    // credentials a person bought by signing in with Apple remember it. The
    // address only where Apple sent one and no credential here has the id,
    // which is a person who signed in before ids were kept.
    const emails = sub ? this.clients.emailsForAppleSub(sub) : [];
    if (!emails.length && email) emails.push(String(email).toLowerCase());
    let revoked = 0;
    let devices = 0;
    /** @type {string[]} */
    const hosts = [];
    for (const address of emails) {
      const r = this.revokePerson(address, `withdrew consent at Apple (${type})`);
      revoked += r.revoked;
      devices += r.devices;
      hosts.push(...r.hosts);
    }
    return { matched: emails.length, revoked, devices, hosts };
  }

  /**
   * Revoke everything belonging to one person.
   *
   * For when the person themselves withdraws consent — revoking this app from
   * their Apple ID settings, or deleting their Apple Account. An admin removing
   * a lost phone revokes one credential; this revokes all of them, because the
   * subject is the person rather than the device: every credential of the
   * address, whichever provider's sign-in bought it.
   *
   * @param {string} email
   * @param {string} why
   */
  revokePerson(email, why) {
    const address = String(email || '').toLowerCase();
    if (!address) return { revoked: 0, devices: 0, hosts: [] };
    let revoked = 0;
    let devices = 0;
    /** @type {string[]} */
    const hosts = [];
    for (const client of [...this.clients.clients.values()]) {
      if (String(client.email || '').toLowerCase() !== address || client.revokedAt) continue;
      const r = this.revokeClient(client.id);
      if (r.revoked) revoked++;
      devices += r.devices;
      hosts.push(...r.hosts);
    }
    if (revoked) {
      this.record({
        event: 'client.withdrawn',
        actor: address,
        text: `${address} ${why}; ${revoked} credential${revoked === 1 ? '' : 's'} revoked`,
      });
    }
    // Their last credential's revocation did this already, and ONCE: run
    // again, every box of the fleet's was asked their work back twice
    // (#forgetOnBoxes), and the hosts it revoked were dropped for an empty
    // list. A person with none left still has their machines taken back. Not
    // an operator leaving the tier: with no credential that works, they were
    // never an operator to begin with.
    if (!revoked) hosts.push(...this.#forgetPerson(address, false));
    return { revoked, devices, hosts };
  }

  /**
   * WHAT THE FLEET GOES ON DOING IN SOMEBODY'S NAME, stopped when they are
   * removed: when they withdraw (revokePerson) and when their last live
   * credential is revoked, which is how an admin removes a member (invites.js).
   *
   * Revoking credentials used to be the whole of it, and the fleet does
   * things for a person without them asking. A wish to keep machines ready
   * was topped up by the next health frame from a box holding their pool: a
   * ticket minted in their name, a machine cloned on their hypervisor, and a
   * new temporary host of theirs joining with the config frame, replaced
   * within a minute whenever one was revoked. So the wish goes, the machines
   * kept for it are ended through vmctl as Keep 0 would end them, their
   * temporary hosts are revoked, and their runner tokens, tickets and
   * waiting runner starts with them.
   *
   * AND THEIR PINS, which admit machines exactly as tickets do, and their
   * unspent MCP sign-in codes, which buy a credential. They were
   * left, so for the rest of each pin's ten minutes a removed member could
   * enrol a host in their own name, re-key one the pin was bound to and
   * readmit one an admin had revoked, and nothing could cancel them (third
   * Workers audit). Saved by onStateChanged, so a restart does not bring
   * them back.
   *
   * @param {string} address  lower case
   * @param {boolean} wasOperator  they were the fleet's operator until this
   *   removal, so every box they enrolled has just left the operator's tier
   * @returns {string[]} the hosts revoked, for the caller to disconnect
   */
  #forgetPerson(address, wasOperator) {
    if (!address) return [];
    const { extra } = /** @type {{ extra: string[] }} */ (this.vmStandby.set(address, { template: '', count: 0, network: null }));
    // As setVmStandby ends them: #vmctl refuses a requester without an email,
    // and its ownership check runs before its first await, so before the
    // hosts are revoked below.
    const person = { email: address, admin: false };
    const stops = extra.map((name) => this.dispatch({ verb: 'vmctl', params: { name, action: 'stop' }, actor: address, requester: person }).catch(() => {}));
    /** @type {string[]} */
    const hosts = [];
    for (const h of this.hostIds.list()) {
      if (h.ephemeral && String(h.owner || '').toLowerCase() === address && this.revokeHost(h.hostId)) hosts.push(h.hostId);
    }
    let changed = extra.length > 0 || hosts.length > 0;
    for (const t of this.runnerTokens.list()) {
      if (!t.revokedAt && String(t.email || '').toLowerCase() === address && this.runnerTokens.revoke(t.id)) changed = true;
    }
    for (const [id, t] of this.runnerTickets.tickets) {
      if (t.owner === address) {
        this.runnerTickets.tickets.delete(id);
        changed = true;
      }
    }
    for (const [hostId, p] of this.runnerStarts) {
      if (String(p.owner || '').toLowerCase() === address) {
        this.runnerStarts.delete(hostId);
        changed = true;
      }
    }
    // What they signed for the fleet to do in their name: it is not theirs to
    // ask any more, so it is not carried. ONCE THE STOPS ABOVE HAVE SETTLED,
    // when there are any: `send` covers an intent with a delegation as it
    // goes out, and a stop that moves on from a box answering "not on these
    // pools" is sent to the next box then. Forgotten in the same breath the
    // stops were sent, only the first box was sent what the person signed to
    // let the fleet end their machines, and a box that takes only signed
    // requests refused the rest, leaving their machines running.
    if (stops.length) {
      void Promise.allSettled(stops).then(() => {
        if (this.delegations.forget(address)) this.onStateChanged?.();
      });
    } else if (this.delegations.forget(address)) changed = true;
    for (const [code, p] of this.enrollment.pending) {
      if (emailOf(p.actor) === address) {
        this.enrollment.pending.delete(code);
        changed = true;
      }
    }
    // AND THEIR JOIN TOKENS, which admit a machine for days rather than
    // minutes: a removed member's token baked into an image would otherwise
    // add a machine in their name a week after they left.
    for (const t of this.joinTokens.outstanding()) {
      if (emailOf(t.actor) === address && this.joinTokens.cancel(t.id)) changed = true;
    }
    // And an MCP sign-in they began, whose code buys a credential for five
    // minutes: one spent after the removal was a working credential again
    // (fourth Workers audit). Held in memory only, so nothing to save.
    for (const [code, c] of this.mcpAuthorizations.codes) {
      if (String(c.email || '').toLowerCase() === address) this.mcpAuthorizations.codes.delete(code);
    }
    // AND THE SETUPS THEY BEGAN, whose box may ask for pins in their name
    // (#onHolderPin). Their own box acts for them once they are removed, so it
    // passed every check and was minted host pins, each admitting a new
    // permanent machine enrolled by somebody no longer in the fleet (fifth
    // Workers audit). #endSetup saves.
    for (const [job, rec] of [...this.setups]) {
      if (String(rec.owner || '').toLowerCase() === address) this.#endSetup(job, `${address} was removed from the fleet, so the setup they began ended.`);
    }
    // And what their setups learned about their Xen Orchestras' watchdogs:
    // a fact about a pool that is no longer the fleet's to say anything about.
    for (const key of [...this.#xoWatchdogs.keys()]) {
      if (key.startsWith(`${address}\n`)) {
        this.#xoWatchdogs.delete(key);
        changed = true;
      }
    }
    // AND AN ADMIN'S BOXES STOP BEING THE FLEET'S, including one that stays
    // connected, whose tier was decided when it connected (#retier), and are
    // asked for back what that tier gave them (#handBack).
    //
    // Asked from the report it made as the fleet's, when there is one that
    // says whose each session is. A connected box can have none: the Worker
    // rebuilds the registry from live sockets on waking, with no reports
    // until each box's next push, and a removal is itself a request that
    // wakes it. Asked from nothing, it was asked to stop nobody and was never
    // asked again (seventh audit), so it owes the hand-back like a box that
    // was away, and pays it from its next report that lists its sessions.
    const handedBack = new Set();
    for (const { entry, person, health } of this.#retier()) {
      if (!entry.connected) continue;
      if (listsSessions(health)) {
        this.#handBack(entry, person, health);
        handedBack.add(entry.hostId);
        continue;
      }
      const enrolled = this.hostIds.get(entry.hostId);
      if (!enrolled) continue;
      enrolled.handBackPending = this.now();
      changed = true;
      this.#recordDemoted(
        entry.hostId,
        'It has not reported its sessions since it connected, so it will be asked to stop other people’s sessions and to forget everybody else’s GitHub, Cloudflare and Claude sign-ins on its next report that lists them, which a box does only if it is honest.',
      );
    }
    // AND THE ONES THAT ARE NOT HERE TO ASK, found from the enrolments rather
    // than the registry. Only a box connected at that moment was asked: one
    // offline was recorded as beyond asking and never asked when it returned,
    // and one the registry did not hold, which after a restart or an eviction
    // is every box that was offline (the Worker rebuilds it from live sockets
    // alone), was not even named (sixth Workers audit). So each owes the
    // hand-back until its first report after it returns, kept on the
    // enrolment, which is the record that survives a restart.
    if (wasOperator) {
      for (const enrolled of this.hostIds.hosts.values()) {
        if (enrolled.revokedAt || enrolled.ephemeral || enrolled.handBackPending) continue;
        if (actsFor(enrolled, (email) => this.#isOperator(email)) !== address) continue;
        if (handedBack.has(enrolled.hostId)) continue;
        enrolled.handBackPending = this.now();
        changed = true;
        this.#recordDemoted(
          enrolled.hostId,
          'It is offline, so it will be asked to stop other people’s sessions and to forget everybody else’s GitHub, Cloudflare and Claude sign-ins the first time it reports in, which a box does only if it is honest.',
        );
      }
    }
    // AND EVERYBODY ELSE'S SETUPS ON A BOX THAT NO LONGER ACTS FOR THEM, said
    // now rather than on the box's next frame (#setupOn), which an offline box
    // may never send: the job would have sat in a state its owner could not
    // cancel, every later phase refused, for the rest of its day.
    for (const [job, rec] of [...this.setups]) {
      const enrolled = this.hostIds.get(rec.hostId);
      const person = enrolled && !enrolled.revokedAt ? actsFor(enrolled, (email) => this.#isOperator(email)) : null;
      if (person !== null && emailOf(rec.owner) !== person) {
        this.#endSetup(job, `${rec.hostId} no longer acts for whoever began this setup, so the setup ended.`);
      }
    }
    // AND THEIR OWN WORK ON THE FLEET'S BOXES, after #retier so a removed
    // admin's boxes, theirs alone now, are not among them: owed by each
    // until the box itself says it is done, the ones away now included.
    if (this.#forgetOnBoxes(address)) changed = true;
    if (changed) this.onStateChanged?.();
    return hosts;
  }

  /**
   * Everybody in the fleet, by address: each one #hasLiveCredential says yes
   * for, which is the test a removal is (revokeClient). For the minter, which
   * serves a vault grant only to a box of somebody on it (#onHostVault). Not
   * the allowlist, which says who may sign in and is a domain on many fleets,
   * and not emailHasAdmin, which counts revoked rows. At most the 150 live
   * credentials clients.js holds, so it needs no bound of its own.
   */
  #members() {
    /** @type {Set<string>} */
    const all = new Set();
    for (const c of this.clients.clients.values()) {
      const email = String(c.email || '').toLowerCase();
      if (!c.revokedAt && email) all.add(email);
    }
    return [...all].sort();
  }

  /** Does anybody hold a credential for this address that still works? @param {string} address */
  #hasLiveCredential(address) {
    for (const c of this.clients.clients.values()) {
      if (!c.revokedAt && String(c.email || '').toLowerCase() === address) return true;
    }
    return false;
  }

  /**
   * Is this person the fleet's operator, whose machines may hold anybody's
   * credentials and whose records and boxes are no one person's share?
   *
   * An admin with a credential that still works. emailHasAdmin alone counts
   * revoked rows, as signing in must (clients.js), and admin rows are never
   * swept, so it stays true for good. It was the whole test, and the allowlist
   * a removal takes someone off is read only at sign-in: an admin removed by
   * revoking every credential they held kept every box they had enrolled as
   * an operator's, sent the fleet's client secrets on each connect and every
   * member's pasted token, and placed for anybody's work, on a machine they
   * still had root on (fourth Workers audit).
   *
   * @param {string} email
   */
  #isOperator(email) {
    const address = String(email || '').toLowerCase().trim();
    return this.clients.emailHasAdmin(address) && this.#hasLiveCredential(address);
  }

  /**
   * Decide again who each connected box acts for, which hostConnected decides
   * once per connection: a box that stays connected kept the tier it had
   * when its person was removed, and kept getting what that tier is sent. Run
   * when a person is removed (#forgetPerson) and when an admin signs in, so a
   * returning admin's boxes are the fleet's again without waiting for a
   * reconnect. The client secrets still arrive only on a connect.
   *
   * A box that is the fleet's again no longer owes a hand-back it was not
   * there for (#forgetPerson), connected or not: it may hold everybody's
   * sign-ins again, and asking it to forget them would undo what the
   * returning admin's fleet relies on.
   *
   * @returns {Array<{ entry: any, person: string, health: any }>} the boxes
   *   that stopped being an operator's, each with the report it made as one
   *   (#handBack)
   */
  #retier() {
    let settled = false;
    for (const enrolled of this.hostIds.hosts.values()) {
      if (!enrolled.handBackPending || actsFor(enrolled, (email) => this.#isOperator(email)) !== null) continue;
      delete enrolled.handBackPending;
      settled = true;
    }
    if (settled) this.onStateChanged?.();
    /** @type {Array<{ entry: any, person: string, health: any }>} */
    const demoted = [];
    for (const entry of this.registry.hosts.values()) {
      const enrolled = this.hostIds.get(entry.hostId);
      if (!enrolled || enrolled.revokedAt) continue;
      const person = actsFor(enrolled, (email) => this.#isOperator(email));
      if (person === entry.actsFor) continue;
      if (entry.actsFor === null && person !== null) demoted.push({ entry, person, health: entry.health });
      this.registry.actFor(entry.hostId, person);
      this.log.info(`coordinator: ${entry.hostId} now acts for ${person ?? 'anybody (an operator’s box)'}`);
    }
    return demoted;
  }

  /**
   * WHAT A BOX HELD AS THE FLEET'S, asked back when it stops being the
   * fleet's. #retier took the tier from a removed admin's box and nothing the
   * tier had sent it: every member's GitHub and Cloudflare link fans out to
   * an operator's box, and their sessions ran there under their own Claude
   * sign-ins. Once the box acted for that admin alone, a member's unlink left
   * it out and its next frame filed their sessions under the admin, so
   * nobody but an admin could reach any of it, on a machine somebody no
   * longer in the fleet has root on (fifth Workers audit).
   *
   * So the fleet asks, while it still knows whose each session was: every
   * session the box reported for somebody else is stopped, and everybody
   * else's sign-ins there are unlinked. Asked by the coordinator, never
   * opened to the members, whose verbs reach only boxes that act for them
   * (SEC-HOST-1). It is a request to a box the removed person controls, so
   * the record says what only the operator can do about the rest: rotate the
   * client secrets the box was sent on every connect, and revoke at the
   * provider. Named in a record with no actor, which every member sees.
   *
   * The box is not revoked. It is the removed person's own machine, the
   * removal of a person is not the removal of their hardware, and an admin's
   * DELETE is one step away; revoking it would also take away the only
   * channel these requests travel on.
   *
   * Asked of a box that is connected, which is the only one anything can be
   * asked of: at the removal, or on its first report after it returns when it
   * was away for the removal (#forgetPerson, onHostMessage).
   *
   * @param {any} entry  its registry entry
   * @param {string} person  who it acts for now
   * @param {any} health  a report made while it was the fleet's, or the first
   *   it made after it returned, as it made it
   * @param {{ back?: boolean, asOf?: unknown }} [how]  `back`: it was away
   *   for the removal; `asOf`: when it stopped being the fleet's, which is
   *   now unless it was away (the enrolment's handBackPending)
   */
  #handBack(entry, person, health, { back = false, asOf = this.now() } = {}) {
    let stopped = 0;
    for (const s of Array.isArray(health?.sessions) ? health.sessions : []) {
      const who = String(s?.createdBy || '').startsWith('fleet:') ? emailOf(s.createdBy) : null;
      if (!who || who === person || typeof s.name !== 'string') continue;
      this.#askBack(entry, 'stop', { name: s.name }, who);
      stopped++;
    }
    // EVERYBODY IN THE FLEET WHEN IT STOPPED BEING THE FLEET'S, AND NOBODY
    // SINCE. Each unlink names its person, so this was every row in the
    // credential store when the debt was paid: a removed admin's box that
    // kept sending reports with no sessions in them put the debt off for as
    // long as it liked, and was then sent the email of everybody who had
    // joined in the meantime, and of everybody removed before it, revoked
    // rows included (eighth audit). It held none of their sign-ins: a box
    // stops being sent anybody's the moment it leaves the operator's tier.
    //
    // So a person is asked for whose credential was live at that moment,
    // read from the rows rather than kept on the enrolment, where a list of
    // emails per box owed would be the store's largest thing
    // (test/do-key-bounds.test.js): issued by then, and not revoked by then.
    // A debt recorded before this knew the moment is `true`, and asks for
    // whoever holds a live credential now, revoked rows still left out.
    const at = typeof asOf === 'number' ? asOf : null;
    const others = new Set();
    for (const c of this.clients.clients.values()) {
      const email = String(c.email || '').toLowerCase();
      if (!email || email === person) continue;
      if (at === null ? c.revokedAt : c.createdAt > at || (c.revokedAt && c.revokedAt <= at)) continue;
      others.add(email);
    }
    for (const email of others) {
      for (const provider of HANDED_BACK_SIGN_INS) this.#askBack(entry, 'unlink', { provider }, email);
    }
    this.#recordDemoted(
      entry.hostId,
      `${back ? 'It came back and was' : 'It was'} asked to stop ${stopped} session${stopped === 1 ? '' : 's'} of other people and to forget everybody else’s GitHub, Cloudflare and Claude sign-ins, which a box does only if it is honest.`,
    );
  }

  /**
   * The record that a removed admin's box is not the fleet's, with what it
   * was or will be asked, and what only the operator and the members can do
   * about the rest. No actor, so every member sees it.
   *
   * @param {string} hostId @param {string} asked
   */
  #recordDemoted(hostId, asked) {
    this.record({
      event: 'host.demoted',
      hostId,
      text:
        `${hostId} is no longer one of the fleet’s own machines: the admin who enrolled it was removed. ${asked} ` +
        'Rotate the GitHub and Cloudflare client secrets it was sent, and anyone who linked an account while it was the fleet’s should revoke that token with the provider.',
    });
  }

  /**
   * One request a box is asked to give something back with, sent and not
   * waited on: the removal that asks it is somebody's request, and a box that
   * never answers must not hold it open (#handBack, #askBackOld).
   *
   * @param {any} entry @param {string} verb @param {Record<string, string>} params @param {string} actor
   */
  #askBack(entry, verb, params, actor) {
    try {
      void this.send(entry, { verb, params, actor }, FANOUT_TIMEOUT_MS).catch(() => {});
    } catch { /* a name this protocol would not carry is not a session to stop */ }
  }

  /**
   * WHAT A REMOVED PERSON LEFT ON THE FLEET'S OWN BOXES, and every one of
   * those boxes told to forget it, the ones away at the time included.
   *
   * Revoking their credentials stopped them asking the fleet for anything and
   * left what they had already asked for: their sessions went on running on
   * the operator's machines under their own Claude sign-in, and the GitHub and
   * Cloudflare accounts they linked stayed on every one of those boxes (seventh
   * audit). What answered that until now asked each CONNECTED box to stop the
   * sessions its last report filed under them and to unlink their three
   * sign-ins, and that left four things running in their name (ninth audit):
   *
   *   - a box away at the removal was never asked, then or when it came back;
   *   - a session the last report did not list was not named, so it kept
   *     running with their Remote Control link, or, ended with its box, was
   *     brought back as them by the box's next boot (sessions.js restore);
   *   - `unlink` left the renewal material, so the box's hourly renewal went
   *     on trading their refresh token with the fleet's client secrets and
   *     wrote a fresh GitHub token back into the row it had just emptied;
   *   - and the request was sent and never checked, so a box that refused it
   *     or never answered was reported as asked, which reads as done.
   *
   * So the removal is a debt each box in the operator's tier owes until the box
   * itself says it is paid. The person goes on the list of removals
   * (#noteRemoval), each such enrolment records the earliest removal it has
   * not confirmed (`forgetFrom`, kept on the enrolment beside handBackPending
   * and saved with it, so a restart keeps it), and the box is asked
   * `forgetperson` for each person it owes (#askForget): now when it is
   * connected, otherwise on its first report after it returns. The box finds
   * the sessions itself, by who started them, so no report of ours has to
   * have listed them, and clears what it keeps for them in one act
   * (intents.js `forgetperson`). What it holds from their vault it deletes
   * too, and the minter, told on every ask who is still in the fleet, gives
   * no box anything of theirs again (#onHostVault; eighth audit).
   *
   * Not their own boxes: those act for them, hold nobody else's, and are their
   * own machines, which the removal of a person does not take; the minter
   * stops giving them anything from the vault, and an admin's DELETE takes the
   * box itself. Not another member's: none of theirs went there. Not a box a
   * removed admin's removal just took out of the tier: #retier ran first, and
   * #handBack asks those for everybody else's. Recorded with no actor and no
   * name, so the operator and every member see what each box was asked and
   * what it said.
   *
   * @param {string} person  lower case
   * @returns {boolean} whether any box owes it, so the caller saves
   */
  #forgetOnBoxes(person) {
    const at = this.#noteRemoval(person);
    let owed = false;
    for (const enrolled of this.hostIds.hosts.values()) {
      if (enrolled.revokedAt || actsFor(enrolled, (email) => this.#isOperator(email)) !== null) continue;
      enrolled.forgetFrom = typeof enrolled.forgetFrom === 'number' ? Math.min(enrolled.forgetFrom, at) : at;
      owed = true;
      const entry = this.registry.hosts.get(enrolled.hostId);
      if (entry?.connected) {
        this.record({
          event: 'host.asked-back',
          hostId: enrolled.hostId,
          text: `${enrolled.hostId} was asked to forget somebody removed from the fleet: to stop every session of theirs there and put it in its bin, and to delete the GitHub, Cloudflare and Claude sign-ins it keeps for them, renewal included. ${VAULT_AFTER_REMOVAL}`,
        });
        void this.#askForget(entry);
      } else {
        this.record({
          event: 'host.asked-back',
          hostId: enrolled.hostId,
          text: `${enrolled.hostId} is offline, so it will be asked to forget somebody removed from the fleet the first time it reports in: to stop their sessions there and delete the sign-ins it keeps for them. Until it says it has, anything of theirs on it is still there. ${VAULT_AFTER_REMOVAL}`,
        });
      }
    }
    this.#pruneRemovals();
    return owed;
  }

  /**
   * The people removed from the fleet that a box may still owe a forgetting,
   * oldest first, each once: at most MAX_REMOVALS_KEPT, saved under its own
   * key (serialiseRemovals). An email per removal and not per box, because a
   * list of people on every enrolment would be the store's largest thing
   * (test/do-key-bounds.test.js); a box keeps only the moment it is owed from.
   * @type {Array<{ email: string, at: number }>}
   */
  #removed = [];

  /** Boxes being asked right now, so a report arriving meanwhile does not ask again. @type {Set<string>} */
  #forgetting = new Set();

  /**
   * When a box that owes a forgetting may next be asked from its reports:
   * later, after one it did not confirm; never on this connection, after one
   * it refused as a verb it does not know. Cleared when it connects, which is
   * what an update ends with. In memory: a restart only asks sooner.
   * @type {Map<string, number>}
   */
  #forgetNotBefore = new Map();

  /**
   * Put a person on the list of removals and say when, later than anything
   * already on it so a box's `forgetFrom` orders them. Removed again after
   * rejoining, they move to the end: a box that confirmed the first removal
   * owes the second.
   *
   * @param {string} email @returns {number}
   */
  #noteRemoval(email) {
    const last = this.#removed.length ? this.#removed[this.#removed.length - 1].at : 0;
    const at = Math.max(this.now(), last + 1);
    this.#removed = this.#removed.filter((r) => r.email !== email);
    this.#removed.push({ email, at });
    return at;
  }

  /**
   * Keep the removals some box still owes, and nobody back in the fleet.
   *
   * A REMOVAL DROPPED WHILE A BOX STILL OWES IT IS SAID, not lost quietly:
   * more than MAX_REMOVALS_KEPT people removed while a box was away is beyond
   * what one stored value holds, and that box would otherwise come back and be
   * asked for the later ones only. The record names the box and what an admin
   * does about it. A revoked enrolment owes nothing; one readmitted keeps its
   * `forgetFrom` (hosts.js enrol) and is asked for what is still listed.
   */
  #pruneRemovals() {
    let oldest = Infinity;
    for (const h of this.hostIds.hosts.values()) {
      if (!h.revokedAt && typeof h.forgetFrom === 'number') oldest = Math.min(oldest, h.forgetFrom);
    }
    const kept = this.#removed.filter((r) => r.at >= oldest && !this.#hasLiveCredential(r.email));
    const dropped = kept.length > MAX_REMOVALS_KEPT ? kept.splice(0, kept.length - MAX_REMOVALS_KEPT) : [];
    this.#removed = kept;
    if (!dropped.length) return;
    const lastDropped = dropped[dropped.length - 1].at;
    for (const h of this.hostIds.hosts.values()) {
      if (h.revokedAt || typeof h.forgetFrom !== 'number' || h.forgetFrom > lastDropped) continue;
      this.record({
        event: 'host.asked-back',
        hostId: h.hostId,
        text: `More people were removed from the fleet while ${h.hostId} was away than the fleet can keep a list of, so it will be asked to forget only the last ${MAX_REMOVALS_KEPT}. An admin should stop the sessions there of anybody removed before that, and unlink their sign-ins.`,
      });
    }
  }

  /**
   * Ask one box to forget everybody it owes, and settle the debt by what it
   * answers.
   *
   * ONLY ITS YES SETTLES ONE. A box that says it does not know the verb runs
   * a release from before it: it is asked what it does understand, as a
   * removal asked before this existed (#askBackOld), and is still owed the
   * rest, asked again when it next connects, which is what an update ends
   * with. One that does not answer, or whose hub could not, is asked again
   * from a later report. What nobody can ask, an address this protocol cannot
   * carry as an actor, is said for an admin to do by hand.
   *
   * Removals after the newest one asked here are left owed, for their own ask:
   * this one cannot have settled them.
   *
   * @param {any} entry  its registry entry
   */
  async #askForget(entry) {
    const hostId = entry.hostId;
    if (this.#forgetting.has(hostId)) return;
    const enrolled = this.hostIds.get(hostId);
    if (!enrolled || enrolled.revokedAt || typeof enrolled.forgetFrom !== 'number') return;
    const from = enrolled.forgetFrom;
    const owed = this.#removed.filter((r) => r.at >= from && !this.#hasLiveCredential(r.email));
    const upTo = this.#removed.length ? this.#removed[this.#removed.length - 1].at : from;
    this.#forgetting.add(hostId);
    /** @type {number[]} */
    const still = [];
    let refused = false;
    let retry = false;
    try {
      const answers = await Promise.all(owed.map(async (r) => {
        let reply;
        try {
          const box = this.registry.hosts.get(hostId) ?? entry;
          reply = await this.send(box, { verb: 'forgetperson', params: {}, actor: r.email }, this.intentTimeoutMs);
        } catch (e) {
          // Refused by buildIntent before it left: the address is not one an
          // actor can be, which no retry changes.
          if (String(/** @type {Error} */ (e)?.message).startsWith('refusing to send a malformed intent')) return { r, said: 'unsayable' };
          return { r, said: 'unanswered' };
        }
        if (reply?.ok === true) return { r, said: 'done', reply };
        const code = reply?.error?.code;
        return { r, said: code === 'unknown_verb' || code === 'unsupported_version' ? 'refused' : 'unanswered' };
      }));
      let people = 0;
      let sessions = 0;
      let counted = true;
      for (const { r, said, reply } of /** @type {Array<{ r: { email: string, at: number }, said: string, reply?: any }>} */ (answers)) {
        if (said === 'done') {
          people++;
          if (Number.isInteger(reply?.forgot?.sessions)) sessions += reply.forgot.sessions;
          else counted = false;
        } else if (said === 'refused') {
          refused = true;
          still.push(r.at);
          this.#askBackOld(this.registry.hosts.get(hostId) ?? entry, r.email);
        } else if (said === 'unanswered') {
          retry = true;
          still.push(r.at);
        } else {
          this.record({
            event: 'host.asked-back',
            hostId,
            text: `${hostId} could not be asked to forget somebody removed from the fleet, because their address cannot be named to a box. An admin should stop their sessions there and unlink their sign-ins.`,
          });
        }
      }
      if (people) {
        this.record({
          event: 'host.asked-back',
          hostId,
          text:
            `${hostId} says it has forgotten ${people === 1 ? 'somebody' : `${people} people`} removed from the fleet` +
            (counted ? `: ${sessions} session${sessions === 1 ? '' : 's'} of theirs stopped and put in its bin, ` : ': their sessions stopped and put in its bin, ') +
            'and the sign-ins it kept for them deleted, renewal included. It is a box saying so, which an honest one means.',
        });
      }
      if (refused) {
        this.record({
          event: 'host.asked-back',
          hostId,
          text: `${hostId} runs a release too old to forget somebody removed from the fleet. It was asked to stop the sessions of theirs its last report listed and to unlink their sign-ins instead, which leaves the renewal of a GitHub or Cloudflare sign-in they left there running. It will be asked again when it reconnects; updating it is how that happens.`,
        });
      } else if (retry && !this.#forgetNotBefore.has(hostId)) {
        this.record({
          event: 'host.asked-back',
          hostId,
          text: `${hostId} did not confirm it forgot somebody removed from the fleet, so it will be asked again. Until it says it has, anything of theirs on it is still there.`,
        });
      }
    } finally {
      this.#forgetting.delete(hostId);
    }
    if (refused) this.#forgetNotBefore.set(hostId, Infinity);
    else if (retry) this.#forgetNotBefore.set(hostId, this.now() + FORGET_RETRY_MS);
    else this.#forgetNotBefore.delete(hostId);
    // What it still owes: the oldest it did not confirm, or the first removal
    // since this ask began.
    const later = this.#removed.find((r) => r.at > upTo);
    const next = Math.min(...still, later ? later.at : Infinity);
    const now = this.hostIds.get(hostId);
    if (!now || now.revokedAt) return;
    if (Number.isFinite(next)) now.forgetFrom = next;
    else delete now.forgetFrom;
    this.#pruneRemovals();
    this.onStateChanged?.();
  }

  /**
   * What a box from before `forgetperson` is asked instead, for one person:
   * to stop the sessions its last report filed under them and to unlink their
   * three sign-ins, which is the whole of what a removal asked until then.
   * Not a session its last report did not list, the first frame of a hub still
   * starting among them (listsSessions).
   *
   * @param {any} entry @param {string} person  lower case
   */
  #askBackOld(entry, person) {
    const listed = listsSessions(entry.health);
    for (const s of listed ? /** @type {any} */ (entry.health).sessions : []) {
      if (typeof s?.name !== 'string' || !String(s.createdBy || '').startsWith('fleet:') || emailOf(s.createdBy) !== person) continue;
      this.#askBack(entry, 'stop', { name: s.name }, person);
    }
    for (const provider of HANDED_BACK_SIGN_INS) this.#askBack(entry, 'unlink', { provider }, person);
  }

  /** The removals a box may still owe, for storage. */
  serialiseRemovals() {
    return this.#removed.slice(-MAX_REMOVALS_KEPT).map((r) => ({ email: r.email, at: r.at }));
  }

  /**
   * Back from storage, each row checked as if a stranger wrote it.
   * @param {unknown} saved
   */
  restoreRemovals(saved) {
    if (!Array.isArray(saved)) return;
    this.#removed = saved
      .slice(-MAX_REMOVALS_KEPT)
      .filter((r) => typeof r?.email === 'string' && r.email.length <= 320 && emailOf(r.email) === r.email && Number.isFinite(r?.at))
      .map((r) => ({ email: r.email, at: r.at }))
      .sort((a, b) => a.at - b.at);
  }

  /**
   * Revoke a credential AND stop notifying the device that held it.
   *
   * Two halves of one act. Revoking used to do only the first, so a stolen
   * phone lost the ability to ask the fleet anything and kept the ability to be
   * told everything — every session name, every host, and now every question a
   * session asks.
   *
   * @param {string} clientId
   * @returns {{ revoked: boolean, devices: number, hosts: string[] }}
   *   `hosts`: temporary hosts revoked with the person's last credential, for the caller to disconnect
   */
  revokeClient(clientId) {
    const email = String(this.clients.clients.get(clientId)?.email || '').toLowerCase();
    // Asked before the revocation that may end it (#forgetPerson).
    const wasOperator = this.#isOperator(email);
    const revoked = this.clients.revoke(clientId);
    let devices = 0;
    for (const [token, device] of this.devices) {
      if (device.clientId === clientId) {
        this.devices.delete(token);
        devices++;
      }
    }
    if (revoked || devices) {
      this.record({ event: 'client.revoked', text: `a device credential was revoked, and ${devices} push registration${devices === 1 ? '' : 's'} with it` });
    }
    // THE PERSON'S LAST ONE is the person removed (#forgetPerson).
    const hosts = revoked && email && !this.#hasLiveCredential(email) ? this.#forgetPerson(email, wasOperator) : [];
    return { revoked, devices, hosts };
  }

  /** Drop a token the provider told us is dead. */
  /** @param {string[]} tokens */
  pruneDevices(tokens) {
    let gone = 0;
    for (const token of tokens) if (this.devices.delete(token)) gone++;
    if (gone) this.log.info(`coordinator: dropped ${gone} dead push token(s)`);
    return gone;
  }

  // --- intents -------------------------------------------------------------

  /**
   * @param {any} host
   * @param {{ verb: string, params?: Record<string, any>, actor?: string, id?: string, preferHost?: string, preferLabels?: string[]|string|null, requester?: { email?: string|null, admin?: boolean }|null,
   *   sig?: string, kid?: string, issuedAt?: number, signedOver?: { id?: string, actor: string, host: string, params: Record<string, unknown>, fleet?: string }, fromApp?: boolean, spawnGrant?: string, reportHost?: boolean }} spec
   *   `spawnGrant`, a request in a session's tree (#onSessionAsk): carried under that grant alone
   *   `fromApp`, when the request came from one of the phones (the Worker reads
   *   it off the `app:` actor the apps send and nothing else claims): it
   *   chooses what a signature refusal says to do (remedyFor), nothing more
   * @param {number} [timeoutMs]
   */
  send(host, spec, timeoutMs = this.intentTimeoutMs) {
    const signed = typeof spec.sig === 'string' && SIG_RE.test(spec.sig) && typeof spec.kid === 'string' && KID_RE.test(spec.kid)
      && Number.isSafeInteger(spec.issuedAt) && spec.signedOver;
    const built = buildIntent({
      id: spec.id || this.newId(),
      verb: spec.verb,
      params: spec.params || {},
      ...(spec.actor ? { actor: spec.actor } : {}),
      ...(signed ? { issuedAt: spec.issuedAt } : {}),
      // WHAT THIS BOX SAYS IT SPEAKS, which matters for exactly one envelope.
      //
      // A host behind the fleet refuses every intent before reading the verb,
      // and the verb that would fix it is one of them — the D2 deadlock. It is
      // running code from before the protocol had an escape hatch, so the
      // escape hatch has to be on this side: `buildIntent` stamps a rescue
      // `update` with the number that host is waiting for and leaves every
      // other intent alone. It ignores this field unless the shape is frozen
      // and the host is behind, so passing it always is safe and passing it
      // conditionally would only move the rule somewhere it is harder to read.
      //
      // Health is not version-gated, which is what makes this possible: a
      // drifted box still reports, so the fleet still knows the number.
      speaks: host?.health?.protocol,
    });
    // A DEVICE'S SIGNATURE TRAVELS ONLY WITH WHAT IT WAS MADE OVER
    // (docs/signed-intents.md): the id, the person, the box they named and the
    // parameters they gave, compared in the bytes the box will check. Anything
    // this file changes on the way breaks it, and each of those is somewhere
    // the coordinator decided rather than the person: a box placement chose,
    // a fan-out under its own id, an actor set to a pool's owner, a value
    // checkParams cleaned, a parameter dropped for an older box. Those go
    // unsigned, which is what the box then counts them as, rather than as a
    // signature that does not hold, which is what would mean an attack.
    //
    // AND THE FLEET (protocol 27), as the device says it signed it: its bytes
    // are compared with this fleet's own first (v2), then with none (v1), and
    // the log says which held. One made for another fleet holds as neither
    // and goes unsigned. One made for this fleet goes only to a box at 27 or
    // above: an older box rebuilds the bytes without the fleet and would
    // call a genuine signature forged, so such a box is sent the request
    // unsigned, which it treats as what it is.
    let intent = built;
    /** Signed for this fleet, at a box not told it yet that would refuse it unsigned. */
    let untold = false;
    if (signed) {
      const over = /** @type {{ id?: string, actor: string, host: string, params: Record<string, unknown>, fleet?: string }} */ (spec.signedOver);
      const asSigned = intentSigningInput({ id: String(over.id ?? ''), actor: over.actor, params: over.params, issuedAt: /** @type {number} */ (spec.issuedAt), verb: spec.verb }, over.host, over.fleet);
      const hostId = String(host?.hostId ?? '');
      const held = this.fleetId && asSigned === intentSigningInput(built, hostId, this.fleetId) ? 'v2'
        : asSigned === intentSigningInput(built, hostId) ? 'v1' : null;
      const reads = this.#readsFleet(host);
      // JUST CONNECTED, AT A BOX THAT WOULD REFUSE IT UNSIGNED: asked again
      // for in a moment rather than sent stripped. Sent unsigned, it was
      // refused below as a request "changed on its way there", which nobody
      // did; the box is only waiting to be told its fleet (#tellFleet), and
      // the grant path says so in the same words (grantUnreadable). Which
      // boxes refuse it is the grant path's rule too, an engine sign-in and
      // a start in a tree among them (takenOnlySigned).
      //
      // NOT BEFORE A GRANT HAS BEEN LOOKED FOR. The signature is stripped
      // as before and the request goes on to `cover` below, with what a box
      // not told its fleet reads: a grant made without the fleet that covers
      // it still carries it, as it did before this was held. Only when
      // nothing does is the person told to ask again (`untold`, below).
      if (held === 'v2' && !reads.ok && reads.why === 'untold') {
        const enforces = host?.health?.signatures?.enforcing;
        untold = enforces === true || enforces === 'signers' || takenOnlySigned(built);
      }
      if (held === 'v2' && !reads.ok) {
        this.log.warn(`coordinator: ${built.verb} ${built.id} goes to ${hostId || 'a box'} without its signature: it was signed for this fleet, which ${hostId || 'the box'} cannot check (${reads.why === 'old' ? `it speaks below protocol ${FLEET_PROTOCOL}` : reads.why === 'untold' ? 'it has not been told which fleet it is in since it connected' : 'it is pinned to another fleet'})`);
      } else if (held) {
        intent = { ...built, sig: /** @type {string} */ (spec.sig), kid: /** @type {string} */ (spec.kid) };
        this.log.debug?.(`coordinator: ${built.verb} ${built.id} carries its signature to ${hostId} as signed, ${held === 'v2' ? 'for this fleet (v2)' : 'with no fleet (v1)'}`);
      } else if (over.fleet && over.fleet !== this.fleetId) {
        this.log.warn(`coordinator: ${built.verb} ${built.id} goes to ${hostId || 'a box'} without its signature: it was signed for another fleet`);
      } else {
        this.log.warn(`coordinator: ${built.verb} ${built.id} goes to ${hostId || 'a box'} without its signature: it is not what was signed for ${over.host || 'no box'}`);
      }
    }
    // A BOX THAT TAKES ONLY SIGNED REQUESTS (FLEETWRIGHT_REQUIRE_SIGNED on it,
    // said in its health) would refuse this unsigned, so it is refused here,
    // with what is true about this request that the box cannot know: whether
    // a person signed it and the fleet changed it, or nobody signed it at all.
    // The box still refuses it itself if one reaches it; this only says why
    // first, and sends nothing.
    // A DELEGATION, for an intent that reaches the box unsigned: what the
    // person signed earlier to let the fleet send exactly this kind of thing in
    // their name (delegations.js). The box checks it; carrying one that does not
    // cover the intent would only be refused there.
    const enforcing = host?.health?.signatures?.enforcing;
    // Whether this box can check what was made for this fleet (#readsFleet),
    // for the grants below and for what a refusal says.
    const readsFleet = this.#readsFleet(host);
    // A REQUEST FOR A SESSION'S TREE GOES UNDER THAT TREE'S GRANT AND NO
    // OTHER (#onSessionAsk sets `spawnGrant`, and nothing else does). Not
    // bare, which a box that takes unsigned work would run as the person's
    // own, and not under an MCP grant, which would carry it past the limits
    // the tree is held to. A child start is counted against the grant's day
    // here, in the same step as the check, as it leaves.
    if (!intent.sig && needsSignature(intent.verb) && spec.spawnGrant) {
      // NEVER TO A BOX UNDER 26, whatever it was when its session started:
      // it would rebuild the grant without `spawn` and call it forged.
      const speaks = Number(host?.health?.protocol);
      if (!(Number.isInteger(speaks) && speaks >= SPAWN_PROTOCOL)) return Promise.resolve(spawnTooOld(host));
      // NOR ONE MADE FOR THIS FLEET TO A BOX THAT CANNOT CHECK IT, for the
      // same reason: under 27 it would rebuild the grant without `fleet`,
      // and one not told this fleet, or pinned to another, holds it to the
      // wrong fleet (#readsFleet). Refused before the child is counted
      // against the grant's day.
      if (!readsFleet.ok && this.delegations.listFor(String(actorEmail(intent.actor) ?? '')).find((g) => g.id === spec.spawnGrant)?.fleet) {
        return Promise.resolve(grantUnreadable(String(host?.hostId ?? ''), speaks, intent, fleetWhy(readsFleet)));
      }
      const carried = this.#spawnCarry(spec, intent, String(host?.hostId ?? ''));
      if (carried.ok === false) return Promise.resolve(carried);
      intent = { ...intent, delegation: carried.delegation };
    } else if (!intent.sig && needsSignature(intent.verb) && !NEVER_DELEGATED_VERBS.includes(intent.verb)) {
      const hostId = String(host?.hostId ?? '');
      // ONE THIS BOX CAN READ (delegations.js, `cover`): a grant that names
      // members is badly signed to a box from before the field.
      const speaks = Number(host?.health?.protocol);
      const readsMembers = Number.isInteger(speaks) && speaks >= DELEGATION_MEMBERS_PROTOCOL;
      // And one made for this fleet (protocol 27) only to a box that can
      // check it (#readsFleet): the fleet is in the bytes.
      // AND, AT A SESSION THAT RUNS AS A MEMBER, ONE THAT NAMES IT WHEN THERE
      // IS ONE. Which member a session is here is its box's word, and all it
      // chooses is which of the person's own grants goes with the request.
      const about = intent.verb !== 'start' && typeof intent.params?.name === 'string'
        ? this.registry.findSessions(intent.params.name).find((c) => c.host?.hostId === hostId)
        : null;
      const asMember = typeof (/** @type {any} */ (about)?.member) === 'string' ? /** @type {any} */ (about).member : null;
      // AND, TO A BOX NOT YET TOLD THIS FLEET, ONLY A GRANT MADE WITHOUT IT
      // THAT NAMES THE BOX. It speaks 27 or above (#readsFleet), and may be
      // pinned to this fleet on its own disk, and then it takes a grant made
      // without the fleet only when the grant names it (host/intent-keys.js).
      // Sent one for every box, it refused it as made without its fleet,
      // though the person had signed for the fleet: it was this side holding
      // that back until the box was told. Below 27 a box takes either, as
      // before, and so does every box of a fleet with no id, which nothing
      // could have pinned to it. With nothing that names it, a box that
      // would refuse the request unsigned is to be asked again in a moment,
      // below.
      const untoldBox = Boolean(this.fleetId) && readsFleet.ok === false && readsFleet.why === 'untold';
      const covering = this.delegations.cover(intent, hostId, { readsMembers, readsFleet: readsFleet.ok, anyHost: !untoldBox, asMember });
      const unreadable = covering || readsFleet.ok ? null : this.delegations.cover(intent, hostId);
      if (covering) intent = { ...intent, delegation: covering };
      else if (unreadable) {
        // THE ONLY GRANT THAT COVERS THIS IS ONE THE BOX CANNOT READ. Said
        // here, as a machine to update, where the box would refuse it: one
        // that takes only signed requests, and any box for a start as a
        // member, which is taken signed or delegated whatever the box's mode
        // (docs/members.md). Sent, the box answered that the request "was
        // changed after it was signed", or that nothing covered it, to a
        // person who had just allowed exactly this on their phone. A box
        // that takes unsigned work is sent the rest without a grant, as it
        // takes it.
        const asks = enforcing === true || enforcing === 'signers' || takenOnlySigned(intent);
        // Named by what fixes it: a grant made for the fleet needs 27, which
        // reads members too, and then the box told, or pinned, to this fleet.
        // At a box not yet told, a grant held back for every box is fixed by
        // the telling too.
        const why = unreadable.grant.fleet !== undefined || untoldBox ? fleetWhy(readsFleet) : 'members';
        if (asks) return Promise.resolve(grantUnreadable(hostId, speaks, intent, why));
      }
    }
    // A SITE ALLOWED FROM A PHONE GOES AS ITS PERSON SIGNED IT, OR NOT AT
    // ALL (NEVER_DELEGATED_VERBS): no grant carries it, and every box
    // refuses it unsigned whatever its mode. A signature that does not hold
    // for this box (changed on the way, or made for another box or fleet)
    // was taken off above, so the box would only refuse it; said here.
    if ((intent.verb === 'egressallow' || intent.verb === 'lasting') && !intent.sig && !untold) {
      const hostId = String(host?.hostId ?? '');
      this.log.warn(`coordinator: ${built.verb} ${built.id} not sent to ${hostId || 'a box'}: it is taken only as its person signed it, and it ${signed ? 'is not what was signed' : 'was not signed'}`);
      // A LASTING MACHINE (v32) likewise: made or removed only as the person
      // whose hypervisor it is signed it, on their phone, for this request.
      if (intent.verb === 'lasting') {
        return Promise.resolve({
          ok: false,
          error: { code: 'signature_required' },
          text: `${hostId || 'The machine'} makes and removes a lasting machine only as you signed it, and this request ${signed ? 'is not what was signed for it' : 'was not signed'}. Ask again from the hypervisor\u2019s page in the Fleetwright app. Nothing was ${intent.params?.op === 'remove' ? 'removed' : 'made'}.`,
        });
      }
      return Promise.resolve({
        ok: false,
        error: { code: 'signature_required' },
        text: `${hostId || 'The machine'} takes a site allowed only as the person asking signed it, and this request ${signed ? 'is not what was signed for it' : 'was not signed'}. Allow it again from the site\u2019s page in the Fleetwright app. Nothing was changed.`,
      });
    }
    // AND THE MACHINE'S OWN NETWORK (v33), on the same terms.
    if (intent.verb === 'egresslan' && !intent.sig && !untold) {
      const hostId = String(host?.hostId ?? '');
      this.log.warn(`coordinator: ${built.verb} ${built.id} not sent to ${hostId || 'a box'}: it is taken only as its admin signed it, and it ${signed ? 'is not what was signed' : 'was not signed'}`);
      return Promise.resolve({
        ok: false,
        error: { code: 'signature_required' },
        text: `${hostId || 'The machine'} lets its sessions reach its own network only as whoever runs it signed that, and this request ${signed ? 'is not what was signed for it' : 'was not signed'}. Turn it on again from the machine\u2019s page in the Fleetwright app. Nothing was changed.`,
      });
    }
    // SIGNED FOR THIS FLEET, TO A BOX NOT TOLD IT YET, and no grant it can
    // read carries it (above): ask again in a moment, once it has been told.
    if (untold && !intent.delegation) {
      this.log.warn(`coordinator: ${built.verb} ${built.id} not sent to ${String(host?.hostId ?? '') || 'a box'}: it was signed for this fleet, ${String(host?.hostId ?? '') || 'the box'} has not been told which fleet it is in since it connected, and no grant made without the fleet covers it`);
      return Promise.resolve(grantUnreadable(String(host?.hostId ?? ''), Number(host?.health?.protocol), built, 'untold'));
    }
    // `signers` (the box enforces for people it has seen a key for) is the
    // box's own to apply, from a list this side does not keep; what this side
    // can refuse first is a request with nobody named, which such a box always
    // refuses because it would run it as itself.
    const bare = !intent.sig && !intent.delegation && needsSignature(intent.verb);
    // A BOX PINNED TO ANOTHER FLEET is sent nothing it would check against
    // that fleet, and a refusal of what it is sent says so: signing again,
    // or allowing again, will not change which fleet it is in.
    const pinnedElsewhere = readsFleet.ok === false && readsFleet.why === 'other' ? String(host?.hostId ?? '') : null;
    if ((enforcing === true || (enforcing === 'signers' && !actorEmail(intent.actor))) && bare) {
      return Promise.resolve(saysPinnedElsewhere(signatureRequired(String(host.hostId), Boolean(signed), intent, spec.fromApp === true), pinnedElsewhere));
    }

    // A waiter already holds this id: refuse loudly rather than clobber it.
    // The silent overwrite was a fleet-wide outage — the fan-out above used to
    // send one id to every host, and the last set() won while the first
    // waiter starved to timeout. The fan-out now mints per-host ids, and this
    // makes the invariant structural instead of a habit.
    // `notSent`, here and where the socket refuses the write below: nothing
    // left this coordinator, so whoever asked is not told the box may have
    // acted (dispatch). A wait that runs out carries no such mark.
    if (this.pending.has(intent.id)) {
      return Promise.reject(Object.assign(new Error(`an intent with id ${intent.id} is already in flight`), { notSent: true }));
    }
    const answer = new Promise((resolve, reject) => {
      const timer = this.setTimer(() => {
        this.pending.delete(intent.id);
        reject(new Error(`${host.hostId} did not answer ${intent.verb} within ${timeoutMs}ms`));
      }, timeoutMs);
      // AND WHICH HOST IT WENT TO, which is the only host that may answer it
      // (onHostMessage).
      this.pending.set(intent.id, { resolve, timer, hostId: host.hostId });
      try {
        host.send(intent);
      } catch (e) {
        this.clearTimer(timer);
        this.pending.delete(intent.id);
        reject(Object.assign(e instanceof Error ? e : new Error(String(e)), { notSent: true }));
      }
    });
    // AND WHEN THE BOX REFUSES IT FOR WANT OF ONE, what would have carried it.
    // A box that enforces only for people it has seen a key for (`signers`)
    // is sent an unsigned request with a person named, because only the box
    // knows its list; its refusal says the request was not signed and nothing
    // about what to do, which from an MCP client reads as a dead end. This
    // side knows the answer: what would have carried it, from where it came
    // and what it asked (remedyFor).
    const said = bare ? answer.then((r) => withRemedy(r, intent.verb, spec.fromApp === true)) : answer;
    return pinnedElsewhere ? said.then((r) => saysPinnedElsewhere(r, pinnedElsewhere)) : said;
  }

  /**
   * `egressallow` (protocol 31), refused in words, or null to go on.
   *
   * ONE BOX, NAMED. A site is allowed on one machine at a time, and the
   * person chose it on that machine's page; a tag, or none, would choose a
   * box for them.
   *
   * WHO MAY. `machine` reaches everybody's sessions on the box, so it is
   * whoever administers it (hosts.js administers, as for its settings), and
   * a box that pins its admins also wants one of its own, which it checks
   * itself. `me` is anybody the box runs sessions for (takesSessions' two
   * rules): a box another member enrolled acts only for them, and a box
   * that runs sessions directly runs only its admins'.
   *
   * SIGNED, BY THE PERSON ASKING, FOR THIS REQUEST. Never under a
   * delegation (NEVER_DELEGATED_VERBS), and never unsigned: a box refuses
   * it either way, so a request that is not signed is refused here first,
   * with what to do. Whether the signature holds is the box's to say.
   *
   * @param {Parameters<CoordinatorCore['dispatch']>[0]} spec
   * @param {Record<string, any>} params  as checkParams shaped them
   * @returns {{ ok: false, error: { code: string, why?: string }, text: string }|null}
   */
  #egressAllowing(spec, params) {
    /** @param {string} code @param {string} text @param {string} [why] */
    const refuse = (code, text, why) => ({ ok: /** @type {false} */ (false), error: { code, ...(why ? { why } : {}) }, text });
    const hostId = typeof spec.preferHost === 'string' ? spec.preferHost : '';
    if (!hostId) return refuse('bad_params', 'Name the machine: a site is allowed on one machine at a time.');
    if (!allowSite(params.site)) return refuse('bad_params', 'A site is allowed by its name, like example.com, never by its address.');
    const entry = this.registry.hosts.get(hostId);
    if (!entry) return null; // placement says it is not connected, in its own words
    const speaks = Number(entry.health?.protocol);
    if (!(Number.isInteger(speaks) && speaks >= EGRESS_ALLOW_PROTOCOL)) {
      return refuse('host_outdated', `${hostId} runs a release from before a site could be allowed from a phone. Update fleetwright on it, then allow the site again.`);
    }
    const requester = spec.requester ?? null;
    if (params.scope === 'machine') {
      if (!administers(entry, requester)) {
        return refuse('not_admin', `Allowing a site for everybody on ${hostId} is for whoever runs it: this fleet\u2019s admin, or the one person it acts for. You can allow it for your own sessions there.`);
      }
    } else {
      const email = requester ? requester.email ?? null : null;
      if (requester && !email) return refuse('not_signed_in', 'Allowing a site for your own sessions needs a signed-in identity: it is kept for the person who allows it.');
      if (!mayActFor(entry, email) || !runsSessionsFor(entry, requester)) {
        return refuse('host_unavailable', `${hostId} does not run sessions for you, so there is nothing of yours there to allow a site for.`, 'not_yours');
      }
    }
    if (typeof spec.sig !== 'string' || !SIG_RE.test(spec.sig)) {
      return refuse('signature_required', `${hostId} takes a site allowed only when the person asking signs it on their phone, for that one request, and this was not signed. Allow it from the site\u2019s page in the Fleetwright app. Nothing was changed.`);
    }
    return null;
  }

  /**
   * `egresslan` (protocol 33), refused in words, or null to go on: the
   * `machine` half of #egressAllowing, since the switch reaches every
   * person's sessions on the box.
   *
   * ONE BOX, NAMED, by whoever administers it (hosts.js administers), and on
   * a box that pins its admins one of them, which it checks itself. SIGNED,
   * by them, for this request: never under a delegation and never unsigned,
   * which the box would refuse either way, so it is refused here first with
   * what to do instead.
   *
   * @param {Parameters<CoordinatorCore['dispatch']>[0]} spec
   * @returns {{ ok: false, error: { code: string }, text: string }|null}
   */
  #egressLanning(spec) {
    /** @param {string} code @param {string} text */
    const refuse = (code, text) => ({ ok: /** @type {false} */ (false), error: { code }, text });
    const hostId = typeof spec.preferHost === 'string' ? spec.preferHost : '';
    if (!hostId) return refuse('bad_params', 'Name the machine: whether sessions may reach a machine\u2019s own network is set on one machine at a time.');
    const entry = this.registry.hosts.get(hostId);
    if (!entry) return null; // placement says it is not connected, in its own words
    const speaks = Number(entry.health?.protocol);
    if (!(Number.isInteger(speaks) && speaks >= EGRESS_LAN_PROTOCOL)) {
      return refuse('host_outdated', `${hostId} runs a release from before its sessions were kept off its own network. Update fleetwright on it first.`);
    }
    if (!administers(entry, spec.requester ?? null)) {
      return refuse('not_admin', `Whether sessions on ${hostId} may reach its own network is for whoever runs it: this fleet\u2019s admin, or the one person it acts for.`);
    }
    if (typeof spec.sig !== 'string' || !SIG_RE.test(spec.sig)) {
      return refuse('signature_required', `${hostId} lets its sessions reach its own network only when whoever runs it signs that on their phone, for that one request, and this was not signed. Turn it on from the machine\u2019s page in the Fleetwright app. Nothing was changed.`);
    }
    return null;
  }

  /**
   * `relocate`, refused or with its move written in (CONTRACT-T §5.1).
   *
   * AN ADMIN'S, AND ONE MACHINE AT A TIME. A machine moved is every session
   * on it moved, so it is the fleet's admins' act, as the list it is made
   * from is theirs (GET /api/moving); a box that pins its admins also wants
   * one of its own (pinned-admins.js). The machine is named, never placed.
   *
   * THE MOVE IS THE MINTER'S, asked through `moving.signed` (fleet-do.js),
   * and replaces anything a caller sent: the box believes the minter's
   * signature over where it goes, and nothing this file says.
   *
   * A MACHINE BELOW 28 cannot take it, so it is told by name what to change
   * on the machine instead, which is the line GET /api/moving gives too.
   *
   * @param {Parameters<CoordinatorCore['dispatch']>[0]} spec
   * @returns {Promise<{ ok: true, spec: typeof spec } | { ok: false, error: { code: string }, text: string }>}
   */
  async #relocating(spec) {
    /** @param {string} code @param {string} text */
    const refuse = (code, text) => ({ ok: /** @type {false} */ (false), error: { code }, text });
    // NOT `!requester`, which elsewhere is the coordinator's own unfiltered
    // view (requesterFor): nobody but a signed-in admin moves a machine.
    if (spec.requester?.admin !== true) return refuse('not_admin', RELOCATE_WORDS.notAdmin);
    const move = this.moving?.state() ?? null;
    if (!move || !this.moving) return refuse('not_moved', RELOCATE_WORDS.notMoved);
    const hostId = typeof spec.preferHost === 'string' ? spec.preferHost : '';
    if (!hostId) return refuse('bad_params', 'Name the machine to move: machines move one at a time.');
    if (this.moving.hostOn(hostId) === 'canonical') return refuse('already_moved', RELOCATE_WORDS.alreadyMoved(hostId, move.to));
    const reported = this.registry.hosts.get(hostId)?.health?.protocol;
    const speaks = Number.isInteger(reported) ? Number(reported) : null;
    if (speaks === null || speaks < RELOCATE_PROTOCOL) {
      return refuse('needs_protocol', RELOCATE_WORDS.needsProtocol(hostId, speaks, move.to));
    }
    const signed = await this.moving.signed();
    if (!signed) return refuse('not_signed', RELOCATE_WORDS.notSigned);
    return { ok: true, spec: { ...spec, params: { ...(spec.params || {}), move: JSON.stringify(signed) } } };
  }

  /**
   * Route one intent and return the reply.
   * @param {{ verb: string, params?: Record<string, any>, actor?: string, id?: string, preferHost?: string, preferLabels?: string[]|string|null, requester?: { email?: string|null, admin?: boolean }|null, startAfter?: Record<string, any>|null, memberEngines?: Array<{ engine: string, model?: string }>|null, ownEngines?: Array<{ engine: string, model?: string }>, memberSays?: string, approvalId?: string, internal?: boolean, setupRouted?: boolean, device?: string|null,
   *   sig?: string, kid?: string, issuedAt?: number, signedOver?: { id?: string, actor: string, host: string, params: Record<string, unknown>, fleet?: string }, signedFleet?: string, delegation?: unknown, fromApp?: boolean, spawnGrant?: string, reportHost?: boolean }} spec
   *   `signedFleet`, the fleet a device says it signed for (`fleet` beside `sig`, protocol 27)
   *   `delegation`, what the asking person signed for a request that will reach
   *   a box unsigned (a placed one, or a start held for a runner): kept, and
   *   carried by `send` with whatever it covers
   *   `internal`, for `mint` only: set by the coordinator itself, never by a route
   *   `spawnGrant`, for a request in a session's tree: the id of the grant it
   *   goes under, set by #onSessionAsk and never by a route
   *   `setupRouted`, for `xosetup` only: set by #setup once it has placed the job, never by a route
   *   `device`, the credential id of the phone asking, set by a route from the
   *   verified credential and read only for a relay through a phone, which
   *   only the phone carrying it may name
   * @returns {Promise<any>}
   *   `startAfter`, for `provision` only: a session to start on the runner once
   *   it joins — title, brief and mode, checked by `start`'s own rules
   */
  async dispatch(spec) {
    if (!Object.prototype.hasOwnProperty.call(VERBS, spec.verb)) {
      return { ok: false, error: { code: 'unknown_verb' }, text: `unknown verb ${JSON.stringify(spec.verb)}` };
    }

    // A CALLER'S TYPO IS A REFUSAL, NOT AN EXCEPTION.
    //
    // `buildIntent` throws on a malformed intent, which is right for a
    // programming error inside this file and wrong for the case that actually
    // happens: somebody posting `params: {session: "x"}` to /api/intent. It is
    // called inside `send`, which is called inside a `.map` over the fan-out —
    // so the throw left dispatch synchronously, past every handler, and became
    // a Cloudflare error page.
    //
    // That is the "error code: 1101" a beta tester hit twice and reported as
    // the fleet being down. It was their typo. Retrying could never have
    // worked, and the coordinator told them retrying was reasonable.
    //
    // CHECKED HERE RATHER THAN IN `send` because the placement decision reads
    // `params.name`: a bad params object should be refused before a scheduler
    // makes any decision on the strength of it.
    // AN ENGINE OF ONE'S OWN (v25) is signed in by somebody, and kept for
    // them: with no member named it is the signer's, in their own engine
    // home (docs/engines.md, "Signing in on the machine"). The break-glass
    // token names nobody, so there is nobody for it to be kept for. A member
    // named goes on to #mayActAs below, which says the same of it.
    if (spec.verb === 'enginesignin' && spec.params?.member === undefined && !spec.requester?.email) {
      return {
        ok: false,
        error: { code: 'not_signed_in' },
        text: 'Signing in an engine of your own needs a signed-in identity: it is kept for the person who signs it in. Name a member to sign one in for it.',
      };
    }
    // A MACHINE FOLLOWING THE FLEET TO ITS NEW ADDRESS (protocol 28): the
    // move is written here, whatever a caller sent, before the parameters
    // are checked, because it is the one the verb requires.
    if (spec.verb === 'relocate') {
      const moving = await this.#relocating(spec);
      if (moving.ok === false) return moving;
      spec = moving.spec;
    }
    const shaped = checkParams(spec.verb, spec.params || {});
    if (shaped.ok === false) {
      return { ok: false, error: { code: shaped.code }, text: shaped.error };
    }
    // A MESSAGE TYPED INTO A SESSION (v34) IS SOMEBODY'S WORDS, and the
    // break-glass token names nobody: there is no person whose session it
    // could be, and nobody for the box to record as having said it. Refused
    // before placement, which would otherwise answer "no host reports a
    // session named X" about a session that is plainly there.
    if (spec.verb === 'send' && !spec.requester?.email) {
      return {
        ok: false,
        error: { code: 'not_signed_in' },
        text: 'Sending a message needs a signed-in identity: it is typed into the session as its own person\u2019s words, and this credential names nobody.',
      };
    }
    // A SITE ALLOWED FROM A PHONE (v31): on one named box, by somebody who
    // may, signed. Refused here in words before anything is placed.
    if (spec.verb === 'egressallow') {
      const refused = this.#egressAllowing(spec, shaped.params);
      if (refused) return refused;
    }
    // AND THE MACHINE'S OWN NETWORK (v33): on one named box, by whoever
    // administers it, signed.
    if (spec.verb === 'egresslan') {
      const refused = this.#egressLanning(spec);
      if (refused) return refused;
    }
    // WHAT A DEVICE SIGNED, kept as it arrived and before anything here
    // shapes, places or rewrites it, so `send` can tell whether what reaches
    // the box is still that.
    // With the fleet the device says it signed for, when it says one
    // (protocol 27, `fleet` on POST /api/intent), whatever it says: one that
    // is not this fleet's id matches nothing in `send`, and the request goes
    // unsigned rather than carry a signature the box would call forged.
    if (typeof spec.sig === 'string' && !spec.signedOver) {
      const fleet = typeof spec.signedFleet === 'string' && spec.signedFleet ? spec.signedFleet.slice(0, 64) : undefined;
      spec = { ...spec, signedOver: { id: spec.id, actor: String(spec.actor ?? ''), host: String(spec.preferHost ?? ''), params: { ...(spec.params || {}) }, ...(fleet ? { fleet } : {}) } };
    }
    // WHAT A DEVICE SIGNED FOR A REQUEST IT CANNOT SIGN ITSELF: one the fleet
    // places, so the phone does not know the box, or a start held until a
    // machine joins. Kept for the person asking and carried by `send` with
    // whatever it covers, which a box then checks. Refused here when it is not
    // the asking person's own, so a mistake is said now and not as a box's
    // refusal minutes later.
    if (spec.delegation !== undefined && spec.delegation !== null) {
      // One, or two: a placed `provision` and the start held for the machine it
      // makes are different verbs with nothing in their parameters in common.
      for (const d of (Array.isArray(spec.delegation) ? spec.delegation : [spec.delegation]).slice(0, 2)) {
        const kept = this.keepDelegation(String(spec.actor ?? ''), d);
        if (kept.ok === false) return kept;
      }
    }

    // A MINT IS THE COORDINATOR'S OWN, sent for a runner that asked on its
    // socket and for that runner's owner. From anybody else it is refused
    // whatever it carries: the job token in it is what would decide, and a
    // caller holding a job token for their own runner already has a runner to
    // ask through. `internal` is set by #onRunnerMint and by nothing a route
    // builds — no route copies fields off a request into the spec.
    if (spec.verb === 'mint' && spec.internal !== true) {
      return {
        ok: false,
        error: { code: 'coordinator_only' },
        text: 'mint is sent by the coordinator for a runner that asked for a repository token. It cannot be called.',
      };
    }
    // NOR IS FORGETTING A PERSON anybody's to ask: it is what removing them
    // does (#forgetOnBoxes), sent straight to each box and never through
    // here. From a caller it would bin somebody's work on every box the fleet
    // runs, by naming them as the actor.
    if (spec.verb === 'forgetperson') {
      return {
        ok: false,
        error: { code: 'coordinator_only' },
        text: 'forgetperson is sent by the coordinator when somebody is removed from the fleet. It cannot be called.',
      };
    }
    // NOR TELLING A MACHINE ITS FLEET WAS DELETED: sent by the fleet's object
    // to its own boxes just before it forgets everything (fleet-do.js
    // #purge), and never through here. From a caller it would tell a box its
    // fleet was gone while it was not.
    if (spec.verb === 'forgetfleet') {
      return {
        ok: false,
        error: { code: 'coordinator_only' },
        text: 'forgetfleet is sent by the coordinator when this fleet is deleted. It cannot be called.',
      };
    }
    // NOR A MACHINE'S CLAUDE LOGIN: asked for by the machine over its own
    // socket (#vmClaude), and sent straight to the box that made it. From a
    // caller it would be a login sealed to a key of the caller's choosing.
    if (spec.verb === 'vmlogin') {
      return {
        ok: false,
        error: { code: 'coordinator_only' },
        text: 'vmlogin is sent by the coordinator for a machine that asked for its owner\u2019s Claude login. It cannot be called.',
      };
    }

    // Recorded BEFORE placement, and only for verbs that change something.
    //
    // Before placement, not after the work: an intent that was REFUSED — no
    // hosts, ambiguous name, a box that had just gone — is exactly the one an
    // audit wants, and recording on the way back loses every one of them. "Who
    // tried to stop everything at 3am" is a better question to be able to
    // answer than "what succeeded".
    //
    // Mutating only: a `list` every fifteen seconds from three phones would
    // push everything else out of a 200-entry ring inside an hour, and that
    // ring is the only memory this coordinator has.
    // A setup phase routed on to its machine by #setup comes through here a
    // second time; it was recorded the first.
    //
    // NOT AN ENGINE SIGN-IN'S `status`, which is a read asked every few
    // seconds while somebody waits on a code: it would push everything else
    // out of the ring as a `list` would. Its other three actions are kept,
    // with what was asked for whom, which is what an audit of a sign-in
    // wants; the validated values, and they are an enum and a member's id.
    const asksStatus = spec.verb === 'enginesignin' && shaped.params.action === 'status';
    if (isMutating(spec.verb) && spec.actor && spec.setupRouted !== true && !asksStatus) {
      this.record({
        event: 'intent',
        verb: spec.verb,
        actor: spec.actor,
        name: spec.params?.name ?? null,
        // The provider, when there is one — "asked for link" tells an audit
        // nothing, and `params.secret` must never come near this ring, which
        // is why this names the two safe fields rather than serialising params.
        text:
          `${spec.actor} asked for ${spec.verb}` +
          `${spec.params?.name ? ` ${spec.params.name}` : ''}` +
          `${spec.params?.provider ? ` ${spec.params.provider}` : ''}` +
          `${spec.params?.scope === 'host' ? ' for the box itself' : ''}` +
          // WHICH RUNNER, for an ending: the name as asked, and never a run
          // or a repository, which are the coordinator's to fill in.
          `${spec.verb === 'endrunner' && typeof shaped.params.runner === 'string' ? ` ${shaped.params.runner}` : ''}` +
          `${spec.verb === 'enginesignin' ? ` ${shaped.params.action} of ${shaped.params.engine} for ${shaped.params.member ?? 'themselves'}` : ''}` +
          // A MESSAGE (v34): who sent it is the line's first word, and then
          // how much and whether it interrupts. NEVER ITS WORDS: this ring is
          // read by every admin and reaches an agent through fleet_events,
          // and a message is as private as the conversation it joins.
          `${spec.verb === 'send' ? `: a message of ${messageBytes(shaped.params.text)}${shaped.params.interrupt === 'yes' ? ', with an interrupt' : ''}` : ''}`,
      });
    }

    // LOGGING THE BOX IN IS ADMIN-ONLY, and this is the only place that can
    // say so — the host receives an actor, not a role, and a role it cannot
    // verify is a role it must not act on.
    //
    // Be precise about what this defends against, because overclaiming here is
    // how a control stops being maintained: it stops a MEMBER from replacing
    // the shared Claude account every other session on that box runs on. It is
    // not a defence against a compromised coordinator, which is the party
    // performing the check. `scope: me` needs no gate at all — the host
    // derives that email from the verified actor and no parameter can name
    // somebody else.
    if (
      (spec.verb === 'connect' || spec.verb === 'link' || spec.verb === 'unlink') &&
      spec.params?.scope === 'host' &&
      spec.requester &&
      !spec.requester.admin
    ) {
      return {
        ok: false,
        error: { code: 'not_admin' },
        text:
          'Only this fleet\u2019s admin can change the account a box itself runs on. ' +
          'Connecting your OWN credential needs no permission \u2014 leave the scope off.',
      };
    }

    // ADDING A HYPERVISOR IS AN ADMIN'S, the probe included. It brings a pool
    // into the fleet with an admin sign-in, and the probe asks every machine to
    // reach an address on its network; neither is a member's to do. The
    // break-glass token arrives with no requester and is the operator's.
    if ((spec.verb === 'xoprobe' || spec.verb === 'xosetup') && spec.requester && !spec.requester.admin) {
      return {
        ok: false,
        error: { code: 'not_admin' },
        text: 'Only this fleet\u2019s admin can add a hypervisor.',
      };
    }
    // A PROBE THROUGH THE PHONE goes to the relay's machine alone: every other
    // machine's own network has already answered, and the question now is
    // whether this one reaches the address over the phone's.
    if (spec.verb === 'xoprobe' && shaped.params.relay) return this.#probeThrough(spec, shaped.params);
    if (spec.verb === 'xosetup' && spec.setupRouted !== true) return this.#setup(spec, shaped.params);

    // ASKING FOR A MACHINE THAT DOES NOT EXIST YET.
    //
    // Two things have to be true before this can be placed, and neither is a
    // property of any host, so both are settled here rather than by a refusal
    // travelling back from a box that could not have known.
    //
    // WHOSE RUNNER IT IS, decided from the VERIFIED caller and never from a
    // parameter. A runner exists because one person asked for it, costs them
    // money while it lives, and is placed only for them — so an unattributed
    // caller has not named anybody, and picking somebody would be attributing a
    // machine to a person who did not ask for it. The break-glass token arrives
    // with no requester at all, deliberately: it is what you hold when identity
    // is broken, and identity is exactly what this verb needs.
    //
    // The ticket is minted HERE, overwriting anything the caller sent. That is
    // the whole of the ownership design: the fleet dispatches the run, so it
    // knows who asked before the job exists, and the job proves which dispatch
    // it is by presenting a single-use value it could not have invented. See
    // src/fleet/coordinator/runner-tickets.js.
    // WHERE A SESSION IS PUSHED BEFORE IT GOES is the starter's own archive,
    // decided here and never by the caller: whatever arrived in `archive` is
    // replaced or removed, the rule `provision.repo` follows below. The
    // starter is the verified requester; the break-glass token names nobody,
    // so a session it starts has no archive. See linked-repos.js.
    if (spec.verb === 'start') {
      /** @type {Record<string, any>} */
      const params = { ...shaped.params };
      delete params.archive;
      // And whether the box's own secrets may answer it, which is decided once
      // the box is (below, #boxSecrets): never the caller's to say.
      delete params.boxSecrets;
      const archive = this.linkedRepos.get(spec.requester?.email, 'archive')?.repo;
      if (archive) params.archive = archive;
      // AS A MEMBER (docs/members.md, "Starting as a member"). What the
      // person signed is `member` and the task. Who the member is and what
      // its sessions open with are this coordinator's record, written here
      // and never taken from a caller, like `archive` above.
      delete params.memberName;
      delete params.memberRole;
      delete params.memberBrief;
      delete params.memberEngines;
      // A SESSION'S PLACE IN A TREE (v26, docs/session-trees.md) is the
      // fleet's to write, and only on a start it makes for a session's ask
      // (#onSessionAsk, the one setter of `spawnGrant`). From anybody else
      // it is removed, as `archive` is.
      if (!spec.spawnGrant) {
        delete params.treeDepth;
        delete params.treeParent;
      }
      // THE HEAD OF A TREE goes only with the grant the phone signed for its
      // sessions, in the same request and in the same person's name (C8): a
      // tree with no grant would start a session that can start nothing,
      // and from an MCP client or anywhere else a phone did not sign, a tree
      // is somebody naming one.
      if (params.tree !== undefined && !spec.spawnGrant && !carriesSpawnGrant(spec, String(params.tree))) {
        return { ok: false, error: { code: 'bad_params' }, text: SPAWN_NEEDS_GRANT };
      }
      // A PERSON'S OWN ENGINES (v25, docs/engines.md) are for a start as
      // themselves. A member runs on its record's list, so a start naming
      // both says two things about what runs it, and neither is dropped
      // quietly: the list is signed, and the member is who it runs as.
      if (params.member !== undefined && params.engines !== undefined) {
        return {
          ok: false,
          error: { code: 'bad_params' },
          text: 'A start names a member or engines of your own, not both: a member runs on the engines its record names. Leave out the engines, or start without the member.',
        };
      }
      if (params.engines !== undefined) {
        // RUN ON THE STARTER'S OWN SIGN-INS, so there must be a starter. The
        // break-glass token names nobody, and nobody's engine home is empty.
        if (!spec.requester?.email) {
          return {
            ok: false,
            error: { code: 'not_signed_in' },
            text: 'Running engines of your own needs a signed-in identity: a session runs on the sign-ins of the person who starts it.',
          };
        }
        // CHECKED, NEVER CUT. The list is signed, so whatever this sends
        // must be what the person signed: a list the box would refuse is
        // refused here in the same words, and what a machine does not run
        // is left for the box to leave out and say so (#ownEnginesOn).
        const own = decodeEngines(params.engines);
        if (!own.ok) return { ok: false, error: { code: 'bad_params' }, text: own.text };
        spec = { ...spec, ownEngines: own.engines };
      }
      if (params.member !== undefined) {
        // NOT PUSHED TO THE STARTER'S ARCHIVE: that push is made with the
        // starter's own GitHub sign-in on the box (archive.js), and a box
        // holding the member's vault need not hold theirs.
        delete params.archive;
        const as = this.#startAs(spec.requester, params.member, params.task);
        if (!as.ok) return as;
        params.memberName = as.member.name;
        params.memberRole = as.member.role;
        if (as.member.instructions) params.memberBrief = as.member.instructions;
        // WHAT RUNS IT is the member's list, cut to what the machine runs
        // once a machine is chosen (#enginesFor, below). Beside the spec
        // until then, so it is never read off what a caller sent.
        spec = { ...spec, memberEngines: as.member.engines ?? null, memberSays: as.member.name };
        // WHERE THE MEMBER RUNS, when the person did not say where.
        if (!spec.preferHost && !spec.preferLabels && as.member.hosts?.tag) spec = { ...spec, preferLabels: as.member.hosts.tag };
      }
      // ON A TASK (docs/tasks.md, "Starting on a task"). Refused here, in the
      // person's words, before a machine is chosen; the lock itself is taken
      // once one is (below), because a lock names the box it waits on.
      if (params.taskId === undefined) {
        delete params.taskBranch;
        delete params.taskRepo;
      } else {
        const on = this.#startOn(spec.requester, params);
        if (!on.ok) return on;
      }
      // A CHECKPOINT SETTING (v35, docs/checkpoints.md), refused here in the
      // person's words before a machine is chosen: an interval or a public
      // repository allowed with no branch named, and the task's own branch
      // named as the checkpoint's. Each parameter's own shape was held above
      // (checkParams), `main` and `gh-pages` among what the branch's refuses.
      // A start made for a session's ask carries none: it is built from a
      // task and a title (#onSessionAsk), and a box refuses one under a
      // session's grant whatever it was sent (intent-signature.js).
      const checkpoint = checkpointProblem(params);
      if (checkpoint) return { ok: false, error: { code: 'bad_params' }, text: checkpoint };
      // OVER ITS BUDGET, OR RISKY: a start as a member waits for somebody who
      // manages that member (docs/budgets.md). Asked here, before a machine is
      // chosen, so the answer is about the member and not about a box.
      if (params.member !== undefined) {
        const gate = await this.#gateStart(spec.requester, params, typeof spec.preferHost === 'string' ? spec.preferHost : '');
        if (!gate.ok) return gate;
        if (gate.approval) spec = { ...spec, approvalId: gate.approval };
      }
      spec = { ...spec, params };
    }
    if (spec.verb === 'resume') {
      /** @type {Record<string, any>} */
      const params = { ...shaped.params };
      delete params.boxSecrets;
      spec = { ...spec, params };
    }
    // AN ENGINE SIGNED IN FOR A MEMBER (docs/engines.md, "Signing in on the
    // machine") is asked by exactly who may start a session as that member.
    // Refused here first, in the person's words and before a machine is
    // chosen, where this coordinator can see it is wrong: no such member, or
    // somebody who may not act for it. The box makes the check that counts.
    // One with no member is the signer's own, which nobody else's custody
    // decides; that there is a signer was asked above.
    if (spec.verb === 'enginesignin') {
      if (shaped.params.member !== undefined) {
        const as = this.#mayActAs(spec.requester, shaped.params.member, 'signin');
        if (!as.ok) return as;
        spec = { ...spec, memberSays: as.member.name };
      }
      // THE SAME ID AGAIN WHILE THE FIRST IS STILL AT THE MACHINE. A start
      // waits up to 45 seconds for the engine's code, which is longer than a
      // caller's patience, and its retry was answered `host_timeout`, "an
      // intent with id … is already in flight": a timeout that was none, in
      // words about an intent. The docs promised a retry is answered with
      // where the sign-in stands, which is true only once the first has been
      // answered (the box's own cache, sidecar.js). So this says what is
      // happening and what to do. Not only "wait for that answer", which
      // is all it said: whoever retries has usually given the first request
      // up and has no answer to wait for, so it also says to ask again
      // shortly, and what that will be answered with.
      const waiting = typeof spec.id === 'string' ? this.pending.get(spec.id) : undefined;
      if (waiting) {
        return {
          ok: false,
          error: { code: 'in_flight' },
          text: `${waiting.hostId} is still answering the request sent under this id, so nothing new was sent. If that request is still open, its answer is the one to wait for. If it was given up on, ask again in a few seconds: once ${waiting.hostId} has answered, the same id is answered with where the sign-in stands. Asking again does not start a second sign-in.`,
        };
      }
    }
    // A START HELD FOR A MACHINE THAT DOES NOT EXIST YET carries no tree (C8):
    // nothing could say the machine runs sessions in a container until it
    // joins, and the grant is signed with a start, not with a machine.
    if (spec.verb === 'provision' && spec.startAfter && typeof spec.startAfter === 'object' && /** @type {any} */ (spec.startAfter).tree !== undefined) {
      return { ok: false, error: { code: 'bad_params' }, text: SPAWN_NEEDS_GRANT };
    }
    if (spec.verb === 'provision' && (shaped.params.platform === 'vm' || shaped.params.platform === 'lab')) return this.#provisionVm(spec, shaped.params);
    // A LASTING MACHINE (v32): on the one box the phone signed for, by the
    // person whose hypervisor it is, with a join token minted here.
    if (spec.verb === 'lasting') return this.#lasting(spec, shaped.params);
    if (spec.verb === 'vmctl') return this.#vmctl(spec, shaped.params);
    // ENDING A RUNNER (v23): which run it is, read from its enrolment and
    // never from the caller, and only for the person whose runner it is.
    // `repo` and `run` are replaced whatever arrived. Then it is placed as
    // `provision` is, on a permanent box holding that person's connection.
    if (spec.verb === 'endrunner') {
      // Recorded above with the other intents, with which runner was named,
      // before this refuses or places anything: a refused attempt is the
      // one an audit wants. An event of its own would be a kind neither
      // phone has a word for.
      const found = this.#runnerToEnd(spec.requester, String(shaped.params.runner));
      if (found.ok === false) return found;
      spec = { ...spec, params: { runner: found.runner, repo: found.repo, run: found.run } };
    }
    if (spec.verb === 'xolook' || spec.verb === 'xoact') return this.#poolPage(spec, shaped.params);
    if (spec.verb === 'provision') {
      const imageProblem = runnerImageProblem(shaped.params.platform, shaped.params.image);
      if (imageProblem) return { ok: false, error: { code: 'bad_params' }, text: imageProblem };
      const minted = await this.#mintRunnerTicket(spec.requester, String(shaped.params.platform || ''), spec.startAfter, spec.actor ?? null, shaped.params.image ?? null);
      if (minted.ok === false) return minted;
      /** @type {Record<string, any>} */
      const params = { ...shaped.params, ticket: minted.ticket };
      if (minted.own) params.repo = minted.own;
      else delete params.repo;
      spec = { ...spec, params };
    }

    // A START IN A TREE goes only where a session can start sessions, and a
    // child only where it can run as its grant and its admins say (#spawnable).
    const spawnSeen = { noEngine: false, pinned: false };
    const spawnable = this.#spawnable(spec, spawnSeen);
    const placeIt = () => place(this.registry, spec, {
      spawnable,
      // The caller's chosen host, when they chose one. Beside the spec rather
      // than in params, so it can never leak into the intent a host validates.
      preferHost: typeof spec.preferHost === 'string' ? spec.preferHost : '',
      // And the tag, for the same reason and by the same route. "Tag linux" is
      // a statement about WHERE, not about what to do, so it never becomes part
      // of the intent a host validates — which also keeps it from being a flag
      // day, since adding a parameter to an existing verb is one.
      preferLabels: spec.preferLabels ?? null,
      // And who is asking, so pinned verbs can refuse a member acting on work
      // that is not theirs — with the same words as "unknown", so an access
      // control never becomes an existence oracle.
      //
      // WITH THE MEMBERS THEY MAY ACT FOR, so a session started as one, whose
      // creator is the member's own account, is still theirs to stop and
      // read: the ones they manage, and the ones the minter lists them for.
      //
      // FOR A MESSAGE, ONLY THE ONES THEY MAY START AS (#startsAs): reading
      // and stopping a member's session is its manager's, and typing its
      // next instructions into it is not.
      requester: spec.requester ? { ...spec.requester, members: spec.verb === 'send' ? this.#startsAs(spec.requester) : this.#actsFor(spec.requester) } : null,
    });
    let placement = placeIt();
    // A MACHINE THAT HAS NOT SPOKEN YET IS NOT A MACHINE THAT CANNOT WORK. A
    // coordinator deploy restarts this object and forgets every host's last
    // report, so for the first seconds afterwards each box is connected and
    // "unknown". A start in that window was refused with "unknown (connected,
    // no health report yet)" for every machine, and the phone called the
    // refusal "Session ready". A box reports within one health interval of
    // connecting, so wait that long for one, once, and only when the waiting
    // is all that stands between this request and a host.
    if (placement.kind === 'refused' && placement.code === 'no_hosts' && this.#awaitingFirstHealth()) {
      await this.#firstHealth();
      placement = placeIt();
    }
    if (placement.kind === 'refused') {
      // SEVERAL BOXES COULD ASK GITHUB, AND ONLY SOME HOLD YOUR CONNECTION.
      // The scheduler refuses to guess, which is right for it — it cannot see
      // who connected what where. This can: ask each permanent box in turn,
      // and move on only when the whole answer was "not connected for you
      // here", which is a reply that dispatched nothing. Anything else — a
      // dispatch, a refusal from GitHub — is the answer.
      if ((spec.verb === 'provision' || spec.verb === 'runnerrepo' || spec.verb === 'linkrepo' || spec.verb === 'endrunner') && placement.code === 'ambiguous_host') {
        return this.#askEachBox(spec);
      }
      if (placement.code === 'not_spawnable') return this.#notSpawnable(spec, placement.host ?? null, spawnSeen);
      // `why` rides beside a host_unavailable code (scheduler.js
      // UNAVAILABLE_WHY), for the phones to title the refusal from.
      return { ok: false, error: { code: placement.code, ...(placement.why ? { why: placement.why } : {}) }, text: placement.reason };
    }


    if (placement.kind === 'fanout' && spec.verb === 'secrets' && !(placement.hosts || []).length) {
      // NONE THAT ARE THEIRS TO USE, which is an answer and not a refusal: a
      // member administers no connected box, and a box's own secrets go only
      // to sessions of those who do (scheduler.js). Empty, so a picker shows
      // nothing to choose rather than no picker; what they keep in their own
      // vault is theirs on every box and is not a box's to list.
      return {
        ok: true,
        fanout: true,
        secrets: [],
        sessions: [],
        hosts: [],
        text:
          'No machine you administer is connected, so no named secrets kept on a machine are yours to grant. ' +
          'A machine’s own secrets go only to sessions started by the people who administer it; a secret ' +
          'in your own vault reaches your sessions by the same name.',
      };
    }
    if (placement.kind === 'fanout') {
      // A SHORT deadline of its own, not the intent timeout. This was the full
      // 60 seconds per host under Promise.all — so one connected-but-mute host
      // (a half-open socket from a reconnect storm, a host mid-death, a probe
      // that reads and does not reply) stalled EVERY fan-out for a minute, and
      // every phone gave up first. The whole fleet looked down because one
      // member would not answer a question.
      //
      // Ten seconds is generous for "list what you are running": a healthy
      // host answers in tens of milliseconds, and a host that needs longer
      // than ten seconds to enumerate its sessions has news the per-host
      // error slot below is designed to carry. The slow host degrades ITS
      // OWN entry, never the fleet.
      // A FRESH id per host, never the caller's. send() keys the reply-waiter
      // by intent id, so fanning one id to N hosts made the second set()
      // CLOBBER the first waiter: whichever host replied first resolved the
      // survivor — attributed to the wrong slot — the clobbered slot waited
      // out its entire timeout, and every other honest reply arrived as
      // "late, nothing waiting" and was discarded.
      //
      // The apps supply an idempotency id on every intent, which is right for
      // a mutating verb aimed at one host and catastrophic here: THE FLEET
      // BROKE THE MOMENT IT GAINED ITS SECOND HOST, in exactly this line. One
      // host is one waiter and works forever; two hosts is a 60-second stall
      // and a mislabeled answer, per tap, while every host and every log
      // looks perfect. Reads are not idempotency-protected — a retried list
      // is just a list — so a minted id per host loses nothing.
      //
      // And ...r BEFORE hostId: a reply carries the hostId the responding
      // host was resolved under, and spreading it after the attribution let
      // it overwrite the one fact the comment below says must never be lost.
      // A SETTING FANNED OUT BY TAG reaches boxes of every age, and one too
      // old for this image or this verb is answered for here, by name, as it
      // would be were it the one box named (#cannotCarry); the others are
      // asked.
      const tooOld = (/** @type {any} */ h) => (spec.verb === 'sandbox' || spec.verb === 'boxengines' ? this.#cannotCarry(h, spec) : null);
      const results = await Promise.all(
        (placement.hosts || []).map((h) => tooOld(h)
          ? Promise.resolve({ ...tooOld(h), hostId: h.hostId })
          : this.send(h, { ...spec, id: this.newId() }, FANOUT_TIMEOUT_MS)
            .then((r) => ({ ...r, hostId: h.hostId }))
            .catch((e) => ({ hostId: h.hostId, ok: false, text: e.message, error: { code: 'host_timeout' } })),
        ),
      );
      // Each creator as the fleet believes the box that said it, by the rule
      // the registry applies to health (hosts.js believedCreator), so a box a
      // member enrolled cannot list its own sessions as another member's.
      const byId = new Map((placement.hosts || []).map((h) => [h.hostId, h]));
      let sessions = results.flatMap((r) =>
        (r.sessions || []).map((/** @type {any} */ s) => ({
          ...s,
          ...(s && typeof s === 'object' && 'createdBy' in s ? { createdBy: believedCreator(byId.get(r.hostId), s.createdBy) } : {}),
          hostId: r.hostId,
        })),
      );

      // WHOSE sessions the caller may see — filtered HERE, never at the host.
      // The host has one token and no idea who is asking; a host-side filter
      // would be a check performed by the party with the least information.
      //
      // Admin sees everything (and so does the break-glass token, which
      // arrives with no requester at all — it is what you hold when identity
      // itself is broken). A member sees the sessions their verified identity
      // created. Sessions with no attribution — telegram, the CLI on the box,
      // anything from before attribution existed — belong to the fleet, which
      // is to say the admin: the invited-client scenario this exists for is
      // precisely "my client must not read my org's other work", and erring
      // open would quietly break that promise.
      //
      // The hosts array is NOT filtered: which machines exist is fleet
      // topology, and a member starting a session needs the picker to work.
      const filtering = Boolean(spec.requester && !spec.requester.admin);
      if (filtering) {
        const mine = `fleet:${String(spec.requester?.email || '').toLowerCase()}`;
        // AND THE SESSIONS OF THEIR TEAM: one started as a member this person
        // manages is theirs to see, whoever started it (docs/members.md). The
        // member on a session is the box's word, as its creator is, and what
        // a box could gain by naming one is a row in a manager's list.
        const asker = { email: spec.requester?.email, members: this.#actsFor(spec.requester) };
        sessions = sessions.filter((s) => String(s.createdBy || '').toLowerCase() === mine || mayActOn(s, asker));
      }
      // AND WHICH OF THEM THE ASKER MAY SEND A MESSAGE TO (protocol 34), said
      // here as it is on /api/hosts and by the same function (sessionSendFacts):
      // this listing is what the phones draw a session's page from.
      if (results.some((r) => Array.isArray(r.sessions))) {
        const members = this.#startsAs(spec.requester);
        sessions = sessions.map((s) => sessionSendFacts(s, Number(this.registry.get(s.hostId)?.health?.protocol) >= SEND_PROTOCOL, spec.requester ?? null, members));
      }

      // AND THE PROSE WITH IT, which is where this filter was leaking everything
      // it removed.
      //
      // A host answers `list` with two renderings of the same fact: `sessions`,
      // as records, and `text`, as the listing a person reads. Only the records
      // were filtered — so the app, which draws the records, was correct, and
      // the MCP server, which renders `text` because that is what an agent
      // reads, handed every member the whole fleet: every session's name, its
      // title, who started it, and the REMOTE CONTROL URL of anything running.
      // A live link into somebody else's session, in the reply to the one verb
      // an invited guest is most likely to call first.
      //
      // Rendered here from the filtered records rather than cut out of the
      // host's prose. Parsing a listing to remove lines from it is a filter
      // that fails open the first time the listing improves — and this file
      // already says the host is the party with the least information about
      // who is asking, so it cannot render this either.
      //
      // Only for replies that carried sessions, so the other fan-out verbs —
      // `profiles`, `connect`, `link` — keep the host's own words, and a host
      // that refused keeps its reason.
      //
      // AND FOR EVERY `list` A BOX SAYS IT ANSWERED, records or none. Leaving
      // the records out was how a box chose not to be rewritten, so its own
      // listing reached a member as the fleet's words (sixth audit). A box
      // that answers `list` without them has told this member nothing of
      // theirs, and that is what they read.
      //
      // AND FOR AN ADMIN TOO, from every box that sent its records. An
      // admin's `list` and `status` are asked of every box, members' among
      // them (scheduler.js), and the box's prose went into the reply as it
      // wrote it: a member's box answered with lines laid out as other
      // hosts' lines and an instruction to stop every session, which an
      // agent holding the admin's credential read as the fleet's listing
      // (eighth audit). The records say everything the prose did that
      // anybody acts on — what runs, what can be resumed, whose, and the
      // link to drive it — so the admin loses no answer, only the box's
      // choice of words. A box that sent none has said nothing the
      // coordinator can vouch for, and is quoted below as its own.
      /** @param {any} r */
      const ours = (r) =>
        (spec.verb === 'list' && r.ok !== false && Array.isArray(r.sessions))
        || (filtering && (Array.isArray(r.sessions) || (spec.verb === 'list' && r.ok !== false)));
      const rendered = new Map(
        results.map((r) => [
          r.hostId,
          ours(r) ? describeSessions(sessions.filter((s) => s.hostId === r.hostId), filtering) : (r.text ?? ''),
        ]),
      );

      // COVERAGE, when the question was "what am I connected to". A fan-out
      // returns one reply per host, and for `connect` the interesting part is
      // where they DISAGREE: a credential reaches the hosts that were
      // reachable when it was stored, so a machine enrolled later has none.
      // Merging that into a per-provider list of hosts is what lets a screen
      // say "missing on deb14" instead of implying the fleet is uniform.
      const connections = mergeConnections(results);

      // THE SAME QUESTION FOR PROFILES, and the attribution is the answer
      // rather than decoration: a profile lives on one box, and `start` on a
      // host that does not have it is refused. A merged list that lost which
      // machine each came from would be a picker that sends people at the wrong
      // one. Undefined rather than [] when no host answered with the key at
      // all — a fleet of hosts too old to know the verb has not told us there
      // are no profiles, and null is cannot-tell.
      //
      // ONLY WHEN PROFILES WERE THE QUESTION, for a member: those are asked of
      // the boxes that act for them (scheduler.js), and a box answering their
      // `list` or `status` with a profiles key of its own put entries in their
      // reply from wherever it was asked (sixth audit). Secrets the same.
      const answers = (/** @type {string} */ verb) => !filtering || spec.verb === verb;
      const profiles = answers('profiles') && results.some((r) => Array.isArray(r.profiles))
        ? results.flatMap((r) => (r.profiles || []).map((/** @type {any} */ p) => ({ ...p, hostId: r.hostId })))
        : undefined;

      // THE SAME MERGE FOR SECRETS, and the hostId matters for the same reason:
      // a named secret lives on one box, and `start { secret }` on a host that
      // does not hold it is refused, so a picker that lost which machine each
      // name came from would send people at the wrong one. Names only — the host
      // never sends a value, and there is nothing here that could carry one.
      const secrets = answers('secrets') && results.some((r) => Array.isArray(r.secrets))
        ? results.flatMap((r) => (r.secrets || []).map((/** @type {any} */ s) => ({ ...s, hostId: r.hostId })))
        : undefined;

      // A TEST ASKED OF EVERY BOX answers with what a box that holds the
      // token found, attributed to it. A box without one has nothing to
      // check, and its "No GitHub token is stored here" stays in its own line
      // of `hosts` rather than standing for the fleet.
      // WHICH MACHINES CAN REACH A HYPERVISOR, attributed, because the answer
      // is per machine and the app offers only the ones that could. Narrowed
      // to the fields a probe has, so nothing else a host put on it travels.
      //
      // ONLY MACHINES THAT ANSWERED. A machine that timed out, errored or is
      // too old to know the verb did not find the address unreachable; it
      // said nothing, and an entry reading `reachable: false` would be a claim
      // nobody made. Its sentence is in `hosts`.
      const probing = results.filter((r) => r?.xoprobe && typeof r.xoprobe === 'object');
      const probes = probing.length ? probing.map((r) => ({ hostId: r.hostId, ...narrowProbe(r.xoprobe) })) : undefined;
      // AND THE WAY ROUND IT when none did: a machine that can reach the
      // address through the asking phone instead (relays.js). Named only when
      // there is one that speaks it, so a phone offers it only when it can be
      // done; a coordinator before this never names one, and a phone then
      // offers nothing new.
      const through = spec.verb === 'xoprobe' && !(probes ?? []).some((p) => p.reachable) ? this.#relayHost(null, spec.requester?.email ?? null) : null;

      const checked = results.filter((r) => r?.check && typeof r.check === 'object');
      const answered = checked.find((r) => r.check.ok) ?? checked[0];
      const check = answered ? { ...answered.check, hostId: answered.hostId } : undefined;

      return {
        ok: results.some((r) => r.ok),
        fanout: true,
        ...(check ? { check } : {}),
        ...(connections ? { connections } : {}),
        ...(profiles ? { profiles } : {}),
        ...(secrets ? { secrets } : {}),
        ...(probes ? { probes } : {}),
        ...(through ? { relay: { hostId: through.hostId } } : {}),
        // Attribution is not decoration: two hosts can hold sessions with the
        // same name, and a merged list that loses which box each came from
        // cannot be acted on.
        sessions,
        hosts: results.map(({ hostId, ok, error }) => ({ hostId, ok, text: rendered.get(hostId) ?? '', error })),
        // EVERYTHING ELSE A BOX SAID IS QUOTED AS ITS OWN, on one line under
        // its name: an unnamed `status`, its profiles, a refusal. Merged as
        // `host: text`, a box's newlines started lines of the merged reply,
        // and one laid out as `ops-box: …` was another host's answer to
        // whoever read it (eighth audit). `hosts` keeps each box's words in
        // a field that names it, where a line cannot pass for another's.
        text: results
          .map((r) => (ours(r) ? `${r.hostId}: ${rendered.get(r.hostId) ?? ''}` : boxSaid(r.hostId, r.text)))
          .join('\n'),
      };
    }

    // A MEMBER'S SESSION IS NOT SENT TO A RUNNER. A runner is handed its
    // owner's sign-in and nobody else's (claude.js, answerLogin), so it holds
    // nothing a member's session could run on.
    if (spec.verb === 'start' && spec.params?.member && placement.host?.ephemeral) {
      return {
        ok: false,
        error: { code: 'member_needs_a_box' },
        text: `${placement.host.hostId} is a temporary machine, and it holds only its owner’s sign-in. Start ${spec.params.memberName || spec.params.member} on a permanent machine its custodians approved.`,
      };
    }
    if ((spec.verb === 'start' || spec.verb === 'resume') && placement.host) spec = this.#boxSecrets(spec, placement.host);
    // WHAT A CHILD RUNS ON, now its machine is known: the machine's own
    // setting where its admins set one, else the fleet's (spawn.js). A
    // member's child goes on to be cut to the machine like any member start;
    // an own child carries the list as `engines`, or none for Claude Code.
    if (spec.verb === 'start' && spec.spawnGrant && placement.host) {
      const run = this.#childEnginesOn(spec, placement.host);
      if (run.ok === false) return this.#notSpawnable(spec, null, { noEngine: run.why === 'none', pinned: false });
      if (spec.params?.member !== undefined) spec = { ...spec, memberEngines: run.engines };
      else if (run.engines) spec = { ...spec, ownEngines: run.engines, params: { ...spec.params, engines: encodeEngines(run.engines) } };
      else {
        const { engines: _none, ...rest } = spec.params ?? {};
        spec = { ...spec, ownEngines: undefined, params: rest };
      }
    }
    // THE MEMBER'S ENGINES, cut to what this machine runs (docs/engines.md).
    /** @type {string} */
    let enginesNote = '';
    if (spec.verb === 'start' && Array.isArray(spec.memberEngines) && placement.host) {
      const cut = this.#enginesFor(spec, placement.host);
      if (cut.ok === false) return cut;
      spec = cut.spec;
      enginesNote = cut.note;
    }
    const outdated = placement.host ? this.#cannotCarry(placement.host, spec) : null;
    if (outdated) return outdated;
    // A PERSON'S OWN ENGINES, NONE OF WHICH THIS MACHINE RUNS, are not sent
    // to it: the box would leave every one out and refuse, and it can be said
    // here, with what the machine does run.
    if (spec.verb === 'start' && Array.isArray(spec.ownEngines) && placement.host) {
      const none = this.#ownEnginesOn(spec.ownEngines, placement.host);
      if (none) return none;
    }
    // A MACHINE THAT SAYS WHICH ENGINES IT RUNS, AND NOT THIS ONE, is not
    // asked to sign it in: said here, with what it does run, so a screen that
    // draws the action from a machine's `engines` is never answered by a
    // refusal it could have known (C-2). One that reported no list is asked,
    // and answers for itself.
    if (spec.verb === 'enginesignin' && placement.host) {
      const runs = /** @type {any} */ (placement.host.health)?.engines;
      const engine = String(spec.params?.engine ?? '');
      const says = (/** @type {string} */ e) => ENGINES[/** @type {keyof typeof ENGINES} */ (e)]?.says ?? e;
      if (Array.isArray(runs) && !runs.includes(engine)) {
        return {
          ok: false,
          error: { code: 'no_engine' },
          text: `${placement.host.hostId} does not run ${says(engine)}. It runs ${runs.filter((/** @type {unknown} */ e) => typeof e === 'string').slice(0, 8).map(says).join(', ') || 'nothing it named'}. Sign ${says(engine)} in on a machine that runs it.`,
        };
      }
    }
    // A MACHINE THAT SAYS IT CANNOT BE REBOOTED, OR UPGRADED, FROM HERE is
    // not asked to (health `platform`, registry.js platformShape): a Mac,
    // which FileVault leaves at its unlock screen after a reboot nobody is
    // there for, and whose system updates are not the packages `upgrade`
    // installs. Refused here in the words its page uses,
    // so an agent is told what a phone is shown (C-2), and a box that has
    // not said is asked, and answers for itself.
    const unable = placement.host ? cannotFromHere(spec.verb, placement.host) : null;
    if (unable) return unable;

    // THE TASK'S LOCK, taken now that the box is known and before anything is
    // sent, so of two starts on one task the second is refused here and never
    // reaches a box (docs/tasks.md, "One assignee, one lock").
    const onTask = spec.verb === 'start' && typeof spec.params?.taskId === 'string' ? String(spec.params.taskId) : '';
    const lockedOn = String(placement.host?.hostId || '');
    if (onTask) {
      // THE TASK AS IT IS NOW, asked again in the same breath as the lock.
      // The first asking (#startOn, above) is before a machine is chosen,
      // and choosing one can wait: for an approval's digest, and in the
      // seconds after a deploy for a box's first report. No lock is held in
      // that wait, so the task could be rewritten in it and was: a session
      // told "Tidy the docs" was locked onto a record that read "Reset the
      // production database", with a `words` line in its history dated
      // before its own start. Nothing between here and the lock waits, so
      // what this compares is what the lock is taken on.
      const still = this.#startOn(spec.requester, spec.params ?? {});
      if (!still.ok) return still;
      const locked = this.tasks.lock(this.#who(spec.requester), onTask, { member: String(spec.params?.member ?? ''), branch: String(spec.params?.taskBranch ?? ''), hostId: lockedOn });
      if (!locked.ok) return locked;
      this.onStateChanged?.();
    }
    // THE APPROVAL THIS START GOES AHEAD ON, taken now: it is for one start,
    // and of two that found the same one the second is asked to wait again.
    if (spec.approvalId) {
      if (!this.budgets.take(spec.approvalId)) {
        if (onTask) this.tasks.unlock(onTask, lockedOn);
        return { ok: false, error: { code: 'needs_approval' }, text: `${spec.approvalId} was used by another start a moment ago, or ran out. Start it again to ask for a new one; nothing was sent.` };
      }
      this.record({ event: 'approval.used', actor: spec.actor ?? null, text: `${spec.approvalId} was used to start a session as ${spec.memberSays || spec.params?.member}${onTask ? ` on ${onTask}` : ''}` });
      this.onStateChanged?.();
    }

    const sentAt = this.now();
    try {
      // A send that throws before it returns (an intent that cannot be built
      // for this box) sent nothing either, and is marked as the two inside
      // `send` are.
      /** @type {Promise<any>} */
      let sending;
      try {
        sending = this.send(placement.host, spec);
      } catch (e) {
        throw Object.assign(e instanceof Error ? e : new Error(String(e)), { notSent: true });
      }
      const answer = explainUnsupportedVersion(
        explainUnknownVerb(await sending, placement.host),
        placement.host,
      );
      if (onTask) {
        // THE BOX'S ANSWER DECIDES THE LOCK. A refusal started nothing, so
        // the lock goes and nothing is written down. A start names its
        // session, and the lock is that session's from here.
        const started = answer?.ok !== false && Array.isArray(answer?.sessions) && typeof answer.sessions[0]?.name === 'string' ? answer.sessions[0].name : '';
        if (started) this.tasks.confirm(onTask, { session: started, hostId: lockedOn });
        else if (answer?.ok === false) this.tasks.unlock(onTask, lockedOn);
        this.onStateChanged?.();
      }
      // WHOSE SPENDING THIS SESSION IS (docs/budgets.md). A session the fleet
      // started as a member counts from nothing; one it resumed counts from
      // the first figure its box reports. A start the box refused spent
      // nothing, and the approval it was let through on is good again.
      if (spec.verb === 'start' && typeof spec.params?.member === 'string') {
        const named = answer?.ok !== false && Array.isArray(answer?.sessions) && typeof answer.sessions[0]?.name === 'string' ? answer.sessions[0].name : '';
        if (named) this.budgets.started(spec.params.member, `${lockedOn}\n${named}`);
        else if (answer?.ok === false && spec.approvalId) this.budgets.giveBack(spec.approvalId);
        this.onStateChanged?.();
      } else if (spec.verb === 'resume' && answer?.ok !== false && typeof spec.params?.name === 'string') {
        const claim = this.registry.findSessions(spec.params.name).find((c) => c.host?.hostId === lockedOn);
        const as = typeof (/** @type {any} */ (claim)?.member) === 'string' ? /** @type {any} */ (claim).member : '';
        // WHICH MEMBER A SESSION IS, HERE, IS ITS BOX'S WORD. A person's own
        // box could say any member's name on a session of theirs, and their
        // resume of it would then spend that member's budget. So it counts
        // only when the person resuming could have started as that member:
        // then the box naming it gains them nothing they did not have.
        if (as && this.org.get(as) && this.org.standing(spec.requester ?? null, this.memberCustody).startAs.includes(as)) {
          this.budgets.resumed(as, `${lockedOn}\n${spec.params.name}`);
          this.onStateChanged?.();
        }
      }
      // THE SESSION IS REAL THE MOMENT THE HOST SAYS SO, not when the next
      // health frame happens to arrive.
      //
      // The registry learns which sessions exist only from those frames, and
      // placement for `status`, `peek` and `await` reads that list — so `start`
      // answered "Started X" and an await one call later was refused with "No
      // host reports a session named X. It may exist on a host that is
      // currently offline", about a session the same host had just confirmed
      // creating. Pushing health after `start` narrowed the window; it did not
      // close it, because the frame still has to travel.
      //
      // The reply already carries the record. Believing it costs nothing: the
      // next real frame overwrites this, and a session the host invented is a
      // session the host has.
      if (answer?.ok !== false && Array.isArray(answer?.sessions)) {
        this.registry.noteSessions(placement.host?.hostId || '', answer.sessions);
      }
      // WHOM A MESSAGE WAS SENT FOR, by the id its box gave it (protocol
      // 36): the intent's actor, which the box records as its sender. A
      // send's MCP task is made for that person and nobody else
      // (mcpTaskCreate).
      const sentFor = spec.verb === 'send' ? actorEmail(spec.actor) : null;
      if (sentFor && answer?.ok !== false && typeof answer?.messageId === 'string' && MESSAGE_ID_RE.test(answer.messageId) && typeof spec.params?.name === 'string') {
        this.mcpTasks.noteSent(placement.host?.hostId || '', answer.messageId, spec.params.name, sentFor);
      }
      // WHERE A TREE'S FIRST SESSION IS, for You › Delegations to name its
      // grant by (org-spawning.js). A display field only.
      const headed = spec.verb === 'start' && typeof spec.params?.tree === 'string' && !spec.spawnGrant && answer?.ok !== false
        && typeof answer?.sessions?.[0]?.name === 'string' ? answer.sessions[0].name : '';
      if (headed) {
        this.spawning.noteRoot(String(actorEmail(spec.actor) ?? ''), String(spec.params?.tree), lockedOn, headed);
        this.onStateChanged?.();
      }

      // A BOX'S HEALTH, ASKED OF IT, IS THE SAME BLOB /api/hosts FILTERS, and
      // it came back as the box wrote it. `health` is placed on any box,
      // because asking one hands it nothing of the asker's (scheduler.js), and
      // what it handed back was everything of everyone's: each session's name,
      // title, working directory, account and live prompt question, and the
      // bin. Any member could read the operator's box, or a box another member
      // enrolled, by asking it how it was (fifth Workers audit). So the reply
      // is attributed and filtered exactly as the stored frame is.
      if (spec.verb === 'health' && answer?.health && typeof answer.health === 'object') {
        const entry = placement.host;
        const health = visibleHost({ health: attributed(entry ?? {}, answer.health) }, spec.requester ?? null, entry, this.#actsFor(spec.requester), answer.health.egressSeen || answer.health.egressAllowed ? this.#peopleByOwner() : new Map()).health;
        // AND WHAT THE FLEET SPENT TODAY ASKING A MODEL ABOUT PANES, which is
        // the coordinator's to say and no box's (decide.js). Counters only:
        // nothing a pane said is kept anywhere to show.
        return withArchiveNote({ ...answer, health: { ...health, decide: { enabled: Boolean(this.decide), ...this.decideLimits.snapshot() } } }, spec, entry);
      }
      // SAID, when an engine the member names was left out on this machine:
      // the session started, on fewer engines than the record promises.
      const said = enginesNote && answer?.ok !== false ? { ...answer, text: `${answer?.text ? `${answer.text}\n` : ''}${enginesNote}` } : answer;
      // AND WHICH MACHINE A CHILD WENT TO, for the session that asked
      // (#onSessionAsk), and which one acted, for the operator's record,
      // which names the machine a verb reached and not the one asked for
      // (fleet-do.js #operatorAnswer, `reportHost`).
      return withArchiveNote((spec.spawnGrant || spec.reportHost) && said && typeof said === 'object' ? { ...said, hostId: lockedOn } : said, spec, placement.host);
    } catch (e) {
      // NOT GIVEN BACK, where the start may have left: a box that did not
      // answer may have started the session all the same, and an approval
      // is for one start.
      //
      // AND FOR THE SAME REASON ITS SPEND IS NOT KNOWN (docs/budgets.md). A
      // start as a member that got no answer was never counted: the session
      // ran, its box reported what it cost, and the member's month read
      // $0.00 because nothing here had heard it start. It is kept as a start
      // whose spend is unknown, which the member's row says, until that box
      // speaks of the session and it is counted from nothing.
      //
      // NOT WHEN NOTHING WAS SENT (`notSent`, from `send`). A send that
      // failed before anything left, a socket closing as it was written to
      // or an id already in flight, started nothing, and was kept all the
      // same: the member's month read "at least", and "one start got no
      // answer from its machine", until the month turned, about a start
      // this coordinator knew it never sent. Anything else is taken as a
      // box that may have acted, which is the side to be wrong on.
      const notSent = /** @type {any} */ (e)?.notSent === true;
      if (!notSent && spec.verb === 'start' && typeof spec.params?.member === 'string' && lockedOn && this.org.get(spec.params.member)) {
        this.budgets.unanswered(spec.params.member, lockedOn, sentAt);
        this.onStateChanged?.();
      }
      // AND WHAT THIS START TOOK FOR ITSELF GOES BACK, when nothing was
      // sent: the task's lock and the approval. Only the spend was spared,
      // so a start onto a socket that had just closed left its task saying
      // "deb132 has not answered yet" for the wait and five minutes more,
      // about a box that was never asked, and its approval used, so the
      // person who pressed Start again was sent to ask for another. Both
      // were taken by this start a few lines up, so nobody else's is undone
      // here: `unlock` leaves a lock that has a session, and `giveBack` an
      // approval that is not `used`.
      if (notSent && (onTask || spec.approvalId)) {
        if (onTask) this.tasks.unlock(onTask, lockedOn);
        if (spec.approvalId) this.budgets.giveBack(spec.approvalId);
        this.onStateChanged?.();
      }
      return { ok: false, error: { code: 'host_timeout' }, text: /** @type {Error} */ (e).message };
    }
  }

  /**
   * What a phone asks for when it opens, having been asleep while things
   * happened. Push wakes it; this tells it what it missed.
   *
   * On the core rather than in each coordinator's route, because the two had
   * already drifted — the Worker served 50 and the Node one served none at all.
   */
  /**
   * Offer an OAuth flow in place of the paste, for each provider this
   * deployment has registered a client with.
   *
   * The HOST publishes the catalogue and knows nothing about a GitHub App or a
   * Cloudflare OAuth client — correctly, since a client id and secret belong
   * to the deployment rather than to any machine. So the coordinator rewrites
   * the entries it can improve on, and leaves everything else alone.
   *
   * This used to say "Cloudflare is untouched, and always will be: there is no
   * third-party app program to rewrite it to." There is one — the correction
   * is in docs/connectors.md — and Cloudflare is now the second provider
   * through the same flow rather than a second design.
   *
   * ONLY FOR A CLIENT THAT CAN FINISH ONE. Both routes call this when the
   * request says `oauthFinish: true`, which the apps' credentials screens and
   * `/me` send: a flow now ends in POST /api/oauth/finish from whatever opened
   * the provider's page (githubCallback), and a client that predates that
   * would open a page that never finishes. Without the flag the paste route is
   * returned as the host sent it — and no state is minted, so the connect a
   * screen sends just to read what is connected costs nothing in the stores.
   *
   * @param {any} reply       a connect reply carrying `connections`
   * @param {string} hostId   where the flow must come back to
   * @param {string|null} email  whose credential this will be
   * @param {string} origin   this coordinator's public origin
   */
  offerOauth(reply, hostId, email, origin) {
    const catalogue = reply?.connections?.catalogue;
    if (!Array.isArray(catalogue)) return reply;

    /** @type {Record<string, { url: string, hint: string }>} */
    const offers = {};

    // THE HOST'S CHALLENGE, when it minted one. A host that holds the client
    // secret answers `connect` with a PKCE challenge per provider on the
    // catalogue entry, and from then on the code that comes back is worth
    // nothing to anybody but that host — this coordinator included. Shape
    // checked before it is built into a URL: 43 base64url characters is what
    // S256 produces and anything else is not a challenge.
    /** @param {string} provider */
    const challengeFrom = (provider) => {
      const entry = catalogue.find((c) => c?.provider === provider);
      const value = entry?.codeChallenge;
      return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
    };

    // An origin we cannot parse means no offer, and the paste route is
    // returned untouched. Better a working paste than an authorize URL built
    // out of something that was not an address. Each provider gets its OWN
    // state, minted into its own store, so one callback cannot redeem the
    // other's flow.
    // THROUGH THE RELAY, for a coordinator with the App's id and not its
    // secret: the person starts on the relay's page, which names this
    // coordinator, goes on to GitHub, and comes back through the relay, which
    // exchanges the code and sends them here with the token sealed to this
    // coordinator's key. No PKCE on this path, because the exchange is the relay's and the
    // verifier is the host's, and they never meet. The state is minted here
    // like any other, and redeemed once, here.
    const relayed = !this.githubApp?.clientSecret && this.githubApp?.clientId && this.oauthRelay;
    if ((this.githubApp?.clientId && this.githubApp?.clientSecret) || relayed) {
      const state = this.newId();
      const codeChallenge = relayed ? null : challengeFrom('github');
      const clientId = /** @type {string} */ (this.githubApp?.clientId);
      // THROUGH THE AUTH HOST when this fleet has a route, and then only
      // with the host's challenge: authorizeUrl refuses a flow without one,
      // and the paste route stays (CONTRACT-T §3.6).
      const via = relayed ? null : this.authRoute;
      const url = relayed
        ? relayAuthorizeUrl({ relay: relayed.url, fleet: relayed.fleet, state })
        : authorizeUrl({ clientId, origin, state, codeChallenge, via });
      // ONLY WITH A STATE KEPT. A store full of other people's live flows
      // refuses the mint rather than evicting theirs, and an authorize URL
      // whose state was never kept is a page that ends in "expired".
      if (url && this.pendingGithub.mint({ state, hostId, email, pkce: Boolean(codeChallenge), via: via?.origin, ...(relayed ? { relayed: true } : {}) })) {
        offers.github = {
          url,
          hint:
            'Choose which repositories Fleetwright may see. Nothing is copied or pasted — ' +
            'GitHub sends the result back, and you can change the repositories or uninstall ' +
            'it from your GitHub settings at any time.',
        };
      }
    }
    // ALL THREE OR NO OFFER. Without the scope list the authorize request asks
    // Cloudflare for nothing, and what comes back is a token that verifies and
    // then cannot do a single piece of work — a failure discovered four hours
    // into a session, which is the exact shape this catalogue exists to
    // prevent. A deployment that sets the id and secret but not the scopes
    // keeps the paste route, which works.
    if (this.cloudflareOauth?.clientId && this.cloudflareOauth?.clientSecret && this.cloudflareOauth?.scopes) {
      const state = this.newId();
      const codeChallenge = challengeFrom('cloudflare');
      const url = cloudflareAuthorizeUrl({
        clientId: this.cloudflareOauth.clientId,
        origin,
        state,
        scopes: this.cloudflareOauth.scopes,
        codeChallenge,
        via: this.authRoute,
      });
      if (url && this.pendingCloudflare.mint({ state, hostId, email, pkce: Boolean(codeChallenge), via: this.authRoute?.origin })) {
        offers.cloudflare = {
          url,
          hint:
            'Sign in to Cloudflare and approve the access this fleet asks for. Nothing is copied or ' +
            'pasted — Cloudflare sends the result back, and you can revoke it from your Cloudflare ' +
            'dashboard at any time.',
        };
      }
    }
    if (!Object.keys(offers).length) return reply;

    return {
      ...reply,
      connections: {
        ...reply.connections,
        catalogue: catalogue.map((c) =>
          offers[c?.provider]
            ? {
                ...c,
                url: offers[c.provider].url,
                // The app renders no paste field for this one: there is
                // nothing to copy, which is the entire point of the flow.
                flow: 'app',
                hint: offers[c.provider].hint,
              }
            : c,
        ),
      },
    };
  }

  /**
   * What a device needs to START signing in to GitHub by itself: the App's
   * client id, which is public and in every authorize URL anyway, and the
   * callback GitHub sends it back through. Not the client secret: that stays
   * in the minting Worker, which finishes the exchange (githubDeviceToken).
   *
   * @param {string} origin
   */
  githubDeviceStart(origin) {
    const clientId = this.githubApp?.clientId;
    if (!clientId) {
      return { ok: false, error: { code: 'not_configured' }, text: 'This fleet has no GitHub App configured, so there is nothing to sign in to GitHub with.' };
    }
    return { ok: true, clientId, ...this.#deviceReturn(origin, 'github') };
  }

  /**
   * A device finishing, or renewing, its own GitHub sign-in, through the
   * minting Worker.
   *
   * WHY THE MINTER AND NOT HERE. The exchange needs the App's client secret
   * and this process holds it, so it could make the exchange itself; but then
   * the person's GitHub token would come back through the part of the fleet
   * this project treats as compromised, and a phone's token is what starts
   * their runners and proves who they are to the minter. So the device seals
   * the code and its PKCE verifier (or its refresh token) to the minter's key,
   * this relays the ciphertext, the minter, which holds its own copy of the
   * secret, asks GitHub, and seals the answer to a key only the device has.
   * The code alone is no use to this process: GitHub refuses it without the
   * verifier that never left the phone.
   *
   * NOR A BOX'S. A box that finishes a person's Connect holds its own
   * verifier and is handed the code (#exchangeOnHost), and the sign-in the
   * minter records here is what lets a request open that person's vault and
   * approve a key. So every code this coordinator handed a box in the last
   * ten minutes goes beside the ciphertext, as a hash, and the minter refuses
   * one it finds inside: a sign-in started for a box is never a device's,
   * whoever's credential sends it (#rememberBoxSignIn, G11).
   *
   * @param {{ email?: string|null }|null} requester @param {any} body
   * @returns {Promise<Record<string, unknown>>}
   */
  async githubDeviceToken(requester, body) {
    const email = String(requester?.email || '').toLowerCase();
    const sealed = body?.sealed;
    if (!sealed || typeof sealed !== 'object' || JSON.stringify(sealed).length > 8192) {
      return { ok: false, error: { code: 'bad_params' }, text: 'That is not a sealed GitHub sign-in.' };
    }
    if (!this.minter?.github) {
      return {
        ok: false,
        error: { code: 'no_minter' },
        text: 'This fleet has no minting Worker to finish a GitHub sign-in on a device. See docs/runner-central.md.',
      };
    }
    // A FEW A MINUTE PER PERSON is a sign-in and a renewal with room to retry;
    // more is something else.
    const now = this.now();
    const key = `github:${email}`;
    const recent = (this.claudeAsks.get(key) || []).filter((t) => now - t < MINT_WINDOW_MS);
    if (recent.length >= MAX_GITHUB_PER_WINDOW) {
      return { ok: false, error: { code: 'too_many' }, text: 'Too many GitHub sign-ins in ten minutes. Wait a little and try again.' };
    }
    recent.push(now);
    this.claudeAsks.set(key, recent);
    const r = await this.minter.github({ sealed: { epk: sealed.epk, iv: sealed.iv, ct: sealed.ct }, boxCodes: this.#boxSignInsNow() }).then(
      (x) => (x && typeof x === 'object' ? x : { ok: false, error: { code: 'refused' }, text: 'The minting Worker gave no answer.' }),
      (e) => ({ ok: false, error: { code: 'minter_unreachable' }, text: `The minting Worker did not answer: ${/** @type {Error} */ (e).message}.` }),
    );
    return r.ok
      ? { ok: true, sealed: r.sealed, text: String(r.text || '') }
      : { ok: false, error: { code: String(r.error?.code || 'refused') }, text: String(r.text || 'The minting Worker refused it.') };
  }

  /**
   * The codes handed to boxes that may still be live, as hashes: SHA-256, hex,
   * which is how the minter compares one (minter/github.js). Kept in storage
   * (fleet-do.js, `boxSignIns`), because this object is evicted between
   * messages as a matter of course, and a box that waited for that would
   * otherwise find the list empty.
   * @type {Map<string, number>}
   */
  #boxSignIns = new Map();

  /** The live hashes, the expired ones dropped. */
  #boxSignInsNow() {
    const now = this.now();
    for (const [hash, at] of this.#boxSignIns) if (now - at >= BOX_SIGN_IN_TTL_MS) this.#boxSignIns.delete(hash);
    return [...this.#boxSignIns.keys()];
  }

  /**
   * Remember a GitHub code as a box's BEFORE the box is handed it, so the
   * minting Worker refuses to record it as a device's sign-in
   * (githubDeviceToken). False when MAX_BOX_SIGN_INS are already remembered,
   * and then the box is not handed the code.
   *
   * WHY THE CODE AND NOT WHO SENDS IT. A box's root or sidecar account seals
   * the code with the verifier it minted, and sends it with whatever fleet
   * credential it can find; the coordinator cannot read the seal and the
   * minter cannot tell one verifier from another. What only this process
   * knows is which codes it relayed to a box, so that is what it says.
   *
   * Written to storage before the code leaves: a Durable Object holds an
   * outgoing message until the writes before it are done, so the box is never
   * holding a code the list in storage does not have.
   *
   * @param {string} code
   */
  async #rememberBoxSignIn(code) {
    const hash = await hashSecret(code);
    if (this.#boxSignInsNow().length >= MAX_BOX_SIGN_INS) return false;
    this.#boxSignIns.set(hash, this.now());
    this.onStateChanged?.();
    return true;
  }

  /**
   * For storage: each remembered hash and when, the live ones only.
   * @returns {Array<[string, number]>}
   */
  serialiseBoxSignIns() {
    this.#boxSignInsNow();
    return [...this.#boxSignIns];
  }

  /**
   * Back from storage, each row checked as if a stranger wrote it, and only
   * what is still inside its window.
   * @param {unknown} saved
   */
  restoreBoxSignIns(saved) {
    const now = this.now();
    for (const row of Array.isArray(saved) ? saved.slice(0, MAX_BOX_SIGN_INS) : []) {
      if (!Array.isArray(row) || typeof row[0] !== 'string' || !BOX_SIGN_IN_RE.test(row[0])) continue;
      const at = row[1];
      if (typeof at !== 'number' || !Number.isFinite(at) || at > now || now - at >= BOX_SIGN_IN_TTL_MS) continue;
      this.#boxSignIns.set(row[0], at);
    }
  }

  /**
   * What a device needs to sign in to Cloudflare for its person's vault: the
   * client id, the scopes this fleet asks for and the page to open. Not the
   * client secret, which the minting Worker holds for the exchange.
   *
   * @param {string} origin
   */
  cloudflareDeviceStart(origin) {
    const c = this.cloudflareOauth;
    if (!c?.clientId || !c?.scopes) {
      return { ok: false, error: { code: 'not_configured' }, text: 'This fleet has no Cloudflare sign-in configured.' };
    }
    return {
      ok: true,
      clientId: c.clientId,
      ...this.#deviceReturn(origin, 'cloudflare'),
      authorizeUrl: 'https://dash.cloudflare.com/oauth2/auth',
      scopes: c.scopes,
    };
  }

  /**
   * Where a phone's own sign-in comes back, and what its state starts with.
   * Both apps read these from here and build nothing of their own, so a
   * fleet with a route through the auth host sends its phones there by
   * saying so: the auth host's callback, and `d.<slug>.`, which still starts
   * with the `d.` each app tells its own sign-ins apart by (auth-host.js).
   *
   * @param {string} origin @param {'github'|'cloudflare'} provider
   */
  #deviceReturn(origin, provider) {
    const via = this.authRoute;
    return { redirectUri: `${via ? via.origin : origin}/oauth/${provider}/callback`, statePrefix: via ? `d.${via.slug}.` : 'd.' };
  }

  /**
   * A person reads or changes their vault: lists it, keeps or forgets an item,
   * finishes a sign-in for it, approves a box or removes one.
   *
   * All of it is sealed on their device to the minting Worker's key, and this
   * relays it unread with one thing beside it: which fleet account sent it.
   * The minter checks that against the account named inside the seal before
   * a box approval can name anybody (src/fleet/minter/vault.js), so this
   * coordinator's word is needed for that and is not enough on its own. The
   * answer comes back sealed to a key the device made for it.
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester @param {any} body
   * @returns {Promise<Record<string, unknown>>}
   */
  async vaultDevice(requester, body) {
    const email = String(requester?.email || '').toLowerCase();
    if (!email) return { ok: false, error: { code: 'not_signed_in' }, text: 'Sign in first: a vault belongs to a person.' };
    const sealed = body?.sealed;
    if (!sealed || typeof sealed !== 'object' || JSON.stringify(sealed).length > 16_384) {
      return { ok: false, error: { code: 'bad_params' }, text: 'That is not a sealed vault request.' };
    }
    if (!this.minter?.vault) {
      return { ok: false, error: { code: 'no_minter' }, text: 'This fleet has no minting Worker to keep a vault. See docs/vault.md.' };
    }
    const now = this.now();
    const key = `vault:${email}`;
    const recent = (this.claudeAsks.get(key) || []).filter((t) => now - t < MINT_WINDOW_MS);
    if (recent.length >= MAX_VAULT_PER_WINDOW) {
      return { ok: false, error: { code: 'too_many' }, text: 'Too many vault changes in ten minutes. Wait a little and try again.' };
    }
    recent.push(now);
    this.claudeAsks.set(key, recent);
    // `admin` is read by the minter at one moment only: when nobody
    // administers the organization there yet and the first admin files
    // themselves (minter/org.js). It can give nothing after that.
    const r = await this.minter.vault('device', { sealed: { epk: sealed.epk, iv: sealed.iv, ct: sealed.ct }, email, admin: Boolean(requester?.admin) }).then(
      (x) => (x && typeof x === 'object' ? x : { ok: false, error: { code: 'refused' }, text: 'The minting Worker gave no answer.' }),
      (e) => ({ ok: false, error: { code: 'minter_unreachable' }, text: `The minting Worker did not answer: ${/** @type {Error} */ (e).message}.` }),
    );
    // WHAT CHANGED, in the minter's own words, which never carry a value.
    this.record({ event: r.ok ? 'vault.changed' : 'vault.refused', actor: email, text: `${email}: ${String(r.text || '').slice(0, 200)}` });
    if (r.ok && r.changed === true) this.#vaultChanged();
    // A CUSTODIAN CHANGED SOMEBODY'S VAULT, and the minter says whom to tell
    // (docs/members.md). Their own phones only. The minter keeps the same
    // line beside the vault, where its owner reads it whatever happens here.
    const notify = r.ok ? r.notify : null;
    const owner = String(notify?.email || '').toLowerCase();
    if (owner && owner !== email && typeof notify.text === 'string') {
      const said = oneLine(notify.text, 240);
      this.record({ event: 'vault.custody', actor: owner, text: `${owner}: ${said}` });
      const own = this.#devicesOf(owner).filter((d) => String(d.actor || '').replace(/^fleet:/, '').toLowerCase() === owner);
      if (this.push && own.length) {
        await this.push.send(own, { title: 'A manager changed your vault', body: `${said} You › Credentials lists what your managers changed, and turns it off.`, data: { event: 'vault.custody', kind: 'vault-custody', name: '', hostId: '', url: '' } }).catch(() => {});
      }
    }
    return r.ok
      ? { ok: true, sealed: r.sealed, text: String(r.text || '') }
      : { ok: false, error: { code: String(r.error?.code || 'refused') }, text: String(r.text || 'The minting Worker refused it.') };
  }

  /**
   * Tell every permanent box to ask the vault now, because somebody's vault
   * just changed. A box asked every ten minutes and heard nothing in between:
   * a Claude login forgotten and kept again at 18:19 reached vnic-runner-oci
   * at 18:29, and no session could start there in the meantime.
   *
   * WHO AND WHAT ARE NOT SAID, and need not be: the vault answers each box
   * only for the people who approved it, so a box nobody's change touched
   * asks and is given what it already holds. A runner is skipped; it asks
   * for its owner's login on its own clock (runner-login.js). A box from
   * before this frame refuses it as a malformed intent and asks at its own
   * ten minutes, as before.
   */
  #vaultChanged() {
    for (const host of this.registry.hosts.values()) {
      if (host?.ephemeral) continue;
      try {
        host?.send?.({ v: PROTOCOL_VERSION, kind: 'vault-changed' });
      } catch { /* the socket is going; that box asks when it is back */ }
    }
  }

  /** When the minter was last asked after the kept Claude sign-ins (checkClaudeSignIns). */
  #claudeCheckedAt = 0;

  /**
   * Whose phones hear about a Claude sign-in: the person's own and the
   * admins', as it always was, or for an agent member each custodian's own.
   *
   * @param {string} email  the person, or the member's principal
   * @param {string|null} member
   * @param {unknown} tell  the member's custodians, as the minter listed them
   */
  #whoToTell(email, member, tell) {
    if (!member) {
      const devices = this.#devicesOf(email);
      const own = devices.filter((d) => String(d.actor || '').replace(/^fleet:/, '').toLowerCase() === email);
      return { own, admins: devices.filter((d) => !own.includes(d)), whose: email };
    }
    const custodians = (Array.isArray(tell) ? tell : []).slice(0, 64).map((a) => String(a).toLowerCase());
    const seen = new Set();
    const theirs = custodians.flatMap((a) => this.#devicesOf(a).filter((d) => String(d.actor || '').replace(/^fleet:/, '').toLowerCase() === a))
      .filter((d) => !seen.has(d) && seen.add(d));
    return { own: [], admins: theirs, whose: this.org.get(member)?.name ?? member };
  }

  /**
   * Ask the minter after every kept Claude sign-in, and tell each person whose
   * sign-in Anthropic has ended, on their phones. Called from the alarm
   * (fleet-do.js), at most every CLAUDE_CHECK_MS.
   *
   * A SIGN-IN ENDED ON claude.ai, or by a new sign-in somewhere else, was
   * found out on vnic-runner-oci when a session would not start, and by
   * nobody before that. The minter does the asking, against Anthropic, and
   * names each ended sign-in once (src/fleet/minter/claude-login.js,
   * checkClaude); this tells the person and records it.
   *
   * THEIR OWN PHONES are told "your", and an admin's phone is told whose,
   * as a pool's news is split (#pushPool). Drawn by the system tray, not
   * the app: the app has nothing to show for it but the setup it already has.
   *
   * @returns {Promise<number>} how many people were told
   */
  async checkClaudeSignIns() {
    const now = this.now();
    if (!this.minter?.claude || now - this.#claudeCheckedAt < CLAUDE_CHECK_MS) return 0;
    this.#claudeCheckedAt = now;
    /** @type {any} */
    // WHO IS IN THIS FLEET, as a box's vault request lists them: the minter
    // asks after this fleet's people's sign-ins and nobody else's.
    const r = await this.minter.claude('check', { members: this.#members() }).catch((/** @type {any} */ e) => {
      this.log.warn(`coordinator: could not ask the minter after the Claude sign-ins: ${e?.message || e}`);
      return null;
    });
    if (r && !r.ok) this.log.warn(`coordinator: the minter would not say how the Claude sign-ins are: ${String(r.text || r.code || 'no reason given').slice(0, 200)}`);
    if (!r?.ok || !Array.isArray(r.ended)) return 0;
    let told = 0;
    for (const e of r.ended.slice(0, 100)) {
      // A MEMBER'S SIGN-IN has no address: it is told to its custodians,
      // as the minter lists them (`tell`), under the member's name.
      const member = typeof e?.member === 'string' && MEMBER_ID_RE.test(e.member) ? e.member : null;
      const email = member ? `member:${member}` : String(e?.email || '').trim().toLowerCase();
      if (!member && !/^[^\s@]{1,64}@[^\s@]{1,190}$/.test(email)) continue;
      const at = Number(e.at);
      const hhmm = (/** @type {number} */ t) => new Date(t).toISOString().slice(11, 16);
      const when = Number.isFinite(at) ? ` at ${hhmm(at)} UTC` : '';
      // WHAT THE MINTER'S RECORD SAYS ENDED IT, and nothing stronger: this
      // said "ended outside the fleet" from the refusal alone, and a renewal
      // this fleet cut off or dropped ends a sign-in the same way. A minter
      // from before the verdict says nothing, and neither does this.
      const kind = String(e.verdict?.kind || '');
      const lostAt = Number(e.verdict?.at);
      const lost = Number.isFinite(lostAt) ? ` at ${hhmm(lostAt)} UTC` : '';
      const cause = kind === 'outside'
        ? `It was ended outside the fleet: Claude refused to renew it${when}, and the record shows nothing in the fleet renewing it before that.`
        : kind === 'cut'
          ? `A renewal${lost} was cut off before its answer was kept, so this fleet lost it. Claude refused the next one${when}.`
          : kind === 'dropped'
            ? `A renewal${lost} was not kept, because a new sign-in was being kept at the same moment, so this fleet lost it. Claude refused the next one${when}.`
            : kind === 'expired'
              ? `Its refresh token ran out${lost}, before this fleet renewed it. Claude refused the next renewal${when}.`
              : `Claude refused to renew it${when}.`;
      this.record({ event: 'claude.ended', actor: email, text: `${email}: ${cause} (${String(e.why || '').slice(0, 160)})` });
      told += 1;
      if (!this.push) continue;
      const { own, admins, whose } = this.#whoToTell(email, member, e.tell);
      const body = `${cause} Sessions cannot start with it. Sign in to Claude again from your phone or the signing page.`;
      const data = { event: 'claude.ended', kind: 'claude-ended', name: '', hostId: '', url: '' };
      const said = kind === 'outside' ? 'was ended' : 'stopped working';
      try {
        if (own.length) await this.push.send(own, { title: `Your Claude sign-in ${said}`, body, data });
        if (admins.length) await this.push.send(admins, { title: `${whose}’s Claude sign-in ${said}`, body: member ? body.replace('Sign in to Claude again', 'Sign it in to Claude again') : body.replace('from your phone', 'from their phone'), data });
      } catch { /* recorded above; a phone not told is no reason to stop telling the next */ }
    }
    // REFUSED AT THE USAGE ADDRESS (claude-login.js, checkClaude): renewing
    // works, so it is not ended, and the minter is not renewing for it, since
    // each renewal ends the token every box holds. Told once, saying only
    // what was seen: where it was refused, with what, and whether renewing
    // was tried. What would mend it is not known, so it is not promised.
    for (const e of (Array.isArray(r.refused) ? r.refused : []).slice(0, 100)) {
      // A MEMBER'S SIGN-IN has no address: it is told to its custodians,
      // as the minter lists them (`tell`), under the member's name.
      const member = typeof e?.member === 'string' && MEMBER_ID_RE.test(e.member) ? e.member : null;
      const email = member ? `member:${member}` : String(e?.email || '').trim().toLowerCase();
      if (!member && !/^[^\s@]{1,64}@[^\s@]{1,190}$/.test(email)) continue;
      const at = Number(e.at);
      const when = Number.isFinite(at) ? ` at ${new Date(at).toISOString().slice(11, 16)} UTC` : '';
      const status = e.status === 403 ? 403 : e.status === 401 ? 401 : null;
      const cause = status === 403
        ? `Claude refused this sign-in’s access token${when} when the fleet asked for its usage (403: not allowed, rather than run out). Renewing does not change that, so the fleet is not renewing for it. Sessions may still work.`
        : `Claude refused this sign-in’s access token${when} when the fleet asked for its usage${status ? ` (${status})` : ''}, and again straight after the fleet renewed it, so the fleet has stopped renewing for it until it is due. Sessions may be refused too.`;
      this.record({ event: 'claude.refused', actor: email, text: `${email}: ${cause}` });
      told += 1;
      if (!this.push) continue;
      const { own, admins, whose } = this.#whoToTell(email, member, e.tell);
      const body = `${cause} Signing in to Claude again from your phone or the signing page may mend it.`;
      const data = { event: 'claude.refused', kind: 'claude-ended', name: '', hostId: '', url: '' };
      try {
        if (own.length) await this.push.send(own, { title: 'Claude refused your sign-in’s access token', body, data });
        if (admins.length) await this.push.send(admins, { title: `Claude refused ${whose}’s access token`, body: member ? body.replace('Signing in to Claude again', 'Signing it in to Claude again') : body.replace('from your phone', 'from their phone'), data });
      } catch { /* recorded above */ }
    }
    return told;
  }

  /**
   * Where GitHub sends a browser back: hand the code on, and connect nothing.
   *
   * THIS USED TO FINISH THE FLOW, and that was the hole. The request carries
   * no fleet credential, so the redeemed state was taken as proof of who was
   * on the other end — and it proves only who STARTED the flow. A member
   * forwarded the github.com link from their own Connect; whoever authorized
   * it had their token exchanged here and filed under that member, on a box
   * the member could have enrolled themselves. Now this answers with a page
   * that hands the code and state to whatever holds a credential — the app,
   * or the `/me` page's own storage — and finishGithubAuthorization, behind
   * the credential gate, finishes only for the person who started it.
   *
   * The state is not looked up here, so nothing about it is spent or told:
   * an unknown one gets the same page and is refused at the finish.
   *
   * @param {{ code?: unknown, state?: unknown, setupAction?: unknown }} args
   */
  githubCallback({ code, state, setupAction }) {
    if (!this.githubApp?.clientId || !this.githubApp?.clientSecret) {
      return { ok: false, text: 'This fleet has no GitHub App configured.' };
    }
    // A SIGN-IN A DEVICE STARTED, for the device's own use (starting a
    // runner, depositing a Claude login) with no box anywhere. The phone made
    // this state and holds the PKCE verifier; the code goes back to it, and it
    // finishes the exchange through the minting Worker, so the token never
    // comes near this process. See githubDeviceToken.
    // WHOSE STATE THIS IS, with the auth host's route read off the front of
    // it when this fleet has one. Another fleet's is null: an expired link
    // here, and never looked up (oauth.js, arrivedState).
    const arrived = state ? arrivedState(state, this.authRoute) : null;
    if (arrived?.kind === 'device') {
      const back = deviceReturnUrl({ code, state: arrived.state });
      return back
        ? { ok: true, device: back, text: 'Back to Fleetwright to finish signing in to GitHub.' }
        : { ok: false, text: 'GitHub did not send back a code to finish signing in with. Try again from the app.' };
    }
    // THE SAME FOR THE BROWSER'S SIGNING PAGE, which goes back to the one
    // signing origin this coordinator was given. The code is worth nothing
    // here: the verifier never left that page.
    if (arrived?.kind === 'signer') {
      const back = signerReturnUrl({ code, state: arrived.state, signingOrigin: this.signingOrigin });
      return back
        ? { ok: true, device: back, text: 'Back to the signing page to finish signing in to GitHub.' }
        : { ok: false, text: this.signingOrigin ? 'GitHub did not send back a code to finish signing in with. Try again from the signing page.' : 'This fleet has no signing page for a browser.' };
    }
    // TWO FLOWS ARRIVE AT THIS ONE URL, and only one of them was ours.
    //
    //   AUTHORIZATION — somebody tapped Connect in the app. We minted a
    //     state, GitHub hands it back, and there is a person to attach the
    //     token to.
    //
    //   INSTALLATION — somebody installed the App from GitHub's own page.
    //     GitHub sends `installation_id` and `setup_action=install` and NO
    //     state, because we did not start it.
    //
    // The second was being reported as "that sign-in link has expired or was
    // already used", which is alarming and untrue: nothing expired, the
    // install worked. A real report of it:
    //
    //   /oauth/github/callback?code=…&installation_id=159793900&setup_action=install
    //
    // NOT ATTRIBUTED TO WHOEVER LOADED THE PAGE. No state means no verified
    // actor, and storing a token for the person who happens to be holding the
    // URL is precisely the thing every other flow here refuses to do. So this
    // says what happened and where to finish, and stores nothing.
    if (!state && setupAction) {
      return {
        ok: true,
        installed: true,
        text:
          'The Fleetwright GitHub App is installed on your account. ' +
          'To connect it to your Fleetwright sign-in, open the app and tap Connect under GitHub — ' +
          'that step is what tells the fleet which account is yours.',
      };
    }
    if (!arrived) return { ok: false, text: 'That sign-in link has expired or was already used. Start again from the app.' };
    if (typeof code !== 'string' || !code) return { ok: false, text: 'GitHub did not send an authorization code back.' };
    const finish = handBack({ provider: 'github', state: arrived.state, code });
    if (!finish) return { ok: false, text: 'That sign-in link has expired or was already used. Start again from the app.' };
    return { ok: true, finish, text: 'Back to Fleetwright to finish connecting GitHub. Nothing is connected until it is finished there, as you.' };
  }

  /**
   * Where the OAuth relay sends a browser back with the token sealed to this
   * coordinator: the GitHub callback above, for the relayed path. It hands the
   * sealed token on and opens nothing, for the same reason.
   *
   * @param {{ state?: unknown, sealed?: unknown, error?: unknown }} args
   */
  relayedGithubCallback({ state, sealed, error }) {
    if (!this.oauthRelay || !this.githubApp?.clientId) return { ok: false, text: 'This fleet does not sign in to GitHub through the relay.' };
    if (typeof error === 'string' && error) {
      // One word from the relay, mapped here, never echoed: the query is
      // something anybody can write.
      const words = /** @type {Record<string, string>} */ ({
        denied: 'GitHub was not authorised, so nothing was connected.',
        limited: 'The relay is limiting how many sign-ins this fleet makes in an hour. Try again later.',
        exchange: 'GitHub did not accept the sign-in. Start again from the app.',
        unavailable: 'The relay cannot finish GitHub sign-ins at the moment. Start again from the app later.',
      });
      return { ok: false, text: words[error] ?? 'The sign-in did not finish. Start again from the app.' };
    }
    if (typeof sealed !== 'string' || !sealed) return { ok: false, text: 'The relay did not send back a sign-in to finish.' };
    const finish = handBack({ provider: 'github', state, sealed });
    if (!finish) return { ok: false, text: 'That sign-in link has expired or was already used. Start again from the app.' };
    return { ok: true, finish, text: 'Back to Fleetwright to finish connecting GitHub. Nothing is connected until it is finished there, as you.' };
  }

  /**
   * Where Cloudflare sends a browser back: the GitHub callback minus the
   * installation branch, which is GitHub's alone.
   *
   * @param {{ code?: unknown, state?: unknown }} args
   */
  cloudflareCallback({ code, state }) {
    if (!this.cloudflareOauth?.clientId || !this.cloudflareOauth?.clientSecret) {
      return { ok: false, text: 'This fleet has no Cloudflare OAuth client configured.' };
    }
    // A DEVICE'S SIGN-IN, for its person's vault: the code goes back to the
    // phone, which holds the verifier, and the minting Worker makes the
    // exchange. The same branch GitHub's callback has.
    const arrived = state ? arrivedState(state, this.authRoute) : null;
    if (arrived?.kind === 'device') {
      const back = deviceReturnUrl({ code, state: arrived.state, provider: 'cloudflare' });
      return back
        ? { ok: true, device: back, text: 'Back to Fleetwright to finish signing in to Cloudflare.' }
        : { ok: false, text: 'Cloudflare did not send back a code to finish signing in with. Try again from the app.' };
    }
    // AND THE BROWSER'S SIGNING PAGE, keeping a Cloudflare sign-in in the
    // person's vault: GitHub's branch, to the same one configured origin.
    if (arrived?.kind === 'signer') {
      const back = signerReturnUrl({ code, state: arrived.state, signingOrigin: this.signingOrigin, provider: 'cloudflare' });
      return back
        ? { ok: true, device: back, text: 'Back to the signing page to keep this Cloudflare sign-in in your vault.' }
        : { ok: false, text: this.signingOrigin ? 'Cloudflare did not send back a code to finish signing in with. Try again from the signing page.' : 'This fleet has no signing page for a browser.' };
    }
    // A person who pressed Deny arrives here with `error=access_denied` and no
    // code. The query's own words are NOT echoed — this page is reached by
    // following a link, and its text must not be writable from the URL.
    if (typeof code !== 'string' || !code) return { ok: false, text: 'Cloudflare did not send an authorization code back.' };
    if (!arrived) return { ok: false, text: 'That sign-in link has expired or was already used. Start again from the app.' };
    const finish = handBack({ provider: 'cloudflare', state: arrived.state, code });
    if (!finish) return { ok: false, text: 'That sign-in link has expired or was already used. Start again from the app.' };
    return { ok: true, finish, text: 'Back to Fleetwright to finish connecting Cloudflare. Nothing is connected until it is finished there, as you.' };
  }

  /**
   * POST /api/oauth/finish: what the app, or the callback page on `/me`,
   * sends with the code the provider handed back. Behind the credential gate,
   * and `requester` is that credential's verified identity — the only proof
   * of who is finishing that this flow has.
   *
   * One router for both coordinators' routes, which would otherwise each
   * decide which of the three a body means.
   *
   * @param {{ provider?: unknown, code?: unknown, state?: unknown, sealed?: unknown, origin: string,
   *   requester: { email?: string|null, admin?: boolean }|null, delegation?: unknown }} args
   *   `delegation`, what the phone signed for this finish: `exchange`, `link`
   *   and `renew` of this provider, to the box the sign-in was for, for ten
   *   minutes. Carried with them, so a box that takes only signed requests
   *   takes the sign-in the person just made.
   */
  finishAuthorization({ provider, code, state, sealed, origin, requester, delegation }) {
    if (delegation !== undefined && delegation !== null) {
      if (!requester?.email) return Promise.resolve({ ok: false, error: { code: 'not_signed_in' }, text: 'A delegation is a person’s, and this sign-in has nobody signed in behind it.' });
      const kept = this.keepDelegation(String(requester.email), delegation);
      if (kept.ok === false) return Promise.resolve(kept);
    }
    if (provider === 'cloudflare') return this.finishCloudflareAuthorization({ code, state, origin, requester });
    if (provider === 'github') {
      return sealed !== undefined && sealed !== null
        ? this.finishRelayedGithubAuthorization({ state, sealed, requester })
        : this.finishGithubAuthorization({ code, state, origin, requester });
    }
    return Promise.resolve({ ok: false, error: { code: 'bad_params' }, text: 'Which provider is this sign-in for? github or cloudflare.' });
  }

  /**
   * Spend a flow for the person finishing it, or say why not.
   *
   * Two refusals with two sentences. Unknown, expired and used are one, as
   * they always were. SOMEBODY ELSE'S is told apart, because the person
   * reading it holds the state and a fleet credential — this is no oracle to
   * a stranger — and the likeliest way to arrive with somebody else's state is
   * a forwarded link, which they should hear about rather than retry.
   *
   * @param {PendingAuthorizations} store
   * @param {unknown} state
   * @param {{ email?: string|null, admin?: boolean }|null} requester
   * @returns {{ flow: { hostId: string, email: string|null, pkce: boolean, relayed: boolean, via: string|null }, refused?: undefined }
   *   | { flow?: undefined, refused: { ok: false, error: { code: string }, text: string } }}
   */
  #redeemFor(store, state, requester) {
    const flow = store.redeem(state, requester);
    if (flow) return { flow };
    if (store.isPending(state)) {
      return {
        refused: {
          ok: false,
          error: { code: 'not_yours' },
          text:
            'That sign-in was started from somebody else’s Fleetwright, so nothing was connected. ' +
            'To connect your own account, start again from your app.',
        },
      };
    }
    return {
      refused: { ok: false, error: { code: 'expired' }, text: 'That sign-in link has expired or was already used. Start again from the app.' },
    };
  }

  /**
   * Finish a GitHub authorization, for the person who started it.
   *
   * Everything here is refusable and says why in a sentence a person can act
   * on. The one thing it must never do is exchange a code for a flow it did not
   * start, or for somebody other than the person who started it — which is
   * what `redeem` is for, and why it is the first thing that happens.
   *
   * @param {{ code?: unknown, state?: unknown, origin: string,
   *   requester: { email?: string|null, admin?: boolean }|null }} args
   */
  async finishGithubAuthorization({ code, state, origin, requester }) {
    const clientId = this.githubApp?.clientId;
    const clientSecret = this.githubApp?.clientSecret;
    if (!clientId || !clientSecret) {
      return { ok: false, text: 'This fleet has no GitHub App configured.' };
    }
    // Checked before the state is spent: a finish with nothing to exchange is
    // a client fault, and the person can still finish with the real one.
    if (typeof code !== 'string' || !code) {
      return { ok: false, text: 'GitHub did not send an authorization code back.' };
    }
    const { flow, refused } = this.#redeemFor(this.pendingGithub, state, requester);
    if (!flow) return refused;

    if (flow.pkce) {
      // A BOX'S FROM HERE ON, before it is handed over (#rememberBoxSignIn).
      if (!(await this.#rememberBoxSignIn(code))) {
        return { ok: false, text: 'Too many GitHub sign-ins have been finished on boxes in the last ten minutes. Wait a few minutes and start again from the app.' };
      }
      return this.#exchangeOnHost({ provider: 'github', flow, code, clientId, origin: flow.via ?? origin });
    }

    const exchanged = await exchangeCode({ clientId, clientSecret, code, origin });
    if (!exchanged.ok) return { ok: false, text: exchanged.message };

    return this.#storeAuthorizedToken({ provider: 'github', label: 'GitHub', flow, exchanged, clientId });
  }

  /**
   * Finish a GitHub sign-in that went through the OAuth relay: the person
   * arrives with this coordinator's own state and the token sealed to its key
   * (src/fleet/relay/relay.js), handed back by relayedGithubCallback.
   *
   * THE STATE IS CHECKED TWICE, and both matter. Redeemed once, here, for the
   * person who started it, like every other flow, so a replay is refused; and
   * found again INSIDE the sealed token, because this coordinator's public key
   * is public and anybody can seal something to it, but nobody can seal it for
   * a state they never saw. A flow minted for the direct exchange is not
   * finished this way.
   *
   * NOT RENEWABLE, and said so. Renewing a GitHub App token needs the client
   * secret, which this coordinator does not have and its hosts are not given;
   * renewing through the relay would show the relay the refresh token, which
   * relay-terms.md does not allow. So the token lasts what GitHub gives it,
   * and the person connects again after that.
   *
   * @param {{ state?: unknown, sealed?: unknown,
   *   requester: { email?: string|null, admin?: boolean }|null }} args
   */
  async finishRelayedGithubAuthorization({ state, sealed, requester }) {
    const clientId = this.githubApp?.clientId;
    if (!this.oauthRelay || !clientId) return { ok: false, text: 'This fleet does not sign in to GitHub through the relay.' };
    if (typeof sealed !== 'string' || !sealed) return { ok: false, text: 'The relay did not send back a sign-in to finish.' };
    const { flow, refused } = this.#redeemFor(this.pendingGithub, state, requester);
    if (!flow) return refused;
    if (!flow.relayed) {
      return { ok: false, text: 'That sign-in link has expired or was already used. Start again from the app.' };
    }
    let opened;
    try {
      const key = await crypto.subtle.importKey('jwk', this.oauthRelay.privateJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
      opened = await openWith(key, this.oauthRelay.publicKey, sealed);
    } catch {
      return { ok: false, text: 'The sign-in did not open with this fleet’s key, so nothing was connected.' };
    }
    if (opened?.state !== state || typeof opened?.accessToken !== 'string' || !opened.accessToken) {
      return { ok: false, text: 'That sign-in was not made for this link, so nothing was connected.' };
    }
    const exchanged = { ok: true, accessToken: opened.accessToken, refreshToken: null, expiresIn: Number.isFinite(opened.expiresIn) ? opened.expiresIn : null };
    return this.#storeAuthorizedToken({ provider: 'github', label: 'GitHub', flow, exchanged, clientId });
  }

  /**
   * Finish a Cloudflare authorization, for the person who started it: the
   * GitHub finish with Cloudflare's store, so a GitHub state cannot finish a
   * Cloudflare flow or the reverse.
   *
   * @param {{ code?: unknown, state?: unknown, origin: string,
   *   requester: { email?: string|null, admin?: boolean }|null }} args
   */
  async finishCloudflareAuthorization({ code, state, origin, requester }) {
    const clientId = this.cloudflareOauth?.clientId;
    const clientSecret = this.cloudflareOauth?.clientSecret;
    if (!clientId || !clientSecret) {
      return { ok: false, text: 'This fleet has no Cloudflare OAuth client configured.' };
    }
    if (typeof code !== 'string' || !code) {
      return { ok: false, text: 'Cloudflare did not send an authorization code back.' };
    }
    const { flow, refused } = this.#redeemFor(this.pendingCloudflare, state, requester);
    if (!flow) return refused;

    if (flow.pkce) return this.#exchangeOnHost({ provider: 'cloudflare', flow, code, clientId, origin: flow.via ?? origin });

    const exchanged = await exchangeCloudflareCode({ clientId, clientSecret, code, origin });
    if (!exchanged.ok) return { ok: false, text: exchanged.message };

    return this.#storeAuthorizedToken({ provider: 'cloudflare', label: 'Cloudflare', flow, exchanged, clientId });
  }

  /**
   * Hand the code to the host that minted the verifier, and say what it said.
   *
   * THIS COORDINATOR NEVER SEES THE TOKENS on this path. It relays a code it
   * cannot spend to the one host that can, over the socket that host already
   * holds open; the host exchanges with its verifier and the client secret the
   * config frame gave it, stores the access token by its own `link`, deposits
   * the renewal material by its own `renew`, and answers with the sentence a
   * person should read. Compared with #storeAuthorizedToken below, what a
   * compromised coordinator learns at link time drops from "the access and
   * refresh tokens" to "a code it cannot use".
   *
   * `unknown_verb` cannot happen — a host that offered a challenge is a host
   * that speaks this verb — but it is answered anyway, because a silent
   * mismatch here would read as "GitHub refused" to the person.
   *
   * @param {{ provider: 'github'|'cloudflare', flow: { hostId: string, email: string|null },
   *   code: string, clientId: string, origin: string }} args
   */
  async #exchangeOnHost({ provider, flow, code, clientId, origin }) {
    const base = new URL(origin).origin;
    const reply = await this.dispatch({
      verb: 'exchange',
      params: { provider, code, clientId, origin: base },
      actor: flow.email ?? undefined,
      preferHost: flow.hostId,
      // Placed as the person who started the flow, which redeem has just
      // checked is the verified person finishing it; their identity rides as
      // the actor, as it does for the link below.
      requester: null,
    });
    if (reply?.error?.code === 'unknown_verb') {
      return { ok: false, text: 'That host offered a secure sign-in it does not know how to finish. Update the host and try again.' };
    }
    if (reply?.ok === false) return { ok: false, text: reply.text || 'The host could not finish the sign-in.' };
    return { ok: true, text: reply?.text || connectedText({ label: provider === 'github' ? 'GitHub' : 'Cloudflare', expiresIn: null, renewable: false }) };
  }

  /**
   * Store what an authorization produced: the access token on the host, and
   * the renewal material beside it. One function for both providers, because
   * the storing half of the flow is where the invariants live and an invariant
   * implemented twice is one that drifts.
   *
   * THE ACCESS TOKEN, NEVER THE REFRESH TOKEN. The GitHub flow once read
   * `exchanged.refreshToken ?? exchanged.accessToken`, reaching for the
   * longer-lived value — and a refresh token is not an API credential. It
   * authenticates nothing: `GET /user` with one is a 401, every time. The
   * whole flow worked and then reported "GitHub rejected that token (401)",
   * which read like a bad token and was a wrong one.
   *
   * Stored by the verb that already does it: same validation, same redaction,
   * same per-person file. A second path into that storage is a second thing
   * to get right.
   *
   * @param {{ provider: string, label: string,
   *   flow: { hostId: string, email: string|null },
   *   exchanged: { accessToken?: string, refreshToken?: string|null, expiresIn?: number|null },
   *   clientId: string }} args
   */
  async #storeAuthorizedToken({ provider, label, flow, exchanged, clientId }) {
    const secret = exchanged.accessToken;
    const reply = await this.dispatch({
      verb: 'link',
      params: { provider, secret },
      actor: flow.email ?? undefined,
      preferHost: flow.hostId,
      // Placed under the person who STARTED the flow. That is safe only
      // because redeem refused anybody else: the finish carries a fleet
      // credential and its verified email had to match the flow's. The state
      // alone used to stand in for that, and a forwarded link proved it does
      // not (finishGithubAuthorization).
      requester: null,
    });
    if (reply?.ok === false) return { ok: false, text: reply.text || 'The token could not be stored.' };

    // THE RENEWAL MATERIAL, DEPOSITED ONCE. The refresh token used to be
    // received here and thrown away, because there was nowhere for it to live
    // — so every GitHub App connection was dead eight hours after it was made,
    // and reconnecting was the only remedy.
    //
    // IT GOES TO THE HOST, WITH THE CLIENT SECRET, which is docs/trust.md's
    // rule and not a convenience: "spreading minting keys across hosts means a
    // compromised host costs that host's access; centralising them means a
    // compromised coordinator costs everything." Keeping refresh tokens here
    // would make this internet-facing component hold every member's renewable
    // credential, which is the outcome that rule exists to refuse.
    //
    // A separate verb rather than two more parameters on `link`, because
    // adding a parameter is the flag day and adding a verb is free — an older
    // host answers `unknown_verb` and simply keeps behaving as it does today.
    let renewable = false;
    if (exchanged.refreshToken) {
      const deposited = await this.dispatch({
        verb: 'renew',
        // NO CLIENT SECRET HERE ANY MORE. It used to travel with the deposit
        // and be written to disk beside the refresh token, which is what
        // github-app.md has always said does not happen. It arrives on the
        // config frame instead and stays in the sidecar's memory.
        params: { provider, clientId, refresh: exchanged.refreshToken },
        actor: flow.email ?? undefined,
        preferHost: flow.hostId,
        requester: null,
      });
      // AND ONLY WHERE IT CAN BE SPENT: a box that is not sent the client
      // secrets (hostConnected) keeps the material and cannot renew with it,
      // so the person is told to connect again rather than promised renewal.
      const there = this.registry.get(flow.hostId);
      renewable = deposited?.ok !== false && !(there && (there.ephemeral || (there.actsFor ?? null) !== null));
      // Not fatal. The connection works until the token expires either way,
      // and failing the whole flow over the part that makes it last would
      // throw away a credential the person just authorised.
      if (!renewable) this.log?.warn?.(`${provider}: ${flow.hostId} could not store renewal material: ${deposited?.text}`);
    }

    // The sentence is shared with the host's own exchange path (connectedText),
    // because it carries a promise that has to mean the same thing wherever
    // it was decided.
    return { ok: true, text: connectedText({ label, expiresIn: exchanged.expiresIn, renewable }) };
  }

  /**
   * @param {{ email?: string|null, admin?: boolean }|null} [requester]
   */
  recentEvents(requester = null) {
    return visibleEvents(this.events.slice(-EVENT_PAGE), requester);
  }

  /**
   * What the snapshot says about starting machines, for one person.
   * @param {{ email?: string|null, admin?: boolean }|null} requester
   * `large`: whether a machine started now may be one of GitHub's larger
   * ones, so a start sheet offers those only when it would be taken.
   * @returns {{ repo: string, own: boolean, large: boolean }|null}
   */
  #runnersFor(requester) {
    const own = this.runnerRepos.get(requester?.email);
    if (own) return { repo: own, own: true, large: this.runnerRepos.allowsLarge(requester?.email) };
    return this.runnerRepo ? { repo: this.runnerRepo, own: false, large: this.runnerLarge } : null;
  }

  /**
   * One person's runner repository, and the fleet's beside it, for the
   * setting's screen. The fleet's is shown so a person can see what they get
   * by leaving theirs empty.
   * @param {{ email?: string|null }|null} requester
   */
  runnerRepoFor(requester) {
    return {
      ok: true,
      repo: this.runnerRepos.get(requester?.email),
      fleet: this.runnerRepo || null,
      // Larger machines: this person's word for their own repository, and the
      // operator's for the fleet's.
      large: this.runnerRepos.allowsLarge(requester?.email),
      fleetLarge: this.runnerLarge,
    };
  }

  /**
   * Let this person's runners boot GitHub's larger machines, or stop. Their
   * own repository only: its owner is who GitHub bills, and the fleet's is
   * the operator's to say.
   *
   * @param {{ email?: string|null }|null} requester
   * @param {unknown} allow
   */
  setRunnerLarge(requester, allow) {
    const email = String(requester?.email || '').toLowerCase();
    if (!email) return { ok: false, error: { code: 'not_signed_in' }, text: 'A runner repository belongs to a person, so this needs a signed-in identity.' };
    if (typeof allow !== 'boolean') return { ok: false, error: { code: 'bad_params' }, text: 'Say `allow`: true or false.' };
    if (!this.runnerRepos.setLarge(email, allow)) {
      return {
        ok: false,
        error: { code: 'no_runner_repo' },
        text: 'Larger machines are billed to the repository they start from. You have none of your own, so yours start from the fleet\u2019s, and its operator decides (FLEETWRIGHT_RUNNER_LARGE).',
      };
    }
    this.onStateChanged?.();
    const repo = this.runnerRepos.get(email);
    this.record({ event: 'runner.large', actor: email, text: `${email} ${allow ? 'allowed' : 'stopped'} larger machines from ${repo}` });
    return {
      ok: true,
      large: allow,
      text: allow
        ? `Your machines may now be GitHub\u2019s larger ones when you choose one, billed by the minute to ${repo}\u2019s owner.`
        : 'Your machines will be standard ones. A larger one is refused until you allow them again.',
    };
  }

  /**
   * Set somebody's runner repository — ONLY IF IT PASSES THE CHECK.
   *
   * The check runs on a permanent box with their GitHub connection (see the
   * `runnerrepo` verb), and nothing is saved unless every answer is one a
   * dispatch can use. Saving an unchecked name would move the failure to the
   * moment somebody asks for a machine, which is the moment they can least
   * afford to debug a repository setting. What is saved is the name as GitHub
   * spells it, because that is the spelling a job's token will carry.
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester
   * @param {unknown} repo
   */
  async setRunnerRepo(requester, repo) {
    const email = String(requester?.email || '').toLowerCase();
    if (!email) {
      return {
        ok: false,
        error: { code: 'not_signed_in' },
        text: 'A runner repository belongs to a person, so this needs a signed-in identity.',
      };
    }
    // THE MINTING WORKER FIRST, as the App, so no permanent box is needed; a
    // box with the person's GitHub connection only when the Worker holds no
    // key or cannot be reached — the same order a mint takes.
    /** @type {any} */
    let reply = null;
    if (this.minter?.runnerRepo) {
      reply = await this.minter.runnerRepo({ repo: String(repo ?? '') }).then(
        (r) => (r && typeof r === 'object' ? r : null),
        () => null,
      );
      if (reply?.needsMinter) reply = null;
    }
    reply ??= await this.dispatch({ verb: 'runnerrepo', params: { repo: String(repo ?? '') }, actor: email, requester });
    const check = reply?.runnerRepo;
    if (reply?.ok === false || !check?.ok) {
      return {
        ok: false,
        error: reply?.error ?? { code: 'check_failed' },
        ...(check ? { runnerRepo: check } : {}),
        ...(reply?.needsConnection ? { needsConnection: reply.needsConnection } : {}),
        text: `${reply?.text || 'The check did not pass.'} Nothing was saved.`,
      };
    }
    // THE REPOSITORY ASKED ABOUT, OR NOTHING. What was saved was the name in
    // the answer, and a box answering for somebody else could answer with a
    // repository of its own: their runner tickets were then minted for it.
    // GitHub's spelling is kept, which differs from what was typed only in
    // letter case.
    if (!sameRepo(check.repo, repo)) return checkedSomethingElse(check.repo, repo, 'saved');
    const saved = this.runnerRepos.set(email, check.repo);
    if (saved.ok === false) return { ok: false, error: { code: 'not_saved' }, text: saved.text };
    this.onStateChanged?.();
    this.record({ event: 'runner.repo', actor: email, text: `${email} will start machines from ${check.repo}` });
    return { ok: true, repo: check.repo, runnerRepo: check, text: check.message };
  }

  /** @param {{ email?: string|null }|null} requester */
  clearRunnerRepo(requester) {
    const email = String(requester?.email || '').toLowerCase();
    const had = email ? this.runnerRepos.clear(email) : false;
    if (had) this.onStateChanged?.();
    return {
      ok: true,
      text: had
        ? (this.runnerRepo
          ? `Cleared. Your machines will come from the fleet's repository, ${this.runnerRepo}.`
          : 'Cleared. There is nowhere to start a machine from until you set one again.')
        : 'You had no runner repository set.',
    };
  }

  /**
   * The organization, for anybody in the fleet: every member, and what the
   * person asking may do (docs/members.md).
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester
   */
  membersFor(requester) {
    return { ok: true, members: this.org.all(), you: this.org.standing(requester, this.memberCustody) };
  }

  /**
   * @param {{ email?: string|null, admin?: boolean }|null} requester
   * @param {unknown} id @param {unknown} input
   */
  setMember(requester, id, input) {
    const saved = this.org.set(requester, id, input);
    if (!saved.ok) return saved;
    // `budgetUsdMonth: null` names a budget, the one that is none: the
    // record has the same shape with the key left out, so it is read here.
    const named = Boolean(input) && typeof input === 'object' && Object.hasOwn(/** @type {object} */ (input), 'budgetUsdMonth');
    const made = this.#madeAgain(requester, saved, named);
    this.onStateChanged?.();
    const by = String(requester?.email || 'an admin').toLowerCase();
    this.record({ event: 'member.saved', actor: by, text: `${by} ${made.created ? 'added' : 'changed'} the member ${made.member.id} (${oneLine(made.member.role, 60)})` });
    return made;
  }

  /**
   * A member just made, under an id one was removed from. It has spent what
   * that id had this month: removing a member is not how its month starts
   * again (budgets.forget). AND IT HAS THE BUDGET THAT ONE HAD, unless this
   * request names one: removing a member is not how it stops having a
   * budget either (docs/budgets.md, "An approval"). A request that names a
   * budget is a person's, since the tools an agent holds send none, and it
   * is taken as sent. One that names none gets the old one back, said in
   * the answer, and a person who wants it gone takes it off the record
   * afterwards.
   *
   * AN EXPLICIT `null` NAMES ONE: no budget, asked for in so many words
   * (`named`). It was read as naming none, because the saved record looks
   * the same either way, and the member was handed the old budget back by
   * a request that had just said it should have none. The tools an agent
   * holds cannot send the field at all (mcp/server.js), so this is still
   * only a person's to say.
   *
   * @template {{ ok: true, created?: boolean, member: import('../protocol/members.js').Member, text: string }} S
   * @param {{ email?: string|null, admin?: boolean }|null} requester @param {S} saved
   * @param {boolean} [named]  whether the request had a `budgetUsdMonth` at all, `null` included
   * @returns {S}
   */
  #madeAgain(requester, saved, named = false) {
    if (!saved.created) return saved;
    const kept = this.budgets.back(saved.member.id);
    if (typeof kept !== 'number' || named || typeof saved.member.budgetUsdMonth === 'number') return saved;
    const again = this.org.set(requester, saved.member.id, { ...saved.member, budgetUsdMonth: kept });
    if (!again.ok) return saved;
    return { ...saved, member: again.member, text: `${saved.text} ${saved.member.name} was removed with a budget of ${dollars(kept)} a month, and has it again: a budget is changed by a person, in the app.` };
  }

  /**
   * @param {{ email?: string|null, admin?: boolean }|null} requester
   * @param {unknown} id
   */
  removeMember(requester, id) {
    const gone = this.org.remove(requester, id);
    if (!gone.ok) return gone;
    // Its open approvals go with it: a member made later under the same id
    // is not the one somebody approved a start as. What it spent this month
    // stays under its id until the month turns.
    // And its budget is kept with them, for a member made under the id again.
    this.budgets.forget(gone.member.id, gone.member.budgetUsdMonth);
    this.onStateChanged?.();
    const by = String(requester?.email || 'an admin').toLowerCase();
    this.record({ event: 'member.removed', actor: by, text: `${by} removed the member ${gone.member.id}` });
    return { ok: true, text: gone.text };
  }

  /** Every member as a markdown file. No credential is in one: none is in a record. */
  exportMembers() {
    return { ok: true, files: this.org.exportFiles() };
  }

  /**
   * @param {{ email?: string|null, admin?: boolean }|null} requester
   * @param {unknown} text  one member's file
   */
  importMember(requester, text) {
    const read = this.org.importFile(requester, text);
    if (!read.ok) return read;
    const made = this.#madeAgain(requester, read);
    this.onStateChanged?.();
    const by = String(requester?.email || 'an admin').toLowerCase();
    this.record({ event: 'member.saved', actor: by, text: `${by} ${made.created ? 'added' : 'changed'} the member ${made.member.id} from a file` });
    return made;
  }

  // ── Tasks (docs/tasks.md) ─────────────────────────────────────────────────

  /**
   * Who is asking, for the task store: their address, whether they administer
   * the fleet, and the members they act for. A null requester is the
   * break-glass token, an admin with no address.
   *
   * @param {{ email?: string|null, admin?: boolean }|null|undefined} requester
   * @returns {import('./org-tasks.js').Who}
   */
  #who(requester) {
    return { email: String(requester?.email || '').toLowerCase(), admin: !requester || Boolean(requester.admin), acts: this.#actsFor(requester) };
  }

  /**
   * A task as a screen needs it: the record, and whether the box that holds
   * its lock is connected now. Not connected is cannot-tell about the
   * session, and the page says so instead of calling the task free.
   *
   * @param {import('../protocol/tasks.js').Task} task
   */
  #shown(task) {
    // `sent` is this coordinator's own note of where an unanswered start
    // went (protocol/tasks.js, expireLock), and not part of what a task is.
    const { sent: _own, ...shown } = task;
    if (!shown.lock) return shown;
    return { ...shown, lock: { ...shown.lock, connected: Boolean(this.registry.get(shown.lock.hostId)?.connected) } };
  }

  /**
   * @param {{ email?: string|null, admin?: boolean }|null} requester
   * @param {{ state?: string|null }} [filter]
   */
  tasksFor(requester, filter = {}) {
    // A STATE NOBODY HAS IS A QUESTION WITH NO ANSWER, not a request for
    // everything: a screen asking for `retuned` was handed every task and
    // drew them all under one heading.
    if (filter.state && !TASK_STATES.includes(/** @type {any} */ (filter.state))) {
      return { ok: false, error: { code: 'bad_state' }, text: `A task is ${TASK_STATES.join(', ')}. “${oneLine(filter.state, 40)}” is none of those.` };
    }
    return { ok: true, tasks: this.tasks.visibleTo(this.#who(requester), filter).map((t) => this.#shown(t)) };
  }

  /**
   * One task, and what to sign to start a session on it: `start`'s own
   * parameters, or null when nobody can start it now.
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester @param {unknown} id
   */
  taskFor(requester, id) {
    const found = this.tasks.find(this.#who(requester), id);
    if (!found.ok) return found;
    return { ok: true, task: this.#shown(found.task), start: startFor(found.task) };
  }

  // --- MCP tasks (mcp-tasks.js, docs/mcp.md) --------------------------------

  /**
   * Whose an MCP task is: the address the credential acts for, or null for a
   * caller that is nobody in particular, who gets no MCP task and is
   * answered as before.
   *
   * @param {{ email?: string|null }|null|undefined} requester
   */
  #mcpOwner(requester) {
    const email = String(requester?.email ?? '').trim().toLowerCase();
    return email || null;
  }

  /**
   * May this person still follow this session? Asked on every poll, not
   * only when the MCP task was made: a session can move to a member the
   * person no longer steers. A session the registry does not list right now
   * (its box is away, or the start is newer than its next health) is not
   * taken from them: whose it is was settled when it was made, and the
   * coordinator cannot tell (C-5).
   *
   * @param {{ email?: string|null, admin?: boolean }} requester @param {import('./mcp-tasks.js').McpTask} rec
   */
  #mayStillFollow(requester, rec) {
    if (rec.kind === 'delegate') return this.taskFor(requester, rec.fleetTask).ok === true;
    if (requester.admin) return true;
    const claims = this.registry.findSessions(rec.session).filter((c) => !rec.hostId || c.host?.hostId === rec.hostId);
    if (!claims.length) return true;
    const asker = { email: requester.email, members: this.#actsFor(requester) };
    return claims.some((c) => mayActOn(c, asker));
  }

  /**
   * May this person have an MCP task made over this session at all? Only
   * over one the registry lists on that box, which they may act on, now.
   *
   * NOT #mayStillFollow, whose "the registry does not list it, so it is not
   * taken from them" is right for a session followed since it was settled as
   * theirs, and was wrong here, where nothing had been settled: a name the
   * registry did not list was taken as the person's own, so anybody could be
   * following a name nobody held yet, and be told of the session the next
   * person to take that name started (mcp-tasks.js, "who may be told"). A
   * start's own session is listed by now: the coordinator files what its
   * reply says before the reply reaches anybody (dispatch, noteSessions).
   *
   * And NOT AN ADMIN'S ROLE, which is the rule for reading and stopping,
   * and opens every member's sessions besides: events end an MCP task by
   * the same rule this applies (#onMcpTaskEvent), which has only the
   * person's address and no credential to read a role off, so the members
   * are worked out here from the address alone too. An admin awaiting a
   * session only that role opens is answered by fleet_await's own loop, as
   * before.
   *
   * A SEND IS NARROWER: the members they may start as (#followsAs), and
   * only for the person the coordinator sent that message for (mcpTaskCreate).
   *
   * @param {{ email?: string|null, admin?: boolean }} requester @param {string} session @param {string} hostId @param {string} kind
   */
  #mayFollowFromNow(requester, session, hostId, kind) {
    const asker = { email: requester.email, members: this.#followsAs(String(requester.email ?? ''), kind) };
    return this.registry.findSessions(session).some((c) => c.host?.hostId === hostId && mayActOn(c, asker));
  }

  /**
   * The members whose sessions a person's MCP task of this kind follows:
   * for a message, the ones they may start as, the rule `send` itself and a
   * drop's push are held to (#startsAs, #toldOfDrop); for anything else, the
   * ones they act for. From the address alone, for the reason above.
   *
   * @param {string} email @param {string} kind
   */
  #followsAs(email, kind) {
    return kind === 'send' ? this.#startsAs({ email }) : this.#actsFor({ email });
  }

  /**
   * What a box's session event means to an MCP task following it: a message
   * typed, waiting or dropped (protocol 36 names which), or a session back
   * at its prompt, waiting for a person, ended or failed.
   *
   * ONLY FOR THE PEOPLE WHO MAY ACT ON THAT SESSION, as the registry has it
   * when the event arrives: the claim on this box, the one #mayPush reads,
   * and mayActOn, the rule every pinned verb applies. An MCP task's person
   * who may not act on it is told nothing.
   *
   * A SESSION THE REGISTRY NO LONGER LISTS ON THIS BOX is told its end, and
   * nothing else. A session stopped, or a box that restarted, leaves the
   * list on the next health, and the box says afterwards that the session
   * ended or that a message waiting for it was dropped (watcher.js says a
   * drop again after a restart, as the one thing the restart did). Nobody
   * else's claim is listed, and whose the MCP task is was settled when it
   * was made (mcpTaskCreate), so its person is told: refused, the MCP task
   * waited a day for news that had come. A question is somebody's words,
   * and a session nobody holds tells nobody one.
   *
   * A MESSAGE IS ITS SENDER'S. Its MCP task is told only a box's word that
   * names its person as the sender, on a session they may send to; a word
   * that names nobody, only where they are the session's own person. That
   * is who a drop's push tells (#toldOfDrop), and who the MCP task was made
   * for (mcpTaskCreate). It was "may act on the session", which a member's
   * manager may, of somebody else's message.
   *
   * @param {string} hostId @param {{ event: string, name: string, text: string|null }} event @param {any} msg
   */
  #onMcpTaskEvent(hostId, event, msg) {
    const claim = this.registry.findSessions(event.name).find((c) => c.host?.hostId === hostId) ?? null;
    const ends = MCP_TASK_ENDS.includes(event.event);
    if (MESSAGE_EVENTS.includes(event.event)) {
      // WHICH MESSAGE, only from a box that says it (protocol 36), and held
      // to the shape of an id. A box under 36 says no id, and its messages'
      // MCP tasks are never made (mcpTaskCreate), so there is nothing to tell.
      const speaks = Number(this.registry.get(hostId)?.health?.protocol);
      const id = speaks >= MESSAGE_ID_PROTOCOL && typeof msg?.messageId === 'string' && MESSAGE_ID_RE.test(msg.messageId) ? msg.messageId : null;
      if (!id) return false;
      const sender = senderAddress(msg?.by);
      // The session's own person, as a drop's push has it (#toldOfDrop): its
      // starter for a session that runs as a member, else its creator.
      const held = /** @type {any} */ (claim);
      const person = held ? senderAddress(typeof held.member === 'string' && held.member ? held.startedBy : held.createdBy) : null;
      const mayFollow = (/** @type {string} */ owner) => {
        if (sender !== null && sender !== owner) return false;
        if (!claim) return sender === owner && ends;
        if (sender === null) return person === owner;
        return mayActOn(claim, { email: owner, members: this.#followsAs(owner, 'send') });
      };
      return this.mcpTasks.onMessage(hostId, event.name, event.event, id, String(event.text ?? ''), sender, mayFollow);
    }
    /** @type {Map<string, boolean>} */
    const asked = new Map();
    const mayFollow = (/** @type {string} */ owner) => {
      if (!claim) return ends;
      if (!asked.has(owner)) asked.set(owner, mayActOn(claim, { email: owner, members: this.#followsAs(owner, 'run') }));
      return /** @type {boolean} */ (asked.get(owner));
    };
    // The question as the box read it, held to one line (askingFrom's rule).
    const asking = typeof msg?.prompt?.question === 'string' ? oneLine(msg.prompt.question, 300) : '';
    return this.mcpTasks.onSession(hostId, event.name, event.event, asking, mayFollow);
  }

  /**
   * Is this session gone from its box, by the box's own word? Its box is
   * connected, its last health listed what it holds (not `null`, cannot
   * tell), and neither that list, its bin nor its resumable names have it.
   * The registry notes a start's session from its reply, before any MCP
   * task over it is made, so a list without it came after.
   *
   * @param {string} session @param {string} hostId
   */
  #goneFromBox(session, hostId) {
    const host = this.registry.get(hostId);
    if (!host?.connected || !Array.isArray(host.health?.sessions)) return false;
    return !this.registry.findSessions(session).some((c) => c.host?.hostId === hostId);
  }

  /**
   * Make an MCP task for the person asking, before its id is given to
   * anybody (`POST /api/mcp/tasks`). The MCP server asks right after a start
   * that went to work, a send that had to wait, a delegate that started, or
   * an await on a session still going; a refusal here is answered by the
   * server as the call always was, synchronously.
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester
   * @param {any} input  `{ kind, session, hostId, messageId?, fleetTask? }`
   */
  mcpTaskCreate(requester, input) {
    const owner = this.#mcpOwner(requester);
    if (!owner || !requester) return { ok: false, error: { code: 'not_signed_in' }, text: 'An MCP task is kept for a person, and this credential names nobody.' };
    const kind = String(input?.kind ?? '');
    if (!MCP_TASK_KINDS.includes(kind)) return { ok: false, error: { code: 'bad_request' }, text: `An MCP task is one of ${MCP_TASK_KINDS.join(', ')}.` };
    const session = typeof input?.session === 'string' ? input.session : '';
    const hostId = typeof input?.hostId === 'string' ? input.hostId : '';
    if (kind !== 'delegate' || session) {
      if (!SESSION_NAME_RE.test(session) || !hostId || hostId.length > 128) return { ok: false, error: { code: 'bad_request' }, text: 'An MCP task follows one session, named with the box it is on.' };
    }
    /** @type {string|null} */
    let messageId = null;
    if (kind === 'send') {
      // A BOX UNDER 36 NEVER SAYS WHICH MESSAGE IT WAS, so nothing could
      // tell this one when it is typed: refused here, and the send is
      // answered as it always was.
      const speaks = Number(this.registry.get(hostId)?.health?.protocol);
      if (!(speaks >= MESSAGE_ID_PROTOCOL)) return { ok: false, error: { code: 'host_outdated' }, text: `${hostId} does not say which message is which (protocol ${MESSAGE_ID_PROTOCOL}), so the fleet cannot tell this one when it is typed.` };
      if (typeof input?.messageId !== 'string' || !MESSAGE_ID_RE.test(input.messageId)) return { ok: false, error: { code: 'bad_request' }, text: 'A send’s MCP task needs the id the box gave the message.' };
      messageId = input.messageId;
    }
    const fleetTask = kind === 'delegate' && typeof input?.fleetTask === 'string' ? input.fleetTask : null;
    if (kind === 'delegate' && (!fleetTask || this.taskFor(requester, fleetTask).ok !== true)) return { ok: false, error: { code: 'not_found' }, text: 'That fleet task is not one you can see.' };
    // ONE SENTENCE FOR A NAME NOBODY HOLDS AND ONE SOMEBODY ELSE DOES, so a
    // refusal says nothing about which sessions a box holds.
    // AND A MESSAGE ONLY BY ITS SENDER, as the coordinator sent it: the
    // intent's actor, which is who the box records as having sent it.
    const refused = kind !== 'delegate' && (!this.#mayFollowFromNow(requester, session, hostId, kind) || (kind === 'send' && this.mcpTasks.sentBy(hostId, String(messageId), session) !== owner));
    if (refused) return { ok: false, error: { code: 'not_found' }, text: `No session named ${session} on ${hostId} is yours to follow.` };
    // fleet_await follows the record a start made rather than a second one.
    const already = kind === 'run' ? this.mcpTasks.openRun(owner, hostId, session) : null;
    if (already) return { ok: true, task: this.mcpTasks.view(already) };
    // What leads its result is the caller's own last answer, held to its
    // size; it is not a message's words, which no caller here ever has.
    const lead = typeof input?.lead === 'string' ? input.lead.trim() : '';
    const made = this.mcpTasks.create(owner, { kind: /** @type {any} */ (kind), session, hostId, messageId, fleetTask, lead, statusMessage: typeof input?.statusMessage === 'string' ? oneLine(input.statusMessage, 300) : '' });
    if (!made.ok) return { ok: false, error: { code: 'too_many' }, text: made.text };
    // A MESSAGE THE BOX ALREADY TYPED, or dropped, before this was asked
    // for: told now, rather than waited on for a day (McpTasks#catchUp).
    this.mcpTasks.catchUp(made.task);
    this.onStateChanged?.();
    return { ok: true, task: this.mcpTasks.view(made.task) };
  }

  /**
   * One MCP task as `tasks/get` answers it (`GET /api/mcp/tasks/:id`), for
   * the person it is theirs and nobody else, with the evidence brought up to
   * date first when no event has said anything for a poll interval.
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester @param {string} id
   */
  async mcpTaskGet(requester, id) {
    const owner = this.#mcpOwner(requester);
    if (!owner || !requester) return { ok: false, error: { code: 'not_signed_in' }, text: 'An MCP task is kept for a person, and this credential names nobody.' };
    const rec = this.mcpTasks.ownedBy(owner, id);
    if (!rec || !this.#mayStillFollow(requester, rec)) return { ok: false, error: { code: 'not_found' }, text: NO_SUCH_MCP_TASK };
    const now = this.now();
    if (rec.status === 'working' && rec.kind !== 'send' && now - rec.checkedAt >= pollIntervalOf(rec, now)) {
      await this.#reconcileMcpTask(requester, rec);
      this.onStateChanged?.();
    }
    return { ok: true, task: this.mcpTasks.view(rec) };
  }

  /**
   * Stop following one (`POST /api/mcp/tasks/:id/cancel`). The work is
   * untouched: see McpTasks#cancel.
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester @param {string} id
   */
  mcpTaskCancel(requester, id) {
    const owner = this.#mcpOwner(requester);
    if (!owner || !requester) return { ok: false, error: { code: 'not_signed_in' }, text: 'An MCP task is kept for a person, and this credential names nobody.' };
    const rec = this.mcpTasks.ownedBy(owner, id);
    if (!rec || !this.#mayStillFollow(requester, rec)) return { ok: false, error: { code: 'not_found' }, text: NO_SUCH_MCP_TASK };
    if (this.mcpTasks.cancel(rec)) this.onStateChanged?.();
    return { ok: true, task: this.mcpTasks.view(rec) };
  }

  /**
   * Where no event has said anything, ask: one `status` as the person, read
   * by the same words fleet_await reads it with (runOutcome), or the fleet
   * task a delegate handed over, read here. What cannot be read leaves the
   * MCP task working and says so: a guess is never made final (C-5).
   *
   * @param {{ email?: string|null, admin?: boolean }} requester @param {import('./mcp-tasks.js').McpTask} rec
   */
  async #reconcileMcpTask(requester, rec) {
    this.mcpTasks.checked(rec);
    const now = this.now();
    if (rec.kind === 'delegate') {
      const got = this.taskFor(requester, rec.fleetTask);
      if (got.ok !== true) return;
      const outcome = delegateOutcome(got.task, String(rec.fleetTask), '');
      if (outcome) this.mcpTasks.complete(rec, outcome.text, outcome.isError);
      else {
        const lock = got.task.lock;
        this.mcpTasks.progress(rec, `${rec.fleetTask} is being worked on${lock?.session ? ` by ${lock.session} on ${lock.hostId}` : ''}, ${howLong(now - rec.createdAt)} so far.`);
      }
      return;
    }
    // GONE FROM ITS BOX, by the box's own list: ended, which is what that
    // list says, and nothing about how. Asked, `status` is refused by the
    // registry before the box hears it, and the MCP task waited a day.
    if (this.#goneFromBox(rec.session, rec.hostId)) {
      this.mcpTasks.complete(rec, goneWords(rec.session, rec.hostId), false);
      return;
    }
    /** @type {any} */
    let reply;
    try {
      reply = await this.dispatch({ verb: 'status', params: { name: rec.session }, actor: requester.email ?? undefined, requester, preferHost: rec.hostId });
    } catch (e) {
      reply = { ok: false, text: String(/** @type {Error} */ (e)?.message || e) };
    }
    if (reply?.ok === false) {
      this.mcpTasks.progress(rec, `The fleet could not say how ${rec.session} is going just now: ${oneLine(String(reply.text ?? 'no answer'), 200)}`);
      return;
    }
    const sessions = Array.isArray(reply?.sessions) ? reply.sessions : [];
    const session = sessions.find((/** @type {any} */ s) => s?.name === rec.session && (!s.hostId || s.hostId === rec.hostId)) ?? null;
    if (!session) {
      this.mcpTasks.progress(rec, `${rec.hostId} did not list ${rec.session} just now, so the fleet cannot tell how it is going.`);
      return;
    }
    const outcome = runOutcome(session, rec.session, now);
    if (outcome) {
      this.mcpTasks.complete(rec, outcome.text, outcome.isError);
      return;
    }
    const still = describeStillness(session);
    this.mcpTasks.progress(rec, `${rec.session} is working on ${rec.hostId}, ${howLong(now - rec.createdAt)} so far.${still ? ` ${still}` : ''}`);
  }

  /**
   * @param {{ email?: string|null, admin?: boolean }|null} requester @param {unknown} input
   */
  createTask(requester, input) {
    const who = this.#who(requester);
    const made = this.tasks.create(who, input, (id) => this.org.get(id));
    if (!made.ok) return made;
    // ROUTED AS IT IS MADE, when its mode says so (docs/routing.md). All of it
    // but a model's pick happens here and now; `routePending` tells the
    // route's caller there is a pick to wait for (routeTask).
    const routed = this.#routeByRules(who, made.task);
    this.onStateChanged?.();
    const task = routed?.task ?? made.task;
    return {
      ok: true,
      task,
      start: startFor(task),
      text: routed?.text ? `${made.text.replace(', assigned to nobody yet', '')} ${routed.text}` : made.text,
      ...(routed?.pending ? { routePending: true } : {}),
    };
  }

  // ── Budgets and approvals (docs/budgets.md) ───────────────────────────────

  /**
   * The addresses that may answer an approval about this member: everybody
   * the tree, or an admin's `managers`, puts above it. Fleet admins may too,
   * and are found by their devices, not listed here.
   *
   * @param {string} id
   * @returns {string[]}
   */
  #managersOf(id) {
    const all = this.org.all();
    const addresses = new Set();
    for (const m of all) {
      if (m.kind === 'person' && m.email) addresses.add(String(m.email).toLowerCase());
      for (const a of m.managers ?? []) addresses.add(String(a).toLowerCase());
    }
    return [...addresses].filter((a) => manages(all, a, id)).sort();
  }

  /**
   * The phones an approval, or a budget's notice, about this member goes to:
   * its managers' own, and the admins'. Never a member's own phone for being
   * the member: a person does not approve their own budget.
   *
   * @param {string} id
   */
  #phonesAbout(id) {
    const managers = this.#managersOf(id);
    return [...this.devices.values()].filter((d) => {
      const client = d.clientId ? this.clients.clients.get(d.clientId) : null;
      if (d.clientId && client?.revokedAt) return false;
      if (!d.clientId || client?.admin) return true;
      return managers.includes(String(d.actor || '').replace(/^fleet:/, '').toLowerCase());
    });
  }

  /**
   * What a box's health frame says its sessions have cost, counted into the
   * month of each member the fleet started them as. The first report to
   * take a member near its budget, or past it, is said once to the people
   * who manage that member.
   *
   * @param {string} hostId @param {any} health
   */
  #countSpend(hostId, health) {
    if (!Array.isArray(health?.sessions)) return;
    let changed = false;
    for (const s of health.sessions) {
      if (typeof s?.member !== 'string' || typeof s?.name !== 'string') continue;
      const member = this.org.get(s.member);
      if (!member) continue;
      const before = this.budgets.spendOf(member.id);
      const crossed = this.budgets.count(member.id, `${hostId}\n${s.name}`, s.spent, member.budgetUsdMonth, { startedAt: s.startedAt });
      const after = this.budgets.spendOf(member.id);
      if (after !== before) changed = true;
      if (!crossed || !after) continue;
      const over = crossed === 'over';
      const said = over
        ? `${member.name} has passed its budget: ${spendWords(after, member.budgetUsdMonth)}`
        : `${member.name} has spent four fifths of its budget: ${spendWords(after, member.budgetUsdMonth)}`;
      this.record({ event: over ? 'budget.over' : 'budget.warn', actor: member.createdBy ?? null, text: said });
      const phones = this.#phonesAbout(member.id);
      if (this.push && phones.length) {
        const next = over
          ? { off: 'Its sessions go on; budgets stop nothing on this fleet.', ask: 'Its sessions go on. Its next start waits for approval.', refuse: 'Its sessions go on. Its next start is refused until the month turns or the budget is raised.' }[this.budgets.settings.budgets]
          : '';
        void this.push.send(phones, {
          title: over ? `${member.name} is over budget` : `${member.name} is near its budget`,
          body: `${spendWords(after, member.budgetUsdMonth)}${next ? ` ${next}` : ''}`,
          data: { event: over ? 'budget.over' : 'budget.warn', kind: 'budget', name: '', hostId: '', url: '', member: member.id },
        }).catch(() => {});
      }
    }
    if (changed) this.onStateChanged?.();
  }

  /**
   * May this start as a member go ahead now (docs/budgets.md, "What needs
   * approval")? Yes with nothing to ask; yes on an approval already given,
   * which is taken; or no, with the approval that was asked for and who can
   * give it.
   *
   * AN APPROVAL IS FOR WHAT THE SESSION IS TO BE TOLD, by digest
   * (protocol/budgets.js, startDigest): one given for other words, or for a
   * task whose brief has been rewritten since, lets nothing through, and the
   * refusal says that is why.
   *
   * AND, FOR A PROFILE, FOR THE MACHINE THAT HOLDS IT, with the named secret
   * the session may fetch on any start (startDigest). A start that names a
   * profile and needs approval names its machine too, or it is not asked
   * about: there is no saying what "the profile deploy" is without one.
   *
   * @param {{ email?: string|null, admin?: boolean }|null|undefined} requester
   * @param {Record<string, any>} params  the start's, with `member` set
   * @param {string} [host]  the machine the person named, or none
   * @returns {Promise<{ ok: true, approval?: string } | { ok: false, error: { code: string }, text: string, approval?: any }>}
   */
  async #gateStart(requester, params, host = '') {
    const member = this.org.get(String(params.member));
    if (!member) return { ok: true };
    const task = typeof params.taskId === 'string' ? this.tasks.get(params.taskId) : null;
    const need = approvalNeeded({
      settings: this.budgets.settings,
      member,
      spend: this.budgets.spendOf(member.id),
      // PAID BY THE TOKEN, when any engine the member names bills to an API
      // key: a limit on the first engine hands the session to the next with
      // nobody there to ask (docs/api-engines.md).
      start: { dangerous: params.mode === 'dangerous', workType: task?.workType ?? null, task: task?.id ?? null, paid: anyPaid(member.engines) },
    });
    // WHAT A MEMBER HAS SPENT IS FOR WHOEVER MAY SEE IT (budgetsFor): an
    // admin, its managers, and the person it is. Whoever the minter lists
    // as able to start as the member reaches this gate, and a custodian need
    // not manage it, so its sentences are not where they learn a figure.
    // They are told what is asked and of whom.
    const sees = this.#seesSpend(requester, member.id);
    const name = member.name || member.id;
    if ('refused' in need) return { ok: false, error: { code: 'over_budget' }, text: sees ? need.refused : refusedWithoutFigures(name) };
    if (!need.reasons.length) return { ok: true };
    const said = sees ? need.reasons : withoutFigures(need.reasons, name);
    const by = String(requester?.email || '').toLowerCase() || 'an admin';
    if (typeof params.profile === 'string' && params.profile && !host) {
      return {
        ok: false,
        error: { code: 'ambiguous_host' },
        text: `${said.map((r) => r.text).join(' ')} That needs approval, and an approval for a profile is for the machine that holds it, because the profile is that machine’s own file. Name the machine and start it again; nothing was sent.`,
      };
    }
    const start = { task: params.task, profile: params.profile, secret: params.secret, host };
    const digest = await startDigest(start);
    const told = toldWords(start);
    const about = { member: member.id, task: task?.id ?? null, kinds: need.reasons.map((r) => r.kind), by, digest };
    // GIVEN ALREADY: the start goes on, and takes the approval when it is
    // about to be sent and not before (dispatch).
    const given = this.budgets.given(about);
    if (given) return { ok: true, approval: given.id };
    // GIVEN, FOR SOMETHING ELSE: said, so the person holding it is not left
    // to wonder why an approved start is asked about again.
    const other = this.budgets.givenForOtherWords(about);
    // What else may differ, said only where this start or that approval has
    // it: the digest says that two starts differ and not in what.
    const fetches = Boolean(start.secret) || /It may fetch the secret /.test(other?.told ?? '');
    const elseways = [start.profile ? 'machine' : '', fetches ? 'secret' : ''].filter(Boolean).join(' or ');
    // AND THE THIRD WAY TWO DIGESTS DIFFER, which neither of those says:
    // the approval is from before the machine and the secret were part of
    // one. Given for this very start, it stopped matching when this
    // coordinator was updated, and its holder was told the start "says
    // something else, or names another machine", which it did not. The
    // digest cannot tell the three apart, so the sentence names all three;
    // what to do is the same for each, and is the sentence after it.
    const elsewaysSaid = elseways && other ? `, or names another ${elseways}, or ${other.id} is from before this fleet’s coordinator was updated, when an approval did not name its ${elseways}` : '';
    const { approval, fresh } = this.budgets.ask({ member: member.id, task: task?.id ?? null, reasons: need.reasons, digest, told, by });
    const own = !requester || Boolean(requester.admin) || this.org.mayManage(requester, member.id);
    const managers = this.#managersOf(member.id);
    const who = managers.length ? `${managers.slice(0, 3).join(' or ')}${managers.length > 3 ? ' or another of its managers' : ''}, or a fleet admin,` : 'A fleet admin';
    if (fresh) {
      // The record is the asker's to read and an admin's (visibleEvents), so
      // it says what the asker may be told. The managers read the approval.
      this.record({ event: 'approval.asked', actor: by, text: `${approval.id}: ${by} asks to start a session as ${member.name}${task ? ` on ${task.id}` : ''}. ${said.map((r) => r.text).join(' ')} ${told}` });
      const phones = this.#phonesAbout(member.id);
      if (this.push && phones.length) {
        void this.push.send(phones, {
          title: `Approve a start as ${member.name}?`,
          body: `${by} asks${task ? `, on ${task.id}` : ''}. ${need.reasons.map((r) => r.text).join(' ')} ${told}`,
          data: { event: 'approval.asked', kind: 'approval', name: '', hostId: '', url: '', approval: approval.id, member: member.id },
        }).catch(() => {});
      }
      this.onStateChanged?.();
    }
    return {
      ok: false,
      error: { code: 'needs_approval' },
      text: `${said.map((r) => r.text).join(' ')}${other ? ` ${other.id} was approved for what the session was to be told then${task ? `, and ${task.id} has been changed since` : ', and this start says something else'}${elsewaysSaid}: it does not cover this.` : ''} ${own ? `That needs approval, which you may give yourself: ${approval.id}.` : `${who} must approve it first: ${approval.id}.`} Start it again once it is approved; nothing was sent.`,
      approval: { ...this.#approvalShown(approval, said), mayAnswer: own },
    };
  }

  /**
   * An approval as a client is sent it. What the session is to be told goes
   * after its last reason (withTold), where both phones already draw it, and
   * the digest it is bound by stays here: it is this coordinator's check and
   * nothing a screen can use.
   *
   * @param {import('../protocol/budgets.js').Approval} approval
   * @param {readonly import('../protocol/budgets.js').Reason[]} reasons  as this person may read them
   */
  #approvalShown(approval, reasons) {
    const { digest: _own, told, ...shown } = approval;
    return { ...shown, reasons: withTold(reasons, told) };
  }

  /** May this person answer approvals about this member? @param {{ email?: string|null, admin?: boolean }|null} requester @param {string} member */
  #mayAnswer(requester, member) {
    return !requester || Boolean(requester.admin) || this.org.mayManage(requester, member);
  }

  /**
   * May this person be told what a member has spent? The rule budgetsFor
   * lists by: an admin, whoever manages the member, and the person it is.
   *
   * @param {{ email?: string|null, admin?: boolean }|null|undefined} requester @param {string} member
   */
  #seesSpend(requester, member) {
    return this.#mayAnswer(requester ?? null, member) || this.org.standing(requester ?? null).member === member;
  }

  /**
   * What each member has spent this month against its budget, for the
   * members this person may see that of: everybody for an admin, their team
   * for a manager, and their own person member.
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester
   */
  budgetsFor(requester) {
    const standing = this.org.standing(requester ?? { admin: true });
    const admin = !requester || Boolean(requester.admin);
    const mine = new Set([...(admin ? this.org.all().map((m) => m.id) : standing.manages), ...(standing.member ? [standing.member] : [])]);
    const members = this.org.all().filter((m) => mine.has(m.id)).map((m) => {
      const row = this.budgets.spendOf(m.id);
      const current = row && row.month === new Date(this.now()).toISOString().slice(0, 7) ? row : null;
      return {
        member: m.id,
        name: m.name,
        budgetUsdMonth: m.budgetUsdMonth ?? null,
        month: new Date(this.now()).toISOString().slice(0, 7),
        usd: Math.round((current?.usd ?? 0) * 100) / 100,
        unknownSessions: uncounted(current),
        over: overBudget(current, m.budgetUsdMonth),
        words: spendWords(current, m.budgetUsdMonth),
      };
    });
    return { ok: true, settings: this.budgets.settings, members, you: { admin } };
  }

  /** @param {{ email?: string|null, admin?: boolean }|null} requester @param {unknown} input */
  setBudgetSettings(requester, input) {
    const who = this.#who(requester);
    const saved = this.budgets.setSettings(who, input);
    if (!saved.ok) return saved;
    this.record({ event: 'budgets.changed', actor: who.email || 'an admin', text: `${who.email || 'An admin'} set what a budget does: ${saved.text}` });
    this.onStateChanged?.();
    return { ok: true, settings: saved.settings, text: saved.text };
  }

  /**
   * The approvals this person asked for, and the ones they may answer. Each
   * says whether it is theirs to answer.
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester
   */
  approvalsFor(requester) {
    const email = String(requester?.email || '').toLowerCase();
    const approvals = this.budgets.all()
      .map((a) => ({ ...a, mayAnswer: this.#mayAnswer(requester, a.member) }))
      .filter((a) => a.mayAnswer || (email && a.askedBy === email))
      // An ask of one's own, about a member whose spending one may not see,
      // is listed without the figure (#gateStart).
      .map((a) => (this.#seesSpend(requester, a.member) ? a : { ...a, reasons: withoutFigures(a.reasons, this.org.get(a.member)?.name ?? a.member) }))
      .map((a) => ({ ...this.#approvalShown(a, a.reasons), mayAnswer: a.mayAnswer, memberName: this.org.get(a.member)?.name ?? a.member, words: approvalWords(a, (id) => this.org.get(id)?.name ?? id) }))
      .reverse();
    this.onStateChanged?.();
    return { ok: true, approvals };
  }

  /**
   * Approve or decline. Somebody who manages the member, or an admin; a
   * person it is not theirs to answer is told it is not there.
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester @param {unknown} id @param {unknown} answer @param {unknown} [note]
   */
  async answerApproval(requester, id, answer, note) {
    const email = String(requester?.email || '').toLowerCase();
    const found = this.budgets.get(String(id ?? '').toLowerCase());
    if (!found || !(this.#mayAnswer(requester, found.member) || (email && found.askedBy === email))) {
      return { ok: false, error: { code: 'no_approval' }, text: 'There is no approval by that id that you can see.' };
    }
    if (!this.#mayAnswer(requester, found.member)) {
      return { ok: false, error: { code: 'not_manager' }, text: `${found.id} is yours to ask for and not yours to answer: it waits on somebody who manages ${this.org.get(found.member)?.name ?? found.member}, or a fleet admin.` };
    }
    const by = email || 'an admin';
    const done = this.budgets.answer(found.id, answer, { by, note });
    if (!done.ok) return done;
    const a = done.approval;
    const words = approvalWords(a, (m) => this.org.get(m)?.name ?? m);
    this.record({ event: 'approval.answered', actor: a.askedBy, text: words });
    // TOLD TO WHOEVER ASKED, on their own phones, unless they answered it themselves.
    if (this.push && a.askedBy !== by) {
      const own = this.#devicesOf(a.askedBy).filter((d) => String(d.actor || '').replace(/^fleet:/, '').toLowerCase() === a.askedBy);
      if (own.length) {
        void this.push.send(own, {
          title: a.state === 'approved' ? `${a.id} was approved` : `${a.id} was declined`,
          body: a.state === 'approved' ? `${by} approved your start as ${this.org.get(a.member)?.name ?? a.member}${a.task ? ` on ${a.task}` : ''}. Start it again within the hour.` : `${by} declined your start as ${this.org.get(a.member)?.name ?? a.member}${a.task ? ` on ${a.task}` : ''}.${a.note ? ` ${a.note}` : ''}`,
          data: { event: 'approval.answered', kind: 'approval', name: '', hostId: '', url: '', approval: a.id, member: a.member },
        }).catch(() => {});
      }
    }
    this.onStateChanged?.();
    return { ok: true, approval: { ...this.#approvalShown(a, a.reasons), mayAnswer: true, words }, text: words };
  }

  // ── Who may sign in, and the fleet's name (fleet-settings.js) ─────────────

  /**
   * The fleet's allowlist and name, and whether they are its own or the
   * deployment's. Admins only: the allowlist is a list of colleagues.
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester
   */
  settingsFor(requester) {
    if (!this.#who(requester).admin) return { ok: false, error: { code: 'not_admin' }, text: 'Who may sign in to this fleet is for its admins.' };
    return { ok: true, settings: this.settings.view() };
  }

  /**
   * Change who may sign in, or what the fleet is called, where the fleet keeps
   * its own (tenant mode). Recorded, because the allowlist is who can get in.
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester
   * @param {'allow'|'name'} what @param {unknown} input
   */
  setSetting(requester, what, input) {
    const who = this.#who(requester);
    if (!who.admin) return { ok: false, error: { code: 'not_admin' }, text: 'Who may sign in to this fleet is for its admins.' };
    const r = this.settings.set(what, input);
    if (r.ok === false) return { ok: false, error: { code: r.code }, text: r.text };
    const settings = this.settings.view();
    const text = what === 'allow'
      ? (settings.allow.length ? `Who may sign in: ${settings.allow.join(', ')}.` : 'Nobody is on the list now; only the people invited can sign in.')
      : `This fleet is called ${settings.name}.`;
    this.record({ event: `settings.${what}`, actor: who.email || 'an admin', text: `${who.email || 'An admin'} changed ${what === 'allow' ? 'who may sign in' : 'the fleet’s name'}. ${text}` });
    this.onStateChanged?.();
    return { ok: true, settings, text };
  }

  /**
   * Tell this fleet's admins something on their phones: what the operator
   * did to the fleet, which they hear from the fleet itself and not only from
   * the operator (CONTRACT-T §4.4).
   *
   * @param {{ title: string, body: string, event: string }} what
   * @returns {Promise<number>} how many phones it went to
   */
  async tellAdmins({ title, body, event }) {
    const devices = this.#devicesOf(null);
    if (!this.push || !devices.length) return 0;
    const r = await this.push.send(devices, { title, body, data: { event, kind: 'operator', name: '', hostId: '', url: '' } });
    return r?.sent ?? 0;
  }

  // ── Routing (docs/routing.md) ─────────────────────────────────────────────

  /** Can a pick among several members be a model's on this fleet? */
  #modelPicks() {
    return Boolean(this.router && this.decide);
  }

  /** @param {{ email?: string|null, admin?: boolean }|null} requester */
  routingFor(requester) {
    return { ok: true, routing: this.routing.record, model: this.#modelPicks(), you: { admin: !requester || Boolean(requester.admin) } };
  }

  /** @param {{ email?: string|null, admin?: boolean }|null} requester @param {unknown} input */
  setRouting(requester, input) {
    const who = this.#who(requester);
    const saved = this.routing.set(who, input, (id) => this.org.get(id));
    if (!saved.ok) return saved;
    this.record({ event: 'routing.changed', actor: who.email || 'an admin', text: `${who.email || 'An admin'} set the fleet’s routing: ${saved.text}` });
    this.onStateChanged?.();
    return { ok: true, routing: saved.routing, model: this.#modelPicks(), text: saved.text };
  }

  /** A member's name for a sentence, or its id when it has gone. @param {string} id */
  #memberSays(id) {
    return this.org.get(id)?.name || id;
  }

  /**
   * Everything about routing a task that rules alone decide: pinned, the
   * owner's rule, the only member allowed, nobody, and, in `manual` or with
   * no model, the question to a person. Null when the task's mode is off.
   *
   * `pending` means several members could take it and a model may pick:
   * nothing is written yet, and `#pick` finishes it.
   *
   * @param {import('./org-tasks.js').Who} who
   * @param {import('../protocol/tasks.js').Task} task
   * @returns {{ task: import('../protocol/tasks.js').Task, text: string, pending?: boolean, decision?: ReturnType<typeof decideRoute>, mode?: 'manual'|'auto' }|null}
   */
  #routeByRules(who, task) {
    const mode = modeFor(task, this.routing.record);
    if (mode === 'off') return null;
    const decision = decideRoute(task, { routing: this.routing.record, members: this.org.all(), who });
    const base = { mode, candidates: decision.candidates.map((c) => c.id), at: this.now(), by: who.email || 'an admin', ...(task.route?.modelAsked ? { modelAsked: true } : {}) };
    if (decision.how === 'several') {
      // A model's, when this task has not been put to one and there is one
      // to ask. Everything else about `several` is a person's.
      if (mode === 'auto' && this.#modelPicks() && !task.route?.modelAsked) return { task, text: '', pending: true, decision, mode };
      const because = mode === 'auto'
        ? (task.route?.modelAsked ? 'The fleet’s model was already asked about this task once.' : 'The fleet has no model to pick with.')
        : '';
      return this.#askPerson(who, task, { ...base, why: `${decision.why}${because ? ` ${because}` : ''}` });
    }
    const wrote = this.tasks.route(who, task.id, { ...base, how: decision.how, member: decision.member, why: decision.why });
    if (!wrote.ok) return { task, text: wrote.text };
    if (decision.how === 'rule' || decision.how === 'only') this.#routed(wrote.task);
    return { task: wrote.task, text: routeWords(/** @type {any} */ (wrote.task.route), (id) => this.#memberSays(id)) };
  }

  /** Say in the feed that routing gave a task to somebody. @param {import('../protocol/tasks.js').Task} task */
  #routed(task) {
    if (!task.route) return;
    this.record({ event: 'task.routed', actor: task.createdBy, text: `${task.id} “${oneLine(task.title, 80)}”: ${routeWords(task.route, (id) => this.#memberSays(id))}` });
  }

  /**
   * Several members could take a task and a person chooses: written on the
   * task as waiting, said in the feed, and told to that person's own phones.
   *
   * ONE PUSH A PERSON A MINUTE. An agent that makes forty tasks in a loop
   * asks forty questions, and every one is on the tasks' pages; its person's
   * phone is told about the first.
   *
   * @param {import('./org-tasks.js').Who} who
   * @param {import('../protocol/tasks.js').Task} task
   * @param {Record<string, unknown>} record  the route record, less `how` and `asked`
   */
  #askPerson(who, task, record) {
    const wrote = this.tasks.route(who, task.id, { ...record, how: 'waiting', member: null, ...(who.email ? { asked: who.email } : {}) });
    if (!wrote.ok) return { task, text: wrote.text };
    const route = /** @type {import('../protocol/routing.js').Route} */ (wrote.task.route);
    const text = routeWords(route, (id) => this.#memberSays(id));
    this.record({ event: 'task.needs-member', actor: who.email || task.createdBy, text: `${task.id} “${oneLine(task.title, 80)}”: ${text}` });
    const last = this.routeAskedAt.get(who.email) ?? -Infinity;
    if (this.push && who.email && this.now() - last >= 60_000) {
      const own = this.#devicesOf(who.email).filter((d) => String(d.actor || '').replace(/^fleet:/, '').toLowerCase() === who.email);
      if (own.length) {
        this.routeAskedAt.set(who.email, this.now());
        if (this.routeAskedAt.size > 500) this.routeAskedAt.delete(/** @type {string} */ (this.routeAskedAt.keys().next().value));
        const among = route.candidates.map((id) => this.#memberSays(id)).join(', ');
        void this.push.send(own, {
          title: `${task.id} needs a member`,
          body: `“${oneLine(task.title, 80)}”. Choose among ${among}${route.more ? ` and ${route.more} more` : ''}.`,
          data: { event: 'task.needs-member', kind: 'task', name: '', hostId: '', url: '', taskId: task.id },
        }).catch(() => {});
      }
    }
    return { task: wrote.task, text };
  }

  /**
   * Put a task to the fleet's model, behind every wall (docs/routing.md,
   * "The model's pick"), and write what came of it. Anything short of one
   * of the candidates, named with a label's confidence, is a person's.
   *
   * THE WALLS, IN ORDER, cheapest first, and each one that stops it says so
   * on the task: too many candidates to list; a brief that reads as holding
   * a credential (not cleaned, not sent); the day's routing asks; the
   * decision model's own budget; the platform's rate limit. Then one call,
   * no retry. The question is dropped when the answer is read.
   *
   * @param {import('./org-tasks.js').Who} who
   * @param {import('../protocol/tasks.js').Task} task
   * @param {'manual'|'auto'} mode
   * @param {ReturnType<typeof decideRoute>} decision
   */
  async #pick(who, task, mode, decision) {
    const base = { mode, candidates: decision.candidates.map((c) => c.id), at: this.now(), by: who.email || 'an admin' };
    /** @param {string} because @param {boolean} asked */
    const person = (because, asked) => {
      // Somebody may have assigned it by hand while the model thought.
      const now = this.tasks.get(task.id);
      if (!now || now.assignee) return { task: now ?? task, text: now?.assignee ? `${task.id} was given to ${this.#memberSays(now.assignee)} in the meantime.` : '' };
      return this.#askPerson(who, now, { ...base, at: this.now(), why: `${decision.why} ${because}`, ...(asked ? { modelAsked: true } : {}) });
    };
    if (!this.router || !this.decide) return person('The fleet has no model to pick with.', false);
    if (decision.candidates.length > MAX_MODEL_CHOICES) return person(`A model is given at most ${MAX_MODEL_CHOICES} members to choose among.`, false);
    // THE WHOLE TITLE AND BRIEF ARE LOOKED AT, not the part that is sent. The
    // question carries only the top of a brief, and a credential that starts
    // just inside the cut would pass a gate that read the cut text: its
    // first characters would leave, and they are the ones that say whose
    // key it is.
    const whole = `${task.title ?? ''}\n${task.brief ?? ''}`;
    for (const [, re] of GATE_PATTERNS) {
      if (re.test(whole)) return person('Its title or brief reads as holding a credential, so it was not sent to the model.', false);
    }
    // ONE QUESTION A TASK AT A TIME. Two routes of one task that arrive
    // together would both find the model not yet asked and both ask it. The
    // second is told the first is under way and changes nothing.
    if (this.picking.has(task.id)) return { task, text: `${task.id} is being routed just now.` };
    this.picking.add(task.id);
    try {
      return await this.#askModel(who, task, base, decision, person);
    } finally {
      this.picking.delete(task.id);
    }
  }

  /**
   * The model's pick itself, once #pick has decided it may be asked for.
   *
   * @param {import('./org-tasks.js').Who} who @param {import('../protocol/tasks.js').Task} task
   * @param {{ mode: 'manual'|'auto', candidates: string[], at: number, by: string }} base
   * @param {ReturnType<typeof decideRoute>} decision
   * @param {(because: string, asked: boolean) => any} person
   */
  async #askModel(who, task, base, decision, person) {
    if (!this.router || !this.decide) return person('The fleet has no model to pick with.', false);
    const question = routeQuestion(task, decision.candidates);
    const bytes = new TextEncoder().encode(question.state).length + new TextEncoder().encode(JSON.stringify(question.questions)).length;
    // THE RATE LIMIT FIRST, because it is the one that costs nothing to be
    // refused by: counted before it, a burst that the limit turned away
    // still spent the day's asks and allowance on calls nobody made.
    let allowed = false;
    try {
      allowed = (await this.decide.rateLimit()) === true;
    } catch { /* a rate limit that cannot be asked is a no */ }
    if (!allowed) return person('The model is being asked too often just now.', false);
    if (!this.routing.admitAsk()) return person('The day’s routing asks to the model are spent.', false);
    const charged = this.decideLimits.charge(bytes);
    if (!charged.ok) return person('The model’s budget for the day is spent.', false);
    // The deployment's ceiling once this fleet's own day has taken the call
    // (decide.js, withinCeiling), and given back here if it will not.
    if (await this.decideLimits.withinCeiling(charged.charge)) {
      charged.charge.undo();
      return person('The model’s budget for every fleet on this coordinator is spent for the day.', false);
    }
    // Counted and charged before the call, so a rebuild during it forgets neither.
    this.onStateChanged?.();
    /** @type {ReturnType<typeof readRouteAnswer>} */
    let read = null;
    let timer;
    try {
      const raw = await Promise.race([
        this.router.pick(question),
        new Promise((_, reject) => {
          timer = this.setTimer(() => reject(new Error('timed out')), DECIDE_TIMEOUT_MS);
        }),
      ]);
      read = readRouteAnswer(raw, base.candidates);
    } catch (e) {
      this.log.warn(`coordinator: routing ${task.id} by the model failed: ${/** @type {Error} */ (e)?.message || e}`);
    } finally {
      this.clearTimer(timer);
    }
    if (!read) return person('The fleet’s model was asked and did not name one of them with enough confidence.', true);
    this.decideLimits.reconcile(charged.charge, read.inputTokens);
    const now = this.tasks.get(task.id);
    if (!now || now.assignee) return { task: now ?? task, text: now?.assignee ? `${task.id} was given to ${this.#memberSays(now.assignee)} in the meantime.` : '' };
    const wrote = this.tasks.route(who, task.id, {
      ...base,
      at: this.now(),
      how: 'model',
      member: read.member,
      modelAsked: true,
      // THE FLEET'S WORDS AROUND THE MODEL'S CHOICE. The model returns an id
      // and a number, and that is all of it that reaches a task.
      why: `${decision.why} The fleet’s model chose ${this.#memberSays(read.member)}, with confidence ${read.confidence.toFixed(2)}.`,
    });
    if (!wrote.ok) return { task: now, text: wrote.text };
    this.#routed(wrote.task);
    return { task: wrote.task, text: routeWords(/** @type {any} */ (wrote.task.route), (id) => this.#memberSays(id)) };
  }

  /**
   * Route a task now, or answer the question a routing asked.
   *
   *   {}            route it under its mode
   *   { member }    a person's answer: an assignment by hand, written as one
   *   { settle }    internal: the pick `createTask` left pending
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester @param {unknown} id @param {any} [body]
   */
  async routeTask(requester, id, body = {}) {
    const who = this.#who(requester);
    const found = this.tasks.find(who, id);
    if (!found.ok) return found;
    const task = found.task;
    /** @param {{ task: import('../protocol/tasks.js').Task, text: string }} r */
    const shown = (r) => ({ ok: true, task: this.#shown(r.task), start: startFor(r.task), text: r.text });
    if (task.assignee) {
      return { ok: false, error: { code: 'task_pinned' }, text: `${task.id} is ${this.#memberSays(task.assignee)}’s, and routing never moves a task somebody was given. Reassign it by hand to move it.` };
    }
    const answer = body?.member === undefined || body.member === null || body.member === '' ? null : String(body.member).trim().toLowerCase();
    if (answer !== null) {
      const mode = modeFor(task, this.routing.record);
      const wrote = this.tasks.answer(who, task.id, answer, (m) => this.org.get(m), {
        mode: mode === 'off' ? 'manual' : mode,
        candidates: task.route?.candidates ?? candidatesFor(task, this.org.all(), who).map((c) => c.id),
        ...(task.route?.more ? { more: task.route.more } : {}),
        ...(task.route?.modelAsked ? { modelAsked: true } : {}),
        why: `${who.email || 'An admin'} chose ${this.#memberSays(answer)}.`,
        at: this.now(),
        by: who.email || 'an admin',
      });
      if (!wrote.ok) return wrote;
      this.#routed(wrote.task);
      this.onStateChanged?.();
      return shown({ task: wrote.task, text: routeWords(/** @type {any} */ (wrote.task.route), (m) => this.#memberSays(m)) });
    }
    if (modeFor(task, this.routing.record) === 'off') {
      return { ok: false, error: { code: 'routing_off' }, text: `Routing is off for ${task.id}: the fleet’s routing is off and the task does not ask for it. Set the task’s routing to manual (a person is asked) or auto (the fleet’s model chooses), or assign it by hand.` };
    }
    if (task.state !== 'open' || task.lock) {
      return { ok: false, error: { code: task.lock ? 'task_locked' : 'task_not_open' }, text: task.lock ? `${task.id} is being worked on, and has no assignee to route to until that ends.` : `${task.id} is ${task.state}. Only an open task is routed.` };
    }
    const first = this.#routeByRules(who, task);
    if (!first) return shown({ task, text: '' });
    const done = first.pending && first.decision && first.mode ? await this.#pick(who, task, first.mode, first.decision) : first;
    this.onStateChanged?.();
    return shown(done);
  }

  /**
   * @param {{ email?: string|null, admin?: boolean }|null} requester @param {unknown} id @param {unknown} input
   */
  changeTask(requester, id, input) {
    const kind = this.#mayChangeWorkType(requester, id, input);
    if (!kind.ok) return kind;
    const saved = this.tasks.change(this.#who(requester), id, input, (m) => this.org.get(m));
    if (!saved.ok) return saved;
    this.onStateChanged?.();
    return { ok: true, task: this.#shown(saved.task), start: startFor(saved.task), text: saved.text };
  }

  /**
   * May this person change what kind of work a task is?
   *
   * THE KIND OF WORK IS WHAT AN APPROVAL IS ASKED ABOUT (docs/budgets.md,
   * `risky-work`), and anybody who could see a task could change it: take
   * `deploy` off, start with nobody asked, put it back. So on a task that
   * is of a kind the fleet asks about, or was (its history says), changing
   * the kind takes the standing that could have given the approval: somebody
   * who manages its assignee, or an admin. With no assignee there is nobody
   * yet whose managers would be asked, and it is an admin's.
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester @param {unknown} id @param {any} input
   * @returns {{ ok: true } | { ok: false, error: { code: string }, text: string }}
   */
  #mayChangeWorkType(requester, id, input) {
    if (!input || typeof input !== 'object' || input.workType === undefined) return { ok: true };
    const task = this.tasks.find(this.#who(requester), id);
    // Not theirs to see, or not there: the store's own refusal says so.
    if (!task.ok) return { ok: true };
    const t = task.task;
    const next = String(input.workType ?? '').trim().toLowerCase();
    if (next === (t.workType ?? '')) return { ok: true };
    const asked = this.budgets.settings.workTypes;
    const was = [t.workType, ...t.handoffs.filter((h) => h.kind === 'work-type').flatMap((h) => [h.from, h.to])].find((w) => w && asked.includes(w));
    if (!was) return { ok: true };
    if (t.assignee ? this.#mayAnswer(requester, t.assignee) : !requester || Boolean(requester.admin)) return { ok: true };
    const managers = t.assignee ? this.#managersOf(t.assignee) : [];
    const who = managers.length ? `${managers.slice(0, 3).join(' or ')}${managers.length > 3 ? ' or another of its managers' : ''}, or a fleet admin` : 'a fleet admin';
    return {
      ok: false,
      error: { code: 'not_manager' },
      text: `${t.id} ${was === t.workType ? 'is' : 'was'} ${was} work, which this fleet asks about before a session starts on it. Changing what kind of work it is takes somebody who could give that approval: ${who}.`,
    };
  }

  /**
   * Release, accept, reopen or cancel.
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester @param {unknown} id @param {unknown} action @param {unknown} note
   */
  actOnTask(requester, id, action, note) {
    const done = this.tasks.act(this.#who(requester), id, action, note);
    if (!done.ok) return done;
    this.onStateChanged?.();
    return { ok: true, task: this.#shown(done.task), start: startFor(done.task), text: done.text };
  }

  /**
   * May this start be a session on this task? The same refusals the lock
   * makes (org-tasks.js), made before a machine is chosen so they are not
   * hidden behind "no machine is free".
   *
   * @param {{ email?: string|null, admin?: boolean }|null|undefined} requester
   * @param {Record<string, any>} params  the start's, with `taskId` set
   * @returns {{ ok: true } | { ok: false, error: { code: string }, text: string }}
   */
  #startOn(requester, params) {
    const found = this.tasks.find(this.#who(requester), params.taskId);
    if (!found.ok) return found;
    const task = found.task;
    if (params.member === undefined) {
      return { ok: false, error: { code: 'task_needs_member' }, text: `A task is started as its assignee. ${task.assignee ? `Name ${task.assignee} as the member` : `${task.id} is assigned to nobody yet: assign it first`}.` };
    }
    const would = lockTask(task, { member: String(params.member), branch: String(params.taskBranch ?? ''), hostId: '', by: '', at: this.now() });
    if (!would.ok) return { ok: false, error: { code: would.code }, text: would.text };
    if (String(params.taskRepo ?? '') !== String(task.repo ?? '')) {
      return { ok: false, error: { code: 'task_repo' }, text: `${task.id} is ${task.repo ? `in ${task.repo}` : 'in no repository'}, and this start names ${params.taskRepo || 'none'}.` };
    }
    if (typeof params.task !== 'string' || !params.task.trim()) {
      return { ok: false, error: { code: 'bad_params' }, text: `A session on ${task.id} needs the task’s words as its first message. GET /api/tasks/${task.id} gives them, ready to send.` };
    }
    // THE TASK'S OWN WORDS, AND NO OTHERS. They are the person's to sign and
    // so cannot be written here, but they can be compared: a start on t1
    // used to carry any words at all, and the session was told to force-push
    // production while the record, its approval and its history all showed
    // the docs brief.
    if (params.task !== wordsFor(task)) {
      return { ok: false, error: { code: 'task_words' }, text: `A session on ${task.id} is told the task’s title and brief, and this start carries other words. If the task was changed after you opened it, GET /api/tasks/${task.id} gives the words as they are now, ready to send. Nothing was sent.` };
    }
    // The same sum the box will do, with the instructions this coordinator
    // would send, so "too long" is said before a machine is woken for it.
    const fits = composeTaskMessage({ instructions: typeof params.memberBrief === 'string' ? params.memberBrief : '', taskId: task.id, branch: task.branch, repo: task.repo, words: params.task });
    if (!fits.ok) return { ok: false, error: { code: fits.code }, text: fits.text };
    return { ok: true };
  }

  /**
   * A box said something about a session it holds for a task: the result it
   * read when the session came back, or that the session is gone.
   *
   * THE RESULT STAYS OUT OF THE EVENT. What the feed and the push get is the
   * task's id and the outcome, completed here onto the line the box sent.
   *
   * @param {string} hostId
   * @param {{ event: string, name: string, text: string|null, taskId?: string }} event
   * @param {unknown} result  as the box sent it: `{ text, truncated }`, or nothing
   */
  #onTaskSession(hostId, event, result) {
    const said = result && typeof result === 'object' && typeof (/** @type {any} */ (result).text) === 'string'
      // Cut again here: a box's word for how much it sent is not a bound.
      ? (() => {
          const kept = firstBytes(String(/** @type {any} */ (result).text), MAX_RESULT);
          return { text: kept.text, truncated: kept.cut || /** @type {any} */ (result).truncated === true };
        })()
      : null;
    const changed = this.tasks.onSession(hostId, event.name, { event: event.event, task: String(event.taskId), result: said, turn: /** @type {any} */ (event).turn ?? null });
    if (!changed) return;
    this.onStateChanged?.();
    const task = changed.task;
    if (changed.returned && task.result) {
      const outcome = { done: 'DONE', blocked: 'BLOCKED', failed: 'FAILED', unstated: 'no DONE, BLOCKED or FAILED on its first line' }[task.result.outcome];
      event.text = `is back with a result for ${task.id}: ${outcome}`;
      this.record({ event: 'task.returned', actor: task.createdBy, name: event.name, hostId, text: `${task.id} “${oneLine(task.title, 80)}” came back from ${task.result.member}: ${outcome}` });
    } else if (changed.released) {
      this.record({ event: 'task.released', actor: task.createdBy, name: event.name, hostId, text: `${task.id} “${oneLine(task.title, 80)}” is open again: its session ended with no result` });
    } else if (event.event === 'session.ready') {
      // WHY, when its engine said (docs/engines.md): a session that stopped
      // at a limit with no engine left to hand on to reads the same as one
      // that simply stopped, unless this says so.
      const turn = /** @type {any} */ (event).turn;
      event.text = `is back at its prompt and wrote no result for ${task.id}${turn && turn.reason !== 'done' ? `: ${turnWords(turn)}` : ''}`;
    }
  }

  /**
   * A member's engines, for one machine: the list in the member's order,
   * less what the machine does not run, as the parameter a start carries.
   *
   *  - A box older than 21 runs Claude Code and nothing else. A member
   *    whose list is exactly that is sent as before, with no parameter. Any
   *    other list is refused for that box: dropped, it would run the session
   *    on Claude whatever the member says.
   *  - Nothing left is a refusal that names both lists.
   *  - Something left out is said in the reply.
   *
   * @param {any} spec  a start with `memberEngines` beside it
   * @param {any} host
   * @returns {{ ok: true, spec: any, note: string } | { ok: false, error: { code: string }, text: string }}
   */
  #enginesFor(spec, host) {
    /** @type {Array<{ engine: string, model?: string }>} */
    const engines = spec.memberEngines;
    const who = spec.memberSays || spec.params?.member;
    const speaks = Number(host?.health?.protocol);
    if (!(Number.isInteger(speaks) && speaks >= ENGINES_PROTOCOL)) {
      if (isPlainDefault(engines)) return { ok: true, spec, note: '' };
      return {
        ok: false,
        error: { code: 'host_outdated' },
        text:
          `${host?.hostId} is too old to run ${who} as its record says — it speaks protocol ` +
          `${Number.isInteger(speaks) ? speaks : 'an older version'}, and this needs ${ENGINES_PROTOCOL}. ${who} runs on ${enginesWords(engines)}, ` +
          `and that machine would run it on Claude Code with no model named, whatever the record says. Update it, or pick another machine.`,
      };
    }
    // AN ENGINE ON AN API KEY ONLY FOR A MACHINE THAT REPORTS ITS PROVIDER
    // (docs/api-engines.md), so a box from before keys is never sent one.
    const { kept, dropped, runs, providers } = enginesOn(engines, host?.health?.engines, host?.health?.apiProviders);
    /** How a dropped engine is said: by its provider when that is what the machine lacks. @param {{ engine: string, model?: string }} e */
    const lacks = (e) => {
      const provider = providerOf(e);
      return provider && runs.includes(e.engine) ? `${e.engine} on ${API_PROVIDERS[/** @type {keyof typeof API_PROVIDERS} */ (provider)].says}` : e.engine;
    };
    if (!kept.length) {
      return {
        ok: false,
        error: { code: 'no_engine' },
        text: `${who} runs on ${enginesWords(engines)}, and ${host?.hostId} runs ${runs.join(', ')}${providers.length ? `, billing to ${providers.join(', ')}` : ''}. Start it on a machine that runs one of its engines, or add one this machine runs to its record.`,
      };
    }
    return {
      ok: true,
      spec: { ...spec, params: { ...spec.params, memberEngines: encodeEngines(kept) } },
      note: dropped.length ? `${host?.hostId} does not run ${dropped.map(lacks).join(' or ')}, so ${who} has ${kept.length === 1 ? 'no engine to fall back to' : 'fewer engines to fall back to'} there: ${enginesWords(kept)}.` : '',
    };
  }

  /**
   * A person's own engines on one machine, or null when it runs at least one
   * of them: the refusal, naming both lists, when it runs none.
   *
   * NOTHING IS CUT. The list is the person's, signed, and a box that runs
   * some of it leaves the rest out itself and says which (docs/engines.md).
   * A machine that has not said what it runs (`engines` null) is asked, and
   * answers for itself: cannot tell is not a no.
   *
   * @param {Array<{ engine: string, model?: string }>} engines
   * @param {any} host
   * @returns {{ ok: false, error: { code: string }, text: string }|null}
   */
  #ownEnginesOn(engines, host) {
    if (!Array.isArray(host?.health?.engines)) return null;
    const { kept, runs, providers } = enginesOn(engines, host.health.engines, host.health.apiProviders);
    if (kept.length) return null;
    const says = (/** @type {string} */ e) => ENGINES[/** @type {keyof typeof ENGINES} */ (e)]?.says ?? e;
    return {
      ok: false,
      error: { code: 'no_engine' },
      text:
        `You named ${enginesWords(engines)}, and ${host.hostId} runs ${runs.map(says).join(', ')}` +
        `${providers.length ? `, billing to ${providers.map((p) => API_PROVIDERS[/** @type {keyof typeof API_PROVIDERS} */ (p)].says).join(', ')}` : ''}. ` +
        'Start it on a machine that runs one of them, or name one this machine runs.',
    };
  }

  /**
   * End the locks no box stands behind any more: a session its box no longer
   * lists, and a start whose box never answered and, asked since, lists no
   * session for it. A box that cannot be asked ends nothing.
   */
  #sweepTasks() {
    const now = this.now();
    let changed = false;
    /** A box's own list of sessions and when it sent it, or null. @param {string} hostId */
    const listed = (hostId) => {
      const host = this.registry.get(hostId);
      // Only a connected box's own list, as of its last frame. A box that is
      // away, or too busy to list its sessions, is cannot-tell.
      if (!host?.connected || !Array.isArray(host.health?.sessions)) return null;
      return { names: new Set(host.health.sessions.map((/** @type {any} */ s) => String(s?.name ?? ''))), at: Number(host.healthAt) || 0 };
    };
    for (const task of this.tasks.all()) {
      const lock = task.lock;
      if (lock && !lock.session && now - lock.at > this.intentTimeoutMs + TASK_START_GRACE_MS) {
        // ITS BOX LISTS A SESSION ON IT: the start happened, and the lock is
        // that session's. The lock used to be dropped here whatever the box
        // had been saying, so a task whose start was never answered was
        // offered again ten minutes on while its box listed the session
        // working on it in every report; a second session was started on
        // the same branch, and when the first came back its result was
        // dropped because the lock was the second's by then. The list is
        // the one a lock is ended by below, believed for the same reason.
        const held = this.#sessionOn(task.id, lock);
        if (held) {
          this.tasks.confirm(task.id, { session: held, hostId: lock.hostId });
          changed = true;
          continue;
        }
        // IT LISTS NONE, IN A LIST MADE SINCE THE START: the start is taken
        // not to have happened. AWAY, OR NOT LISTING, IS CANNOT TELL, and
        // was taken for "no session" too: `#sessionOn` answers null for a
        // box that is not connected, and the lock ran out on that null. The
        // connection that lost a start's answer is often the one still
        // down ten minutes on, so the task was offered again with its
        // session running, a second was started on another box, and the
        // first one's result was dropped when its box came back. The lock
        // is kept, saying since when, until the box is heard from or a
        // person releases it (docs/tasks.md, "The lock follows the box's
        // word"). The same grace as below: a list from the first moments
        // after the start may be the one from before it.
        const seen = listed(lock.hostId);
        if (seen && seen.at >= lock.at + TASK_LIST_GRACE_MS) {
          this.tasks.expire(task.id, lock.hostId);
          changed = true;
        } else if (this.tasks.hold(task.id, lock.hostId)) {
          changed = true;
        }
      }
    }
    const released = this.tasks.sweep(listed, TASK_LIST_GRACE_MS);
    for (const task of released) {
      this.record({ event: 'task.released', actor: task.createdBy, text: `${task.id} “${oneLine(task.title, 80)}” is open again: its box no longer lists the session that held it` });
    }
    if (changed || released.length) this.onStateChanged?.();
  }

  /**
   * The session a box lists for a task whose start it never answered, by
   * name, or null when it lists none or cannot be asked.
   *
   * ONLY ONE THIS START COULD HAVE MADE: running, on this task, as the
   * lock's member when the box says as whom, and begun no earlier than the
   * start was sent, by the box's own clock with the leeway two clocks need.
   * A session from an earlier go at the same task is still in the list,
   * stopped, with the task's id on it, and the lock is not that one's. A
   * session with no start time says nothing either way, which is cannot
   * tell and so not a session.
   *
   * @param {string} taskId @param {{ hostId: string, member: string, at: number }} lock
   * @returns {string|null}
   */
  #sessionOn(taskId, lock) {
    const host = this.registry.get(lock.hostId);
    if (!host?.connected || !Array.isArray(host.health?.sessions) || !(Number(host.healthAt) >= lock.at)) return null;
    const found = host.health.sessions.find((/** @type {any} */ s) =>
      s && s.taskId === taskId && s.status === 'running' && typeof s.name === 'string' && s.name
      && (s.member === undefined || s.member === lock.member)
      && typeof s.startedAt === 'number' && s.startedAt >= lock.at - UNANSWERED_SKEW_MS);
    return found ? String(found.name) : null;
  }

  /**
   * Every address this fleet knows, by the tag a box names that person by
   * (`person.<tag>`, owner-tag.js): the people with a phone, the people
   * filed as members, and the people invited. For a box's `egressSeen`, whose
   * entries an administrator is shown with the address beside them
   * (egressSeenBy). Each address's tag is worked out once and kept.
   *
   * @returns {Map<string, string>}
   */
  #peopleByOwner() {
    /** @type {Set<string>} */
    const addresses = new Set();
    for (const d of this.devices.values()) {
      const email = emailOf(String(/** @type {any} */ (d)?.actor ?? '').replace(/^fleet:/, ''));
      if (email) addresses.add(email);
    }
    for (const m of this.org.all()) if (m.kind === 'person' && m.email) addresses.add(String(m.email).toLowerCase());
    for (const i of this.invites.list()) if (i?.email) addresses.add(String(i.email).toLowerCase());
    /** @type {Map<string, string>} */
    const out = new Map();
    for (const email of addresses) {
      let owner = this.#ownerTags.get(email);
      if (owner === undefined) {
        owner = personOwner(email);
        if (this.#ownerTags.size > 4096) this.#ownerTags.clear();
        this.#ownerTags.set(email, owner);
      }
      if (owner) out.set(owner, email);
    }
    return out;
  }

  /** An address's `person.<tag>`, once worked out (#peopleByOwner). @type {Map<string, string|null>} */
  #ownerTags = new Map();

  /**
   * The members whose sessions this person may see and act on: the ones the
   * tree puts under them, and the ones they may start as.
   *
   * @param {{ email?: string|null, admin?: boolean }|null|undefined} requester
   * @returns {string[]}
   */
  #actsFor(requester) {
    const standing = this.org.standing(requester ?? null, this.memberCustody);
    return [...new Set([...standing.manages, ...standing.startAs])];
  }

  /**
   * The members this person may START A SESSION AS, and so whose sessions
   * they may send a message to (`send`, protocol 34): custody, as the
   * minter's last list has it, and nothing the tree adds.
   *
   * NARROWER THAN #actsFor ON PURPOSE. Managing a member opens its sessions
   * to be read and stopped, and an admin manages every member there is: with
   * that list, "an admin cannot type into another person's session" would
   * have been true of people and false of every member's session in the
   * fleet. Words typed into a member's session are its instructions, which
   * is what starting as it is, so the rule is that one; and it is the rule
   * the member's machine applies from the same list (sidecar.js, the owner
   * check), so a field a phone draws from this is one the machine takes.
   *
   * @param {{ email?: string|null, admin?: boolean }|null|undefined} requester
   * @returns {string[]}
   */
  #startsAs(requester) {
    return this.org.standing(requester ?? null, this.memberCustody).startAs;
  }

  /**
   * May this person start a session as this member, and with what?
   *
   * THE FIRST OF THREE CHECKS, and the only one in a person's words before
   * anything is sent. The box makes the one that counts, against the list
   * the minter signed (docs/members.md), so this refuses what it can see is
   * wrong and passes on what it cannot see:
   *
   *  - with the minter's last list in hand, the person must be on it for
   *    this member;
   *  - with none yet (no box has ever asked this fleet's minter), it cannot
   *    tell, and says so. An admin's start is passed on to the box, which
   *    holds no list either and refuses it in its own words. Anybody else is
   *    refused here: let through, their start was where the member's month
   *    began to be counted, on the word of whichever box they sent it to, and
   *    that could be a box of their own (docs/budgets.md). Guessing from this
   *    coordinator's own tree is no answer either: it would turn away a
   *    custodian the minter lists and the tree does not show.
   *
   * @param {{ email?: string|null, admin?: boolean }|null|undefined} requester
   * @param {unknown} id @param {unknown} task
   * @returns {{ ok: true, member: import('../protocol/members.js').Member } | { ok: false, error: { code: string }, text: string }}
   */
  #startAs(requester, id, task) {
    const as = this.#mayActAs(requester, id, 'start');
    if (!as.ok) return as;
    const first = composeFirstMessage(as.member.instructions, typeof task === 'string' ? task : '');
    if (!first.ok) return { ok: false, error: { code: 'bad_params' }, text: first.text };
    return as;
  }

  /**
   * May this person act as this member: start a session as it, or sign one
   * of its engines in on a machine (docs/engines.md)? ONE RULE FOR BOTH,
   * because a sign-in is made for the sessions that will run on it, and who
   * may do the one is exactly who may do the other. What differs is the
   * words, which say what was being asked for.
   *
   * The reasoning is #startAs's: refuse what this coordinator can see is
   * wrong, say so when it cannot tell, and leave the check that counts to
   * the box.
   *
   * @param {{ email?: string|null, admin?: boolean }|null|undefined} requester
   * @param {unknown} id
   * @param {'start'|'signin'} doing
   * @returns {{ ok: true, member: import('../protocol/members.js').Member } | { ok: false, error: { code: string }, text: string }}
   */
  #mayActAs(requester, id, doing) {
    const member = this.org.get(id);
    if (!member) return { ok: false, error: { code: 'no_member' }, text: `There is no member called ${oneLine(String(id), 40)}. fleet_members lists them.` };
    const signin = doing === 'signin';
    const email = String(requester?.email || '').toLowerCase();
    if (!email) {
      return {
        ok: false,
        error: { code: 'not_signed_in' },
        text: signin
          ? `Signing an engine in for ${member.name} needs a signed-in identity: it is done by somebody its vault’s custodians can be checked against.`
          : `Starting as ${member.name} needs a signed-in identity: a member’s session is started by somebody its vault’s custodians can be checked against.`,
      };
    }
    // What is being asked for, as each sentence below needs it.
    const may = signin ? `sign an engine in for ${member.name}` : `start a session as ${member.name}`;
    if (!this.memberCustody && !requester?.admin) {
      // WHEN IT WILL BE KNOWN, said only as far as this coordinator knows.
      // The list is read off the vault's answer to a machine, so it comes
      // when a machine that can ask is connected: one enrolled with a key,
      // which is what the vault takes a request from. "Try again in a few
      // minutes" was said to every fleet with a vault, and on one where no
      // such machine was connected it was true of no number of minutes.
      const asking = this.registry.reachable().filter((h) => {
        const enrolled = this.hostIds?.get(h.hostId);
        return Boolean(enrolled?.publicJwk) && !enrolled?.revokedAt;
      }).map((h) => h.hostId);
      return {
        ok: false,
        error: { code: 'custody_unknown' },
        text: !this.minter?.vault
          ? `This fleet has no vault to say who may ${may}, so it cannot tell whether you may, and no machine would ${signin ? 'do' : 'run'} it. Nothing was sent.`
          : asking.length
            ? `The fleet has not heard yet who may ${may}, so it cannot tell whether you may. The vault says when a machine asks it, and ${asking.length === 1 ? `${asking[0]} is connected and asks` : `${asking.length} connected machines ask`} every ten minutes: try again in a few minutes. If this is still the answer after that, ${asking.length === 1 ? 'that machine is' : 'those machines are'} not asking, and ${asking.length === 1 ? 'its log says' : 'their logs say'} why. Nothing was sent.`
            : `The fleet has not heard yet who may ${may}, so it cannot tell whether you may. The vault says when a machine asks it, and no machine that can ask is connected now. It will be known a few minutes after one connects. Nothing was sent.`,
      };
    }
    const listed = this.memberCustody?.get(member.id);
    if (this.memberCustody && !(listed ?? []).includes(email)) {
      const own = member.kind === 'person';
      const them = own ? 'them' : 'it';
      return {
        ok: false,
        error: { code: 'not_custodian' },
        text: listed === undefined
          ? `${member.name}’s custody has not been filed yet, so nobody can ${signin ? `sign an engine in for ${them}` : `start a session as ${them}`}. Whoever manages ${them} files it from the Org screen, on a phone or the signing page.`
          : own
            ? `Only ${member.name}, and managers ${member.name} has let manage their credentials, can ${signin ? `sign an engine in for ${them}` : `start a session as ${them}`}.`
            : `You are not one of ${member.name}’s custodians, so you cannot ${signin ? `sign an engine in for ${them}` : `start a session as ${them}`}. A custodian can add you from its Credentials.`,
      };
    }
    return { ok: true, member };
  }

  /**
   * A box says an engine sign-in on it ended (`engine.signin`,
   * docs/engines.md "Signing in on the machine"): an attempt that was
   * approved, ran out, failed or was lost to a restart, a sign out, or a
   * sign-in a session found no longer works.
   *
   * THE MEMBER'S CUSTODIANS ARE TOLD, ON THEIR PHONES, AND NOBODY ELSE.
   * Custodians are who the minter's signed list says may start as the
   * member, the same list that decided who could ask. With no list this
   * coordinator cannot tell who they are, and tells nobody.
   *
   * BY NAME ONLY, IN THIS FILE'S WORDS: which member, which engine, which
   * machine, how it ended. The box sends an id, an engine and one of seven
   * states, and nothing it could write a sentence into. The page and the
   * code are in no event a box sends and none this builds, and nothing is
   * written to the ring every phone reads.
   *
   * ONLY FROM A BOX THAT SPEAKS 22, and only to somebody that box may act
   * for: a box a member enrolled can say this of any member, and its word
   * reaches only that one person, and only if they are a custodian. Counted
   * with the box's other pushes (#mayPush), so a box that says it every
   * frame is heard once.
   *
   * A CANCEL IS TOLD TO NOBODY. Whoever cancelled is looking at it.
   *
   * @param {string} hostId @param {any} msg
   */
  async #onEngineSignin(hostId, msg) {
    const host = this.registry.hosts.get(hostId);
    const speaks = Number(host?.health?.protocol);
    const member = typeof msg.member === 'string' && MEMBER_ID_RE.test(msg.member) ? this.org.get(msg.member) : null;
    const engine = String(msg.engine ?? '');
    const state = String(msg.state ?? '');
    if (!host || !(Number.isInteger(speaks) && speaks >= ENGINE_SIGNIN_PROTOCOL) || !member || !SIGNIN_ENGINES.includes(engine) || !SIGNIN_OUTCOMES.includes(state)) {
      this.log.warn(`coordinator: ${hostId} sent an engine sign-in this fleet cannot place`);
      return;
    }
    this.log.info(`coordinator: ${hostId} engine.signin ${member.id} ${engine} ${state}`);
    if (state === 'cancelled' || !this.push) return;
    const custodians = (this.memberCustody?.get(member.id) ?? []).filter((email) => mayActFor(host, email));
    const { admins: devices } = this.#whoToTell(`member:${member.id}`, member.id, custodians);
    if (!devices.length || !this.#mayPush(hostId, { event: 'engine.signin', name: `${member.id}/${engine}/${state}` })) return;
    const says = ENGINES[/** @type {keyof typeof ENGINES} */ (engine)].says;
    const body = {
      signed_in: `${says} is signed in for ${member.name} on ${hostId}.`,
      expired: `The ${says} sign-in for ${member.name} on ${hostId} ran out before anybody approved it. Start again for a new code.`,
      failed: `The ${says} sign-in for ${member.name} on ${hostId} did not complete. ${member.name}’s Credentials says why.`,
      lost: `${hostId} restarted while a ${says} sign-in for ${member.name} was waiting. Start it again.`,
      signed_out: `${says} was signed out for ${member.name} on ${hostId}.`,
      ended: `${says}’s sign-in for ${member.name} on ${hostId} no longer works. Sign it in again from ${member.name}’s Credentials.`,
    }[state];
    if (!body) return;
    try {
      await this.push.send(devices, {
        title: `${member.name}’s ${says} sign-in`,
        body,
        data: { event: 'engine.signin', name: '', hostId, url: '', member: member.id, engine, state },
      });
    } catch (e) {
      // A push provider being down must never take the coordinator with it.
      this.log.warn(`coordinator: push failed: ${/** @type {Error} */ (e).message}`);
    }
  }

  /**
   * One person's linked repositories, every role, for the screen that links
   * them. `runners` is their own runner repository from RunnerRepos; the
   * fleet's is beside it, as `fleet.runners`, so a person can see what they
   * get by leaving theirs empty. A role with no link is absent from `links`
   * rather than present and null: the list is what has been linked.
   *
   * @param {{ email?: string|null }|null} requester
   */
  linkedReposFor(requester) {
    const email = String(requester?.email || '').toLowerCase();
    /** @type {Array<{ role: string, repo: string, setAt: number|null }>} */
    const links = [];
    for (const role of LINK_ROLES) {
      if (role === 'runners') {
        const own = email ? this.runnerRepos.byEmail.get(email) : null;
        if (own) links.push({ role, repo: own.repo, setAt: own.setAt || null });
        continue;
      }
      const link = this.linkedRepos.get(email, role);
      if (link) links.push({ role, repo: link.repo, setAt: link.setAt || null });
    }
    return { ok: true, links, fleet: { runners: this.runnerRepo || null } };
  }

  /**
   * Link a repository for one role — ONLY IF IT PASSES THAT ROLE'S CHECK.
   *
   * `runners` is setRunnerRepo, unchanged, with the role on its answer. The
   * other two are checked by the minting Worker as the App first, then by a
   * permanent box with the person's own GitHub connection (`linkrepo`), the
   * order setRunnerRepo takes; the Worker answers for the private roles only
   * inside the accounts it mints into (repo-tokens.js says why), and says
   * "not mine" otherwise, which is what sends the question to a box. What is
   * saved is the name as GitHub spells it.
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester
   * @param {unknown} role
   * @param {unknown} repo
   */
  async setLinkedRepo(requester, role, repo) {
    const r = String(role ?? '');
    if (!LINK_ROLES.includes(r)) {
      return { ok: false, error: { code: 'bad_params' }, text: `A linked repository is one of ${LINK_ROLES.join(', ')}.` };
    }
    if (r === 'runners') {
      const set = /** @type {any} */ (await this.setRunnerRepo(requester, repo));
      return { ...set, role: r, ...(set.runnerRepo ? { linkedRepo: runnersCheck(set.runnerRepo) } : {}) };
    }
    const email = String(requester?.email || '').toLowerCase();
    if (!email) {
      return {
        ok: false,
        error: { code: 'not_signed_in' },
        text: 'A linked repository belongs to a person, so this needs a signed-in identity.',
      };
    }
    const name = String(repo ?? '');
    if (!REPO_RE.test(name)) return { ok: false, error: { code: 'bad_params' }, text: 'That is not a repository name. Write it as owner/repo.' };
    /** @type {any} */
    let reply = null;
    if (this.minter?.linkedRepo) {
      reply = await this.minter.linkedRepo({ role: r, repo: name }).then(
        (/** @type {any} */ x) => (x && typeof x === 'object' ? x : null),
        () => null,
      );
      if (reply?.needsMinter) reply = null;
    }
    reply ??= await this.dispatch({ verb: 'linkrepo', params: { role: r, repo: name }, actor: email, requester });
    const check = reply?.linkedRepo;
    if (reply?.ok === false || !check?.ok || check.role !== r) {
      return {
        ok: false,
        role: r,
        error: reply?.error ?? { code: 'check_failed' },
        ...(check ? { linkedRepo: check } : {}),
        ...(reply?.needsConnection ? { needsConnection: reply.needsConnection } : {}),
        text: `${reply?.text || 'The check did not pass.'} Nothing was linked.`,
      };
    }
    // The repository asked about or nothing, as setRunnerRepo says.
    if (!sameRepo(check.repo, name)) return { ...checkedSomethingElse(check.repo, name, 'linked'), role: r };
    const saved = this.linkedRepos.set(email, r, check.repo);
    if (saved.ok === false) return { ok: false, role: r, error: { code: 'not_saved' }, text: saved.text };
    this.onStateChanged?.();
    this.record({ event: 'linked.repo', actor: email, text: `${email} linked ${check.repo} as their ${r} repository` });
    return { ok: true, role: r, repo: check.repo, linkedRepo: check, text: check.message };
  }

  /**
   * @param {{ email?: string|null }|null} requester
   * @param {unknown} role
   */
  clearLinkedRepo(requester, role) {
    const r = String(role ?? '');
    if (!LINK_ROLES.includes(r)) {
      return { ok: false, error: { code: 'bad_params' }, text: `A linked repository is one of ${LINK_ROLES.join(', ')}.` };
    }
    if (r === 'runners') return { ...this.clearRunnerRepo(requester), role: r };
    const email = String(requester?.email || '').toLowerCase();
    const had = email ? this.linkedRepos.clear(email, r) : false;
    if (had) {
      this.onStateChanged?.();
      this.record({ event: 'linked.repo', actor: email, text: `${email} unlinked their ${r} repository` });
    }
    return {
      ok: true,
      role: r,
      text: had
        ? (r === 'archive'
          ? 'Unlinked. Sessions you start from now on are not pushed anywhere when they stop; ones already running keep the archive they started with.'
          : 'Unlinked.')
        : `You had no ${r} repository linked.`,
    };
  }

  /**
   * WHICH REPOSITORIES AND WORKFLOWS MAY ADMIT THIS JOB, decided before its
   * GitHub token is verified, because verification is against this answer.
   *
   * The operator's allowlist, as it always was — plus, for a job presenting a
   * live ticket minted for a repository NOT on that list, that one repository
   * and the one workflow file its platform names. Nothing else widens the
   * list: a stored runner repository admits nothing on its own, and a ticket
   * for a repository admits only a job from that repository running that
   * workflow. The ticket is only peeked at here; it is spent after the token
   * verifies, so a job whose token fails does not burn it.
   *
   * Null means nobody may: no allowlist, and no ticket that names a repository.
   *
   * @param {unknown} claim what the job presented as its claim
   * @param {{ repositories: string[], workflowRef: string[] }} operator
   * @returns {Promise<{ repositories: string[], workflowRef: string[] }|null>}
   */
  async runnerAdmission(claim, operator) {
    const peeked = RunnerTickets.looksLikeTicket(claim) ? await this.runnerTickets.peek(claim) : null;
    const repository = peeked?.repository || '';
    const listed = operator.repositories.some((r) => r.toLowerCase() === repository.toLowerCase());
    if (repository && !listed) {
      const file = Object.hasOwn(RUNNER_WORKFLOWS, peeked?.platform || '')
        ? RUNNER_WORKFLOWS[/** @type {keyof typeof RUNNER_WORKFLOWS} */ (peeked?.platform)]
        : null;
      if (!file) return null;
      return { repositories: [repository], workflowRef: [`${repository}/.github/workflows/${file}@`] };
    }
    return operator.repositories.length ? operator : null;
  }

  /**
   * After a ticket is spent: was it spent by a job from the repository it was
   * minted for? A ticket that names one and arrives from another is refused —
   * it was dispatched somewhere else, and whoever holds it is not that run.
   *
   * @param {{ repository?: string|null, platform?: string|null }|null} ticket @param {{ repository: string }} job
   */
  static ticketFitsJob(ticket, job) {
    // A VM'S TICKET IS FOR A VM. It names no repository, which read as "binds
    // nothing" here and would have let any allowlisted workflow spend one and
    // be attributed to the person who asked for a machine on their pool. It is
    // spent at /api/enroll/vm and nowhere else.
    if (isVmTicket(ticket)) return false;
    if (!ticket?.repository) return true;
    return ticket.repository.toLowerCase() === String(job?.repository || '').toLowerCase();
  }

  /**
   * A runner enrolled on a ticket that asked for a session: remember it until
   * the runner's first health frame, which is the moment it can start one.
   *
   * @param {string} hostId
   * @param {{ owner: string, start?: HeldStart|null }|null} ticket
   */
  noteRunnerEnrolled(hostId, ticket) {
    if (!ticket?.start || !ticket.owner) return;
    while (this.runnerStarts.size >= MAX_RUNNER_STARTS) {
      const oldest = this.runnerStarts.keys().next().value;
      if (oldest === undefined) break;
      this.runnerStarts.delete(oldest);
    }
    this.runnerStarts.set(hostId, { owner: ticket.owner, start: { ...ticket.start }, until: this.now() + RUNNER_START_TTL_MS });
    this.onStateChanged?.();
  }

  /** The pending runner sessions, for storage. @returns {Array<[string, any]>} */
  serialiseRunnerStarts() {
    const now = this.now();
    return [...this.runnerStarts.entries()].filter(([, v]) => v.until > now);
  }

  /** @param {unknown} entries */
  restoreRunnerStarts(entries) {
    if (!Array.isArray(entries)) return;
    const now = this.now();
    for (const e of entries) {
      if (!Array.isArray(e) || typeof e[0] !== 'string' || !e[1] || typeof e[1].owner !== 'string') continue;
      if (!(Number(e[1].until) > now) || !e[1].start || typeof e[1].start !== 'object') continue;
      this.runnerStarts.set(e[0], { owner: e[1].owner, start: { ...e[1].start }, until: Number(e[1].until) });
    }
  }

  /**
   * The session somebody asked for when they asked for the machine, started on
   * that machine's first health frame — the first moment the fleet knows the
   * box is up and answering.
   *
   * Taken out of the map BEFORE the start is sent, so a second frame arriving
   * while the first start is still waiting on Remote Control cannot start a
   * second session. Started AS THE OWNER, placed by name: an ephemeral host
   * takes work only from its owner and only when named, and both are true
   * here. Not awaited by the health path — a start can take a minute and the
   * health frame should not wait for it. The session announces itself the way
   * every session does (its Remote Control link is a notification); a start
   * that fails is recorded, so it is not silence.
   *
   * @param {string} hostId
   */
  async #startOnRunner(hostId) {
    const pending = this.runnerStarts.get(hostId);
    if (!pending) return;
    this.runnerStarts.delete(hostId);
    this.onStateChanged?.();
    if (pending.until <= this.now()) return;
    const reply = await this.dispatch({
      verb: 'start',
      params: pending.start,
      actor: pending.owner,
      preferHost: hostId,
      requester: { email: pending.owner, admin: false },
    }).catch((e) => ({ ok: false, text: /** @type {Error} */ (e).message }));
    // NOT PLACEABLE YET IS NOT A FAILED START. A machine's first health frame
    // can arrive before it can take work: a runner still fetching its owner's
    // Claude login reports `unknown`, which the scheduler does not place on,
    // and the start was taken out of the map above and lost — the machine
    // came up and the session asked for with it never did. Held again, until
    // its deadline, for the next frame.
    const notYet = reply?.ok === false && ['host_unavailable', 'no_hosts'].includes(String(reply?.error?.code || ''));
    if (notYet && this.registry.hosts.has(hostId) && pending.until > this.now()) {
      this.runnerStarts.set(hostId, pending);
      this.onStateChanged?.();
      return;
    }
    this.record({
      hostId,
      event: reply?.ok === false ? 'runner.start-failed' : 'runner.started',
      actor: pending.owner,
      text: reply?.ok === false
        ? `the session ${pending.owner} asked for could not start on ${hostId}: ${reply?.text || 'no reason given'}`
        : `started the session ${pending.owner} asked for on ${hostId}`,
    });
  }

  /**
   * Whether the box's own named secrets may answer this session, written onto
   * a `start` or `resume` once the box is chosen: `yes` when the person the
   * session belongs to administers it (hosts.js administers), `no` otherwise.
   *
   * DECIDED HERE because this is where the knowledge is. The hub knows whose
   * session it serves and which secret it was granted, and sees an actor with
   * no role; only the coordinator knows who administers a box. So the
   * decision travels as a flag the hub keeps on the record and consults on
   * every `fleet-secret` request (src/core/secret-store.js), which is also
   * what lets a rotation on the box reach a running session and the flag
   * stay put. A coordinator refusal of every member's `secret` start would
   * have been simpler and would have taken their own vault secrets with it.
   *
   * THE SESSION'S OWNER, not whoever pressed resume: an admin resuming a
   * member's session must not open the box's secrets to it. A start's owner
   * is its starter. The owner of an unattributed session is nobody the fleet
   * knows, which the hub treats as somebody on the box (and the flag is then
   * not consulted).
   *
   * @param {any} spec @param {any} host  the registry entry placement chose
   */
  #boxSecrets(spec, host) {
    const requester = spec.requester ?? null;
    let owner = requester;
    if (spec.verb === 'resume') {
      const claim = this.registry.findSessions(String(spec.params?.name || '')).find((c) => c.host?.hostId === host?.hostId);
      const email = emailOf(claim?.createdBy);
      if (email && email !== emailOf(requester?.email)) owner = { email, admin: this.#isOperator(email) };
    }
    return { ...spec, params: { ...spec.params, boxSecrets: administers(host, owner) ? 'yes' : 'no' } };
  }

  /**
   * A box too old to carry somebody's own runner repository, refused here
   * rather than sent. `buildIntent` drops a param newer than the host speaks,
   * which is right for an optional capability and wrong for this one: the
   * dispatch would go to the FLEET's repository instead, starting a machine
   * somewhere the person did not choose, and the reply would say it worked.
   *
   * @param {any} host @param {any} spec
   * @returns {{ ok: false, error: { code: string }, text: string }|null}
   */
  #cannotCarry(host, spec) {
    // A MESSAGE (v34), which an older box would answer `unknown_verb` to, or
    // which could not be built for it at all (its `text` is required and
    // newer than the box, intents.js buildIntent): said here as which
    // machine, what it needs, and what still works meanwhile.
    if (spec.verb === 'send') {
      const speaks = Number(host?.health?.protocol);
      if (Number.isInteger(speaks) && speaks >= SEND_PROTOCOL) return null;
      return {
        ok: false,
        error: { code: 'host_outdated' },
        text:
          `${host?.hostId} is too old to be sent a message \u2014 it speaks protocol ` +
          `${Number.isInteger(speaks) ? speaks : 'an older version'}, and this needs ${SEND_PROTOCOL}. Update it; until then ` +
          `"${String(spec.params?.name ?? '').slice(0, 40)}" is typed to through its Remote Control link. Nothing was sent.`,
      };
    }
    // A TREE (v26). Dropped, `tree` would start a session that can start
    // nothing, and a child's grant would be read without its `spawn` and
    // called badly signed (C6). Placement already keeps both away from such a
    // box (#spawnable); this is the same rule for every path a start takes.
    if (spec.verb === 'start' && (spec.params?.tree !== undefined || spec.spawnGrant)) {
      const speaks = Number(host?.health?.protocol);
      if (!(Number.isInteger(speaks) && speaks >= SPAWN_PROTOCOL)) return spawnTooOld(host);
    }
    // WHAT CHILDREN RUN ON THERE, which such a box would drop and answer ok
    // having changed nothing (C17). Before the `boxengines` rule below, which
    // lets any box that speaks 25 through.
    if (spec.verb === 'boxengines' && spec.params?.spawnEngines !== undefined) {
      const speaks = Number(host?.health?.protocol);
      if (!(Number.isInteger(speaks) && speaks >= SPAWN_PROTOCOL)) {
        return {
          ok: false,
          error: { code: 'host_outdated' },
          text:
            `${host?.hostId} is too old to set what sessions started by sessions run on there — it speaks protocol ` +
            `${Number.isInteger(speaks) ? speaks : 'an older version'}, and this needs ${SPAWN_PROTOCOL}. Update it.`,
        };
      }
    }
    // AS A MEMBER, first, because this is the one that must never be dropped:
    // a box older than 19 would lose `member` (buildIntent) and run the
    // session as the person who asked, on their sign-ins, and say it started.
    if (spec.verb === 'start' && spec.params?.member) {
      const speaks = Number(host?.health?.protocol);
      if (!(Number.isInteger(speaks) && speaks >= MEMBER_PROTOCOL)) {
        return {
          ok: false,
          error: { code: 'host_outdated' },
          text:
            `${host?.hostId} is too old to run a session as a member — it speaks protocol ` +
            `${Number.isInteger(speaks) ? speaks : 'an older version'}, and this needs ${MEMBER_PROTOCOL}. It would run on your own sign-ins and not ` +
            `${spec.params.memberName || spec.params.member}’s. Update it, or pick another machine.`,
        };
      }
    }
    // ON A TASK. A box older than 20 would lose `taskId` and run the session
    // as work for no task: no result would come back and the lock would end
    // with nothing.
    if (spec.verb === 'start' && spec.params?.taskId) {
      const speaks = Number(host?.health?.protocol);
      if (!(Number.isInteger(speaks) && speaks >= TASK_PROTOCOL)) {
        return {
          ok: false,
          error: { code: 'host_outdated' },
          text:
            `${host?.hostId} is too old to run a session on a task — it speaks protocol ` +
            `${Number.isInteger(speaks) ? speaks : 'an older version'}, and this needs ${TASK_PROTOCOL}. It would never say which task the ` +
            `session was for, or send its result back. Update it, or pick another machine.`,
        };
      }
    }
    // A CHECKPOINT SETTING (v35). Dropped (buildIntent leaves out what is
    // newer than the box), the session would start and never push, with the
    // reply saying it started and the phone saying checkpoints are on (C-5);
    // and the box checks the person's signature over the params it was sent,
    // which would no longer be the ones they signed. So a box that cannot
    // take one is refused by name, and so is one that has not said it can.
    if (spec.verb === 'start' && (spec.params?.checkpointBranch !== undefined || spec.params?.checkpointEvery !== undefined || spec.params?.checkpointPublic !== undefined)) {
      const speaks = Number(host?.health?.protocol);
      if (!(Number.isInteger(speaks) && speaks >= CHECKPOINT_PROTOCOL)) {
        return {
          ok: false,
          error: { code: 'host_outdated' },
          text:
            `${host?.hostId} is too old to push checkpoints — it speaks protocol ` +
            `${Number.isInteger(speaks) ? speaks : 'an older version'}, and this needs ${CHECKPOINT_PROTOCOL}. It would start the ` +
            'session and never push its work. Update it, pick another machine, or start without a checkpoint.',
        };
      }
      const can = checkpointHost(host?.health);
      if (can.checkpoints !== true) {
        const why = can.checkpointsWhy ? CHECKPOINT_HOST_WHY[/** @type {keyof typeof CHECKPOINT_HOST_WHY} */ (can.checkpointsWhy)] : null;
        return {
          ok: false,
          error: { code: 'no_checkpoints' },
          text: can.checkpoints === false
            ? `${host?.hostId} cannot push checkpoints${why ? `: ${why}` : '.'} Pick another machine, or start without a checkpoint. Nothing was started.`
            : `${host?.hostId} has not said whether it can push checkpoints, so nothing was started there with one. Pick another machine, or start without a checkpoint.`,
        };
      }
    }
    // A PERSON'S OWN ENGINES (v25). Dropped, the list would leave the
    // session on Claude Code whatever the person named, and the reply would
    // say it started; and the box checks the person's signature over the
    // params it was sent, which would no longer be the ones they signed.
    if (spec.verb === 'start' && spec.params?.engines !== undefined) {
      const speaks = Number(host?.health?.protocol);
      if (!(Number.isInteger(speaks) && speaks >= OWN_ENGINES_PROTOCOL)) {
        return {
          ok: false,
          error: { code: 'host_outdated' },
          text:
            `${host?.hostId} is too old to run engines of your own — it speaks protocol ` +
            `${Number.isInteger(speaks) ? speaks : 'an older version'}, and this needs ${OWN_ENGINES_PROTOCOL}. It would run the session on ` +
            `Claude Code whatever you named. Update it, or pick another machine.`,
        };
      }
    }
    // AN ENGINE OF ONE'S OWN SIGNED IN, with no member named, which such a
    // box refuses as a request missing its `member`.
    if (spec.verb === 'enginesignin' && spec.params?.member === undefined) {
      const speaks = Number(host?.health?.protocol);
      if (!(Number.isInteger(speaks) && speaks >= OWN_ENGINES_PROTOCOL)) {
        return {
          ok: false,
          error: { code: 'host_outdated' },
          text:
            `${host?.hostId} is too old to sign in an engine of your own. It speaks protocol ` +
            `${Number.isInteger(speaks) ? speaks : 'an older version'}, and this needs ${OWN_ENGINES_PROTOCOL}. ` +
            `Update fleetwright on ${host?.hostId}, or pick another machine.`,
        };
      }
    }
    // THE IMAGES WITH ENGINES IN THEM, which such a box refuses as a value
    // its `sandbox` does not know, and the engines a box turns off, a verb
    // it has never heard of.
    if ((spec.verb === 'sandbox' && (spec.params?.to === 'engines' || spec.params?.to === 'browser-engines')) || spec.verb === 'boxengines') {
      const speaks = Number(host?.health?.protocol);
      if (Number.isInteger(speaks) && speaks >= OWN_ENGINES_PROTOCOL) return null;
      return {
        ok: false,
        error: { code: 'host_outdated' },
        text:
          `${host?.hostId} is too old to ${spec.verb === 'sandbox' ? 'run the image with engines' : 'turn engines off'}. It speaks protocol ` +
          `${Number.isInteger(speaks) ? speaks : 'an older version'}, and this needs ${OWN_ENGINES_PROTOCOL}. ` +
          `Update fleetwright on ${host?.hostId} first.`,
      };
    }
    // SIGNING AN ENGINE IN, which an older box would answer `unknown_verb`
    // to: true, and said here as which machine and what to do about it. All
    // four of its parameters are newer than such a box, so nothing of it
    // could be built for one either (intents.js, buildIntent).
    if (spec.verb === 'enginesignin') {
      const speaks = Number(host?.health?.protocol);
      if (Number.isInteger(speaks) && speaks >= ENGINE_SIGNIN_PROTOCOL) return null;
      return {
        ok: false,
        error: { code: 'host_outdated' },
        text:
          `${host?.hostId} is too old to sign an engine in. It speaks protocol ` +
          `${Number.isInteger(speaks) ? speaks : 'an older version'}, and this needs ${ENGINE_SIGNIN_PROTOCOL}. ` +
          `Update fleetwright on ${host?.hostId}, or pick another machine.`,
      };
    }
    // ENDING A RUNNER, which an older box would answer `unknown_verb` to:
    // said here as which machine and what to do about it, before anything is
    // sent, the way an engine sign-in is.
    if (spec.verb === 'endrunner') {
      const speaks = Number(host?.health?.protocol);
      if (Number.isInteger(speaks) && speaks >= END_RUNNER_PROTOCOL) return null;
      return {
        ok: false,
        error: { code: 'host_outdated' },
        text:
          `${host?.hostId} is too old to end a runner. It speaks protocol ` +
          `${Number.isInteger(speaks) ? speaks : 'an older version'}, and this needs ${END_RUNNER_PROTOCOL}. ` +
          `Update fleetwright on ${host?.hostId}, or name another machine with your GitHub connection.`,
      };
    }
    // HELD-BACK PACKAGES, which dropped is the failure this refusal exists to
    // stop: buildIntent leaves `held` out for a box older than 24, the box
    // reads a bare `upgrade` as "what is waiting", and the person who
    // confirmed an upgrade is answered with a list and nothing upgraded.
    if (spec.verb === 'upgrade' && spec.params?.held) {
      const speaks = Number(host?.health?.protocol);
      if (Number.isInteger(speaks) && speaks >= HELD_UPGRADE_PROTOCOL) return null;
      return {
        ok: false,
        error: { code: 'host_outdated' },
        text:
          `${host?.hostId} is too old to upgrade held-back packages. It speaks protocol ` +
          `${Number.isInteger(speaks) ? speaks : 'an older version'}, and this needs ${HELD_UPGRADE_PROTOCOL}. ` +
          `Update fleetwright on ${host?.hostId} first.`,
      };
    }
    // A RELAY, which dropped would answer for the machine's own network, or
    // begin a job that has no way to Xen Orchestra.
    if ((spec.verb === 'xoprobe' || spec.verb === 'xosetup') && spec.params?.relay) {
      const speaks = Number(host?.health?.protocol);
      if (Number.isInteger(speaks) && speaks >= RELAY_PROTOCOL) return null;
      return {
        ok: false,
        error: { code: 'host_outdated' },
        text:
          `${host?.hostId} is too old to work through a phone — it speaks protocol ` +
          `${Number.isInteger(speaks) ? speaks : 'an older version'}, and this needs ${RELAY_PROTOCOL}. Update it and ask again.`,
      };
    }
    // A POOL'S PAGE, which an older box would answer `unknown_verb` to: true,
    // and said as which box and what it needs, the way the others are.
    if (spec.verb === 'xolook' || spec.verb === 'xoact') {
      const speaks = Number(host?.health?.protocol);
      if (Number.isInteger(speaks) && speaks >= POOL_PAGE_PROTOCOL) return null;
      return {
        ok: false,
        error: { code: 'host_outdated' },
        text:
          `${host?.hostId} is too old to show a pool\u2019s page from away \u2014 it speaks protocol ` +
          `${Number.isInteger(speaks) ? speaks : 'an older version'}, and this needs ${POOL_PAGE_PROTOCOL}. Update it and ask again.`,
      };
    }
    // A SECRET FOR SOMEBODY WHO DOES NOT ADMINISTER THE BOX, on a box too old
    // to be told so: it would answer the session from the secrets its
    // operator keeps there before the person's own vault, which is the leak
    // `boxSecrets` exists to close. Dropping the flag is not an option either
    // way round, so the start is refused and says what would let it through.
    // Without a `secret` nothing is granted and the start goes ahead.
    if (spec.verb === 'start' && spec.params?.secret && spec.params?.boxSecrets === 'no') {
      const speaks = Number(host?.health?.protocol);
      if (!(Number.isInteger(speaks) && speaks >= BOX_SECRETS_PROTOCOL)) {
        return {
          ok: false,
          error: { code: 'host_outdated' },
          text:
            `${host?.hostId} is too old to keep the secrets its operator placed on it apart from yours \u2014 it ` +
            `speaks protocol ${Number.isInteger(speaks) ? speaks : 'an older version'}, and this needs ` +
            `${BOX_SECRETS_PROTOCOL}. Start without a secret, or ask whoever runs it to update it.`,
        };
      }
    }
    // A WHOLE CLAUDE SIGN-IN, which dropped is a setup-token: an older box
    // is not handed `kind` and makes the token it always made, which cannot
    // open Remote Control, and which such a box took off its pane cut short
    // at the terminal's width (login.js, setupTokenFrom), so Claude refused
    // it with a 401 at the minter. Asked for by name, on a phone, and found
    // there as a refusal that said nothing about the machine. Refused here,
    // before any sign-in page is opened, saying which machine and what it
    // needs.
    if (spec.verb === 'setuptoken' && spec.params?.kind === 'login') {
      const speaks = Number(host?.health?.protocol);
      if (Number.isInteger(speaks) && speaks >= VAULT_SIGNIN_PROTOCOL) return null;
      return {
        ok: false,
        error: { code: 'host_outdated' },
        text:
          `${host?.hostId} is too old to make a whole Claude sign-in, which Remote Control needs \u2014 it speaks protocol ` +
          `${Number.isInteger(speaks) ? speaks : 'an older version'}, and this needs ${VAULT_SIGNIN_PROTOCOL}. Update it, or make the sign-in on another machine.`,
      };
    }
    // A TASK, for the same reason: dropped, the session starts idle — the thing
    // `task` exists to end — and the reply says it started.
    if (spec.verb === 'start' && typeof spec.params?.task === 'string' && spec.params.task) {
      const speaks = Number(host?.health?.protocol);
      if (Number.isInteger(speaks) && speaks >= 7) return null;
      return {
        ok: false,
        error: { code: 'host_outdated' },
        text:
          `${host?.hostId} is too old to be handed a task — it speaks protocol ` +
          `${Number.isInteger(speaks) ? speaks : 'an older version'}, and this needs 7. Update it, or start the ` +
          'session there with a profile.',
      };
    }
    if ((spec.verb === 'provision' && (spec.params?.platform === 'vm' || spec.params?.platform === 'lab')) || spec.verb === 'vmctl') {
      const speaks = Number(host?.health?.protocol);
      // A LAB is asked only of a box that reported one, which speaks 10 at
      // least; one older than that would refuse `lab` as a platform anyway.
      const needs = spec.params?.group || spec.params?.platform === 'lab' ? 10 : spec.verb === 'vmctl' || spec.params?.network ? 9 : 8;
      if (Number.isInteger(speaks) && speaks >= needs) return null;
      return {
        ok: false,
        error: { code: 'host_outdated' },
        text:
          `${host?.hostId} is too old to ${spec.verb === 'vmctl' ? 'work' : 'make'} a machine on your hypervisor ${spec.params?.group ? 'in a group ' : spec.params?.network ? 'on a network of your choosing ' : ''}— it speaks protocol ` +
          `${Number.isInteger(speaks) ? speaks : 'an older version'}, and this needs ${needs}. Update it and ask again.`,
      };
    }
    if (spec.verb !== 'provision' || (!spec.params?.repo && !spec.params?.image)) return null;
    const speaks = Number(host?.health?.protocol);
    // A CHOSEN IMAGE IS NOT DROPPED. buildIntent would leave `image` out for
    // a host older than 16, and that host would start the workflow's default:
    // a machine on an image the person did not choose, reported as started.
    const needs = spec.params?.image ? 16 : 6;
    if (Number.isInteger(speaks) && speaks >= needs) return null;
    return {
      ok: false,
      error: { code: 'host_outdated' },
      text:
        `${host?.hostId} is too old to start a machine ${spec.params?.image ? `on the image you chose (${spec.params.image})` : 'from your own runner repository'} — it speaks protocol ` +
        `${Number.isInteger(speaks) ? speaks : 'an older version'}, and this needs ${needs}. Update it and ask again.`,
    };
  }

  /**
   * `provision` or `runnerrepo`, tried on each permanent box until one can
   * answer for this person. See the refusal branch in dispatch for why.
   *
   * In hostId order, so the same fleet asks in the same order every time and a
   * person who connected GitHub on one box gets the same box every time.
   * Sequential rather than all at once: a dispatch starts a machine, and two
   * boxes answering the same request would start two.
   *
   * @param {any} spec
   */
  async #askEachBox(spec) {
    // ONLY BOXES THAT MAY ACT FOR THIS PERSON. Every permanent box was asked,
    // so a box another member enrolled with their own pin, named to sort
    // first or reached after a box that said "not connected", answered a
    // member's check for them and was handed their runner ticket. The
    // scheduler applies the same rule when there is one box to ask.
    const whose = spec.requester?.email ?? null;
    const boxes = this.registry
      .reachable()
      .filter((h) => !h.ephemeral && mayActFor(h, whose))
      .sort((a, b) => a.hostId.localeCompare(b.hostId));
    /** @type {string[]} */
    const skipped = [];
    let askedAny = false;
    for (const host of boxes) {
      if (this.#cannotCarry(host, spec)) {
        skipped.push(`${host.hostId} (needs updating)`);
        continue;
      }
      askedAny = true;
      let answer;
      try {
        answer = explainUnknownVerb(await this.send(host, spec), host);
      } catch (e) {
        skipped.push(`${host.hostId} (${/** @type {Error} */ (e).message})`);
        continue;
      }
      if (answer?.ok === false && (answer.needsConnection || answer.needsMinter || answer.error?.code === 'unknown_verb')) {
        skipped.push(
          `${host.hostId} (${answer.needsConnection ? 'GitHub not connected for you' : answer.needsMinter ? 'holds no GitHub App key' : 'needs updating'})`,
        );
        continue;
      }
      return { ...answer, hostId: host.hostId };
    }
    // NOT ASKED IS NOT "NOT CONNECTED", for ending a runner: when every box
    // was too old to be sent it, none was asked about GitHub, and telling the
    // person to connect it would send them to fix the wrong thing (C-5).
    if (spec.verb === 'endrunner' && !askedAny) {
      return {
        ok: false,
        error: { code: 'host_outdated' },
        text:
          `None of the permanent boxes that could ask GitHub for you is new enough to end a runner: ${skipped.join(', ')}. ` +
          `It needs protocol ${END_RUNNER_PROTOCOL}. Update one and ask again; until then the runner ends when its minutes run out.`,
      };
    }
    if (spec.verb === 'mint') {
      // SAID AS WHICH HALF IS MISSING, because they are fixed by different
      // people: the key is an operator's, on one box; the connection is the
      // person's, from the app.
      return {
        ok: false,
        error: { code: 'no_minter' },
        text:
          `No permanent box could mint a repository token for you: ${skipped.join(', ') || 'none is connected'}. ` +
          'It takes a box that holds the fleet\u2019s GitHub App key and has your GitHub connection.',
      };
    }
    return {
      ok: false,
      error: { code: 'not_connected' },
      needsConnection: 'github',
      text:
        `None of the permanent boxes could ask GitHub for you: ${skipped.join(', ')}. ` +
        (spec.verb === 'linkrepo'
          ? 'Connect GitHub in the app — the repository is checked with your own connection — and ask again.'
          : spec.verb === 'endrunner'
            ? 'Connect GitHub in the app, or update a box that has it: it is your own connection that cancels the run. Until then the runner ends when its minutes run out.'
            : 'Connect GitHub in the app — it is your own connection that starts the machine — and ask again.'),
    };
  }


  /**
   * A dispatch ticket for a runner this person asked for, and the repository
   * it will run in — the part of `provision` that does not need a box.
   *
   * Shared by the two ways a runner is started: a permanent box dispatching
   * the workflow with the person's GitHub connection (`provision`), and the
   * person's own device dispatching it with its own (`prepareRunnerDispatch`).
   * Either way the coordinator decides the repository and mints the ticket;
   * what differs is only whose hands carry it to GitHub.
   *
   * @param {{ email?: string|null }|null|undefined} requester
   * @param {string} platform
   * @param {any} startAfter  a session to start when it joins, `start`'s rules
   * @param {string|null} actor
   * @param {unknown} [image]  the GitHub image asked for, already checked against the platform
   * @returns {Promise<{ ok: true, ticket: string, repository: string, own: string|null }
   *   | { ok: false, error: { code: string }, text: string }>}
   */
  async #mintRunnerTicket(requester, platform, startAfter, actor, image = null) {
    const owner = String(requester?.email || '').toLowerCase();
    if (!owner) {
      return {
        ok: false,
        error: { code: 'not_signed_in' },
        text:
          'A runner belongs to the person who asked for it, so this needs a signed-in identity. ' +
          'Sign in on a device and use its credential rather than the fleet-wide admin token.',
      };
    }
    // WHOSE REPOSITORY: the person's own when they set one, the fleet's
    // otherwise. Decided here and never taken from the caller — whatever
    // arrived in `repo` is replaced or removed below.
    const own = this.runnerRepos.get(owner);
    const repository = own || this.runnerRepo;
    if (!repository) {
      return {
        ok: false,
        error: { code: 'not_configured' },
        text:
          'There is nowhere to start a machine from yet. Set your own runner repository in the app — a ' +
          'public repository with the Fleetwright GitHub App installed and the runner workflows in it — or ' +
          'an operator sets FLEETWRIGHT_RUNNER_REPO for the whole fleet. See docs/runner-central.md.',
      };
    }
    // A LARGER MACHINE ONLY WHERE WHOEVER PAYS FOR IT SAID SO. GitHub bills
    // its larger runners by the minute to the repository's owner whatever the
    // plan, so an agent choosing one, or a slip on a start sheet, is money:
    // refused here, before a ticket exists, for both ways a runner starts.
    if (isLargerRunnerImage(image) && !(own ? this.runnerRepos.allowsLarge(owner) : this.runnerLarge)) {
      const standard = String(image).replace(/-x?large$/, '');
      return {
        ok: false,
        error: { code: 'larger_off' },
        text: own
          ? `${image} is one of GitHub\u2019s larger machines, billed by the minute to ${repository}\u2019s owner, and you have not allowed those. ` +
            `Turn on Allow larger machines under You \u2192 Temporary machines, or choose ${standard}. Nothing was started.`
          : `${image} is one of GitHub\u2019s larger machines, billed by the minute to ${repository}\u2019s owner, which is this fleet, and its operator has not allowed those (FLEETWRIGHT_RUNNER_LARGE). ` +
            `Choose ${standard}, or start machines from a runner repository of your own and allow them there. Nothing was started.`,
      };
    }
    // A SESSION TO START WHEN IT JOINS, if the caller asked for one. Beside
    // the params like `host`, never inside them — the host dispatching the
    // run has nothing to do with it — and checked against `start`'s own rules
    // so a runner is never handed a session request the protocol would
    // refuse. A task, and title, brief and mode: a runner is minutes old and
    // holds no task profiles or secrets to name, so the words are how it is
    // given its job.
    /** @type {HeldStart|null} */
    let start = null;
    if (startAfter && typeof startAfter === 'object') {
      const wanted = heldStartOf(startAfter);
      const checked = checkParams('start', wanted);
      if (checked.ok === false) return { ok: false, error: { code: 'bad_params' }, text: checked.error };
      const wrong = heldStartProblem(checked.params, String(platform));
      if (wrong) return { ok: false, error: { code: 'bad_params' }, text: wrong };
      start = /** @type {any} */ (checked.params);
    }
    const ticket = await this.runnerTickets.mint({
      owner,
      platform,
      repository,
      start,
    });
    if (!ticket) return { ok: false, error: { code: 'tickets_full' }, text: TICKETS_FULL };
    // Persisted before the dispatch leaves, not after it succeeds: a ticket
    // that is spent by a job but was never written down is an unattributed
    // host, and the window between minting and enrolment is minutes long —
    // long enough to contain a restart, which is precisely the case this
    // exists for.
    this.onStateChanged?.();
    this.record({
      event: 'runner.requested',
      actor,
      // Never the ticket. It is single-use and short-lived and it is still a
      // value that attributes a machine to a person, and the event ring is
      // read by every device this fleet has issued a credential to.
      text: `${owner} asked for a ${platform} runner from ${repository}`,
    });
    return { ok: true, ticket: ticket.token, repository, own: own || null };
  }

  /**
   * Everything a person's own device needs to start a runner itself.
   *
   * THE WAY TO START A RUNNER WITH NO PERMANENT BOX. `provision` hands the
   * dispatch to a box because a box held the person's GitHub connection; a
   * phone that has signed in to GitHub, or a computer with `gh`, holds one of
   * its own. So this mints the same ticket and remembers the same held
   * session, and instead of sending them to a box it gives the caller what to
   * send to GitHub: the repository, the workflow file, and the inputs. The run
   * is then started by the person themselves, which is what makes everything
   * after it work — GitHub's job token names them, and the minter gives their
   * runner their repository tokens and their Claude login.
   *
   * What this hands out is what the box was handed: a single-use ticket for a
   * dispatch only this person can make, into a repository the coordinator
   * chose. Nothing here is a GitHub credential.
   *
   * @param {{ email?: string|null }|null} requester
   * @param {{ platform?: unknown, minutes?: unknown, image?: unknown, start?: unknown }|null} body
   * @param {string} origin  this coordinator's own, which the runner enrols with
   * @returns {Promise<Record<string, any>>}
   */
  async prepareRunnerDispatch(requester, body, origin) {
    /** @type {Record<string, unknown>} */
    const wanted = { platform: body?.platform };
    if (body?.minutes !== undefined && body?.minutes !== null) wanted.minutes = body.minutes;
    if (body?.image !== undefined && body?.image !== null && body?.image !== '') wanted.image = body.image;
    const shaped = checkParams('provision', wanted);
    if (shaped.ok === false) return { ok: false, error: { code: 'bad_params' }, text: shaped.error };
    const imageProblem = runnerImageProblem(shaped.params.platform, shaped.params.image);
    if (imageProblem) return { ok: false, error: { code: 'bad_params' }, text: imageProblem };
    if (!Object.hasOwn(RUNNER_WORKFLOWS, String(shaped.params.platform))) {
      return {
        ok: false,
        error: { code: 'bad_params' },
        text: 'A machine from your hypervisor is not started from GitHub. Ask the fleet for it with provision instead.',
      };
    }
    const platform = /** @type {keyof typeof RUNNER_WORKFLOWS} */ (String(shaped.params.platform));
    const minted = await this.#mintRunnerTicket(requester, platform, body?.start, requester?.email ? `app:${requester.email}` : null, shaped.params.image ?? null);
    if (minted.ok === false) return minted;
    const minutes = String(shaped.params.minutes ?? DEFAULT_RUNNER_MINUTES);
    return {
      ok: true,
      repo: minted.repository,
      workflow: RUNNER_WORKFLOWS[platform],
      inputs: { minutes, ticket: minted.ticket, coordinator: origin, ...(shaped.params.image ? { image: String(shaped.params.image) } : {}) },
      text:
        `Start it by dispatching ${RUNNER_WORKFLOWS[platform]} in ${minted.repository} with your own GitHub sign-in. ` +
        'The ticket is good once, for forty-five minutes.',
    };
  }

  /**
   * Which Actions run a runner is, for the person whose runner it is: the
   * part of `endrunner` that does not need a box, shared by the verb and by
   * `prepareRunnerCancel` as `#mintRunnerTicket` is shared by the two ways a
   * runner starts.
   *
   * ITS OWNER ONLY, admins included. A runner bills the person who asked for
   * it and runs their sessions; ending somebody else's is ending their work,
   * which an admin does by removing the host, not by spending their own
   * GitHub connection on another person's run (which GitHub would refuse
   * anyway, unless the admin could reach that repository).
   *
   * THE SAME REFUSAL for somebody else's runner, a name that is not a runner
   * and one that has gone (NO_SUCH_RUNNER), so this is not an oracle for
   * which runners exist.
   *
   * WHICH RUN, from the enrolment: the repository GitHub's job token named
   * (`enrolledBy`, `actions:owner/repo`) and the run id it named (`runId`),
   * never parsed back out of the runner's name.
   *
   * @param {{ email?: string|null }|null|undefined} requester
   * @param {string} runner
   * @returns {{ ok: true, owner: string, runner: string, repo: string, run: string }
   *   | { ok: false, error: { code: string }, text: string }}
   */
  #runnerToEnd(requester, runner) {
    const owner = String(requester?.email || '').toLowerCase();
    if (!owner) {
      return {
        ok: false,
        error: { code: 'not_signed_in' },
        text:
          'A runner is ended by the person it belongs to, so this needs a signed-in identity. ' +
          'Sign in on a device and use its credential rather than the fleet-wide admin token.',
      };
    }
    const name = String(runner || '');
    const enrolled = this.hostIds?.get(name);
    const by = String(enrolled?.enrolledBy || '');
    if (
      !enrolled || enrolled.revokedAt || !enrolled.ephemeral || !by.startsWith('actions:') ||
      String(enrolled.owner || '').toLowerCase() !== owner
    ) {
      return { ok: false, error: { code: 'unknown_host' }, text: NO_SUCH_RUNNER(name) };
    }
    const repo = by.slice('actions:'.length);
    const run = typeof enrolled.runId === 'string' ? enrolled.runId : '';
    // THEIRS, AND NOT ENDABLE FROM HERE: a runner that joined before the
    // fleet kept the run it is. Said only to its owner, so it tells nobody
    // anything about a runner that is not theirs.
    if (!REPO_RE.test(repo) || !/^\d{1,20}$/.test(run)) {
      return {
        ok: false,
        error: { code: 'no_run' },
        text:
          `${name} joined before the fleet kept which Actions run it is, so it cannot be ended from here. ` +
          `Cancel its run on github.com in ${REPO_RE.test(repo) ? repo : 'its runner repository'}, or it ends by itself when its minutes run out.`,
      };
    }
    return { ok: true, owner, runner: name, repo, run };
  }

  /**
   * Everything a person's own device needs to end a runner of theirs itself:
   * which run to cancel, for a phone or a computer holding its own GitHub
   * sign-in, the way `prepareRunnerDispatch` gives one what to dispatch.
   *
   * Nothing in the answer is a credential. The repository and the run are
   * what anybody who can read a public runner repository's Actions page can
   * already see; what this adds is that the coordinator says which one is
   * the person's runner, and only to them.
   *
   * @param {{ email?: string|null }|null} requester
   * @param {{ runner?: unknown }|null} body
   * @returns {Promise<Record<string, any>>}
   */
  async prepareRunnerCancel(requester, body) {
    const shaped = checkParams('endrunner', { runner: body?.runner });
    if (shaped.ok === false) return { ok: false, error: { code: 'bad_params' }, text: shaped.error };
    // RECORDED AS THE VERB IS, before the answer, refused or not, and with
    // the same kind (`intent`, verb `endrunner`), which both phones already
    // label: who asked, and which runner.
    if (requester?.email) {
      this.record({
        event: 'intent',
        verb: 'endrunner',
        actor: requester.email,
        text: `${requester.email} asked for endrunner ${shaped.params.runner} from their own device`,
      });
    }
    const found = this.#runnerToEnd(requester, String(shaped.params.runner));
    if (found.ok === false) return found;
    return {
      ok: true,
      runner: found.runner,
      repo: found.repo,
      run: found.run,
      text:
        `End it by cancelling run ${found.run} in ${found.repo} with your own GitHub sign-in. ` +
        `${found.runner} goes within about a minute of the run ending, and every session on it goes with it.`,
    };
  }

  /**
   * Is a host connected that has not reported yet, recently enough that its
   * first report is on its way? Older than the wait, it is a host that is not
   * going to report, and the registry already says so in its own words.
   */
  #awaitingFirstHealth() {
    const now = this.now();
    return this.registry.list().some(
      (h) => h.connected && h.state === 'unknown' && now - h.connectedAt < this.firstHealthWaitMs,
    );
  }

  /**
   * Until some host has reported or the wait runs out, whichever is first. A
   * poll rather than a hook into recordHealth: it runs only in the seconds after
   * a restart, and a quarter of a second is shorter than anyone notices.
   */
  async #firstHealth() {
    const deadline = this.now() + this.firstHealthWaitMs;
    while (this.#awaitingFirstHealth() && this.now() < deadline) {
      await new Promise((resolve) => this.setTimer(() => resolve(undefined), 250));
      if (this.registry.list().some((h) => h.connected && h.state === 'healthy')) return;
    }
  }

  /**
   * A runner wants git credentials for one repository.
   *
   * What the coordinator adds is the one thing only it knows: WHOSE runner this
   * is, decided at enrolment. It turns the frame into a `mint` for that person's
   * permanent boxes and relays the answer back down the runner's socket. What
   * it relays is sealed to a key only the runner holds (src/fleet/seal.js), and
   * the job token it forwards names this exact request in its audience, so a
   * coordinator that changed the repository, the key or the person would be
   * refused by the box rather than trusted by it.
   *
   * Only an EPHEMERAL host with an OWNER may ask. A permanent box has the
   * person's own connection already and needs no minted token; a runner with no
   * owner has nobody to mint for.
   *
   * @param {string} hostId @param {any} msg
   */
  async #onRunnerMint(hostId, msg) {
    const host = this.registry.hosts.get(hostId);
    const id = typeof msg.id === 'string' && FRAME_ID_RE.test(msg.id) ? msg.id : null;
    if (!id) {
      this.log.warn(`coordinator: ${hostId} asked for a repository token without an id to answer on`);
      return;
    }
    /** @param {Record<string, unknown>} answer */
    const answer = (answer) => {
      try {
        host?.send?.({ v: PROTOCOL_VERSION, kind: 'minted', id, ...answer });
      } catch { /* the socket is going; the runner's wait runs out and says so */ }
    };
    if (!host?.ephemeral || !host.owner) {
      answer({ ok: false, error: { code: 'not_a_runner' }, text: 'Only a temporary machine with an owner is minted repository tokens.' });
      return;
    }
    const repo = String(msg.repo || '');
    const job = String(msg.job || '');
    const key = String(msg.key || '');
    if (!REPO_RE.test(repo) || !JWT_RE.test(job) || job.length > 8192 || !SEAL_KEY_RE.test(key)) {
      answer({ ok: false, error: { code: 'bad_params' }, text: 'That request for a repository token is not in the shape one takes.' });
      return;
    }
    const now = this.now();
    const recent = (this.mintAsks.get(hostId) || []).filter((t) => now - t < MINT_WINDOW_MS);
    if (recent.length >= MAX_MINTS_PER_WINDOW) {
      answer({
        ok: false,
        error: { code: 'too_many' },
        text: `${hostId} has asked for ${recent.length} repository tokens in ten minutes. A token lasts an hour; ask again later.`,
      });
      return;
    }
    recent.push(now);
    this.mintAsks.set(hostId, recent);

    // THE MINTING WORKER ONLY FOR A RUNNER WHOSE OWNER STARTED ITS JOB. It
    // mints for GitHub's actor, and only this knows whose runner it is. A
    // reusable runner token says whose and not who started it: with one
    // member's as a shared repository's secret, another member's Run workflow
    // enrolled as the first member's runner, and the Worker minted it the
    // second member's push for the first member's sessions. A TICKET is the
    // fleet's own dispatch, handed to its owner's GitHub sign-in or to a box
    // using their connection, so the account its job names is theirs — unless
    // somebody spent it from a run they started themselves, which lends that
    // person their own reach by their own act (runner-central.md). The job
    // token asking must still name the account recorded at enrolment, because
    // a session on a runner can read its job's token request and carry that
    // token to another runner's socket; read unverified, which is enough, as
    // the Worker verifies the same token and mints for the account in it.
    // Every other runner goes to a box as its owner, which mints only when the
    // job's actor is the GitHub account connected for them there (sidecar.js).
    const enrolled = this.hostIds?.get(hostId);
    const ownersJob = enrolled?.admittedBy === 'ticket' && Boolean(enrolled.actorId) && jobActorId(job) === enrolled.actorId;
    const notTheWorker = ownersJob
      ? null
      : enrolled?.admittedBy === 'ticket'
        ? 'the job token asking names a different GitHub account from the one that started this runner'
        : enrolled?.admittedBy === 'runner-token'
          ? 'this runner was admitted with a reusable runner token, which says whose runner it is but not who started its job, and the Worker mints for whoever started it'
          : 'nothing says the fleet dispatched this runner for its owner';

    // THE MINTING WORKER FIRST, when it may be asked, and a permanent box only
    // when it cannot answer — it holds no key, or it is not there. A refusal
    // from the Worker is final: it checked the request against GitHub, and
    // asking a box the same question would only look for a second opinion on
    // a no.
    /** @type {any} */
    let reply = null;
    if (this.minter && ownersJob) {
      reply = await this.minter.mint({ repo, job, key }).then(
        (r) => ({
          ok: r?.ok === true,
          text: typeof r?.text === 'string' ? r.text : '',
          ...(r?.ok === true ? { sealed: r.sealed, repo: r.repo, expiresAt: r.expiresAt, permissions: r.permissions } : {}),
          ...(r?.error?.code ? { error: { code: String(r.error.code) } } : {}),
          ...(r?.needsMinter ? { needsMinter: true } : {}),
          hostId: 'the minting Worker',
        }),
        (e) => ({ ok: false, needsMinter: true, text: `the minting Worker did not answer: ${/** @type {Error} */ (e).message}` }),
      );
    }
    if (!reply || (reply.ok === false && reply.needsMinter)) {
      reply = await this.#askEachBox({
        verb: 'mint',
        params: { repo, job, key },
        actor: host.owner,
        internal: true,
        requester: { email: host.owner, admin: false },
      });
      // FOR THE REPOSITORY ASKED FOR, as a check is (setRunnerRepo): a box's
      // answer naming another is not the token this runner asked for.
      if (reply?.ok && !sameRepo(reply.repo, repo)) {
        reply = { ok: false, error: { code: 'refused' }, text: `${reply.hostId} answered for ${reply.repo || 'no repository'}, not ${repo}.` };
      }
      // WHY THE WORKER WAS PASSED OVER, when it was there and no box could
      // stand in: "no box" alone sends an operator to install a key the
      // fleet already has.
      if (this.minter && notTheWorker && reply?.ok === false && reply.error?.code === 'no_minter') {
        reply = { ...reply, text: `The minting Worker was not asked, because ${notTheWorker}. ${reply.text}` };
      }
    }
    // RECORDED EITHER WAY, by repository and outcome — never the token, which
    // this process could not read if it wanted to. "Whose runner reached which
    // private repository, and which box let it" is the question an audit of
    // this feature asks, and the ring is where it is answered.
    this.record({
      hostId,
      event: reply?.ok ? 'runner.token' : 'runner.token-refused',
      actor: host.owner,
      verb: 'mint',
      text: reply?.ok
        ? `${host.owner}\u2019s runner ${hostId} was given a token for ${reply.repo || repo} by ${reply.hostId}`
        : `${host.owner}\u2019s runner ${hostId} was refused a token for ${repo}: ${reply?.text || 'no reason given'}`,
    });
    answer(
      reply?.ok
        ? { ok: true, sealed: reply.sealed, repo: reply.repo, expiresAt: reply.expiresAt, permissions: reply.permissions, text: reply.text }
        : { ok: false, error: reply?.error || { code: 'refused' }, text: reply?.text || 'No machine would make that token.' },
    );
  }

  /**
   * A runner wants its owner's Claude login.
   *
   * The same relay as #onRunnerMint, to the minting Worker's `claude` half and
   * nowhere else: there is no permanent box to fall back to, because no box
   * holds a person's deposited login. The coordinator adds whose runner this
   * is — for the record and for the reply, so the runner knows which person's
   * sessions the login is for — and carries back ciphertext it cannot open.
   * What decides the answer is the job token, checked by the minter against
   * GitHub, and not anything said here.
   *
   * WHOSE RUNNER GOES TO THE MINTER TOO, because the job's actor is not always
   * its owner: a runner admitted with one member's reusable runner token and
   * started by hand by another was handed the second member's login, for the
   * first member's sessions. The minter gives a login only to the runner of
   * the fleet account that deposited it (claude.js), which only this knows.
   *
   * A refusal is ordinary: most people will not have deposited one, and their
   * runner then uses its repository's API key, as every runner did before.
   *
   * @param {string} hostId @param {any} msg
   */
  async #onRunnerClaude(hostId, msg) {
    const host = this.registry.hosts.get(hostId);
    const id = typeof msg.id === 'string' && FRAME_ID_RE.test(msg.id) ? msg.id : null;
    if (!id) {
      this.log.warn(`coordinator: ${hostId} asked for a Claude login without an id to answer on`);
      return;
    }
    /** @param {Record<string, unknown>} answer */
    const answer = (answer) => {
      try {
        host?.send?.({ v: PROTOCOL_VERSION, kind: 'minted', id, ...answer });
      } catch { /* the socket is going; the runner's wait runs out and says so */ }
    };
    if (!host?.ephemeral || !host.owner) {
      answer({ ok: false, error: { code: 'not_a_runner' }, text: 'Only a temporary machine with an owner is given a Claude login.' });
      return;
    }
    const job = String(msg.job || '');
    const key = String(msg.key || '');
    // A MACHINE FROM A POOL has no job token to ask the minter with. Its
    // login comes from the box that made it (#vmClaude), and never from the
    // minter on this coordinator's word alone.
    if (String(this.hostIds.get(hostId)?.enrolledBy || '').startsWith('vm:') && !job) {
      await this.#vmClaude(hostId, host, key, answer);
      return;
    }
    if (!JWT_RE.test(job) || job.length > 8192 || !SEAL_KEY_RE.test(key)) {
      answer({ ok: false, error: { code: 'bad_params' }, text: 'That request for a Claude login is not in the shape one takes.' });
      return;
    }
    const now = this.now();
    const recent = (this.claudeAsks.get(hostId) || []).filter((t) => now - t < MINT_WINDOW_MS);
    if (recent.length >= MAX_CLAUDE_PER_WINDOW) {
      answer({ ok: false, error: { code: 'too_many' }, text: `${hostId} has asked for a Claude login ${recent.length} times in ten minutes.` });
      return;
    }
    recent.push(now);
    this.claudeAsks.set(hostId, recent);

    const reply = await this.#askMinterClaude('login', { job, key, owner: host.owner });
    this.record({
      hostId,
      event: reply.ok ? 'runner.claude' : 'runner.claude-refused',
      actor: host.owner,
      text: reply.ok
        ? `${host.owner}’s runner ${hostId} was given ${reply.login || 'their'} Claude login`
        : `${host.owner}’s runner ${hostId} runs on its repository’s API key: ${reply.text || 'no reason given'}`,
    });
    answer(
      reply.ok
        ? { ok: true, sealed: reply.sealed, login: reply.login, owner: host.owner, text: reply.text }
        : { ok: false, owner: host.owner, error: reply.error || { code: 'refused' }, text: reply.text || 'No Claude login for this runner.' },
    );
  }

  /**
   * A machine from somebody's pool asks for their Claude login, once it has
   * enrolled, over the socket its own key opened (`claude-login`, no job).
   * It used to boot with the login on its cloud-init drive, which every box
   * holding the pool's token may export (docs/security.md, G14).
   *
   * THE BOX THAT MADE IT HANDS IT OVER, asked with `vmlogin`: the boxes
   * holding the owner's pools are asked in the order #vmctl asks them, and
   * every one but the maker says it did not make that machine (`notHere`).
   * The maker holds the login from the owner's vault, checks the machine is
   * one it made for them and still running, and seals the login to the key
   * that came with this frame, so what passes through here is ciphertext.
   *
   * NOT THE MINTER, though it keeps the same login for runners. The minter
   * hands one out on GitHub's word about a job, never on this coordinator's,
   * and a machine on a pool has no GitHub job: a hand-out keyed on this
   * coordinator's word would let a compromised one ask for anybody's login.
   * The box answers only for machines it made, which a compromised
   * coordinator reaches already, by starting a session on one.
   *
   * @param {string} hostId @param {any} host @param {string} key
   * @param {(answer: Record<string, unknown>) => void} answer
   */
  async #vmClaude(hostId, host, key, answer) {
    const owner = String(host.owner).toLowerCase();
    if (!SEAL_KEY_RE.test(key)) {
      answer({ ok: false, owner, error: { code: 'bad_params' }, text: 'That request for a Claude login is not in the shape one takes.' });
      return;
    }
    const now = this.now();
    const recent = (this.claudeAsks.get(hostId) || []).filter((t) => now - t < MINT_WINDOW_MS);
    if (recent.length >= MAX_CLAUDE_PER_WINDOW) {
      answer({ ok: false, owner, error: { code: 'too_many' }, text: `${hostId} has asked for a Claude login ${recent.length} times in ten minutes.` });
      return;
    }
    recent.push(now);
    this.claudeAsks.set(hostId, recent);
    const spec = { verb: 'vmlogin', params: { name: hostId, key }, actor: owner, requester: { email: owner, admin: false } };
    /** @type {Array<{ host: any, seen: boolean }>} */
    const holders = [];
    for (const box of this.registry.reachable()) {
      if (box.ephemeral || !Array.isArray(box.health?.xo)) continue;
      const mine = xoFor(box, owner);
      if (!mine.length) continue;
      const seen = mine.some((/** @type {any} */ e) => Array.isArray(e?.machines) && e.machines.some((/** @type {any} */ m) => m?.name === hostId));
      holders.push({ host: box, seen });
    }
    holders.sort((a, b) => Number(b.seen) - Number(a.seen) || Number(holds(b.host, owner)) - Number(holds(a.host, owner)) || a.host.hostId.localeCompare(b.host.hostId));
    /** @type {string[]} */
    const skipped = [];
    /** @type {any} */
    let reply = null;
    for (const { host: box } of holders) {
      let r;
      try {
        r = await this.send(box, spec);
      } catch (e) {
        skipped.push(`${box.hostId} (${/** @type {Error} */ (e).message})`);
        continue;
      }
      // A BOX FROM BEFORE `vmlogin` made nothing it could hand a login to
      // either: it put the login on the drive. The next box is asked.
      if (r?.ok === false && r.error?.code === 'unknown_verb') {
        skipped.push(`${box.hostId} (needs updating)`);
        continue;
      }
      if (r?.ok === false && (r.unreachable === true || r.notHere === true)) {
        skipped.push(`${box.hostId} (${r.text || 'did not make it'})`);
        continue;
      }
      reply = { ...r, box: box.hostId };
      break;
    }
    const sealed = reply?.ok === true && reply.sealed && typeof reply.sealed === 'object' ? reply.sealed : null;
    if (sealed) {
      if (this.vmLoginsGiven.size >= MAX_VM_LOGINS_REMEMBERED) {
        const oldest = this.vmLoginsGiven.values().next().value;
        if (oldest !== undefined) this.vmLoginsGiven.delete(oldest);
      }
      this.vmLoginsGiven.add(hostId);
    }
    const why = reply ? String(reply.text || 'no reason given') : holders.length ? `no machine managing the pool handed it one: ${skipped.join(', ')}` : 'no connected machine manages a pool of theirs';
    // KEPT ON THE MACHINE'S ENTRY, because it asks once: its degraded line is
    // read long after, and said "keep your Claude login" to a person whose
    // vault held one when the fault was in which box was asked (registry.js,
    // poolMachineReason).
    const entry = this.registry.hosts.get(hostId);
    if (entry) entry.vmLogin = sealed ? { at: now, box: String(reply.box) } : { at: now, why };
    // BY WHICHEVER BOX HELD THE LOGIN: the one that made it, or another of
    // the owner's that found it on the pool (xo-pools.js handLogin).
    this.record({
      hostId,
      event: sealed ? 'vm.claude' : 'vm.claude-refused',
      actor: owner,
      text: sealed
        ? `${owner}\u2019s machine ${hostId} was handed their Claude login by ${reply.box}`
        : `${owner}\u2019s machine ${hostId} has no Claude login: ${why}`,
    });
    answer(
      sealed
        ? { ok: true, sealed, owner, text: `handed by ${reply.box}` }
        : { ok: false, owner, error: reply?.error || { code: 'refused' }, text: why },
    );
  }

  /**
   * A host asks whether a still pane that nothing else can read is a person
   * being asked something (docs/decide-design.md, section B). Answered on the
   * same socket by a `decided` frame, the `vault`/`minted` shape.
   *
   * THE WALLS, IN ORDER, and each refusal is an answer, never a silence, so a
   * host can tell "off" from "your mask is wrong" from "the day is spent":
   * the feature and its bindings; the gate (refuses, never cleans, and is not
   * written to storage on its own); this session's window, this host's
   * window and the day's neurons; and only then the platform's rate limit,
   * which is one key for the whole fleet and which no rebuild of this object
   * resets. A box already at its own cap must not spend that key. Then one
   * call, no retry, and the masked state is dropped: nothing of it is kept
   * or logged.
   *
   * WHAT THE ANSWER IS FOR. `asked` and `p` go back to the host, which alone
   * decides what a yes may do, and may only mark the pane as waiting
   * (watcher.js). `dialog` and `confidence` are evidence for the journal.
   * Nothing here sets a prompt, an answer or a ready state.
   *
   * @param {string} hostId @param {any} msg
   */
  async #onHostDecide(hostId, msg) {
    const host = this.registry.hosts.get(hostId);
    const id = typeof msg.id === 'string' && FRAME_ID_RE.test(msg.id) ? msg.id : null;
    if (!id) {
      this.log.warn(`coordinator: ${hostId} asked for a decision without an id to answer on`);
      return;
    }
    /** @param {Record<string, unknown>} answer */
    const answer = (answer) => {
      try {
        host?.send?.({ v: PROTOCOL_VERSION, kind: 'decided', id, ...answer });
      } catch { /* the socket is going; an unanswered ask is nothing, which is what the host does with it */ }
    };
    if (!this.decide) return answer({ ok: false, why: 'off' });
    const refusal = refuseUnlessMasked(msg);
    if (refusal) {
      this.decideLimits.refused();
      this.log.warn(`coordinator: decide refused from ${hostId}: ${refusal}`);
      return answer({ ok: false, why: `refused:${refusal}` });
    }
    const session = typeof msg.name === 'string' && msg.name.length <= 128 ? msg.name : null;
    if (!session) return answer({ ok: false, why: 'refused:no-session' });
    const state = /** @type {string} */ (msg.state);
    const bytes = new TextEncoder().encode(state).length;
    // LOCAL WALLS BEFORE THE FLEET'S ONE KEY. The platform limit is 30 a
    // minute for every box together. Asking it first meant a session already
    // decided, or a host that had had its hour, spent a token to be told no.
    const blocked = this.decideLimits.blocked(hostId, session, bytes);
    if (blocked) {
      if (blocked === 'budget') this.log.warn(`coordinator: decide refused from ${hostId}: the day's budget of ${this.decideLimits.budget} neurons is spent`);
      return answer({ ok: false, why: blocked });
    }
    let allowed = false;
    try {
      allowed = (await this.decide.rateLimit()) === true;
    } catch { /* a rate limit that cannot be asked is a no */ }
    if (!allowed) return answer({ ok: false, why: 'ratelimited' });
    const held = this.decideLimits.admit(hostId, session, bytes);
    if (!held.ok) {
      if (held.why === 'budget') this.log.warn(`coordinator: decide refused from ${hostId}: the day's budget of ${this.decideLimits.budget} neurons is spent`);
      return answer({ ok: false, why: held.why });
    }
    // THE DEPLOYMENT'S CEILING, where there are several fleets: this fleet
    // may have its whole day left while the fleets together have spent what
    // the deployment will pay for (decide.js, Ceiling). Asked once this
    // fleet's own walls have taken the call, so a fleet over its own never
    // spends the deployment's; a refusal gives this fleet's charge back here.
    const over = await this.decideLimits.withinCeiling(held.charge);
    if (over) {
      held.charge.undo();
      this.log.warn(`coordinator: decide refused from ${hostId}: the deployment's budget for every fleet together is spent for the day`);
      return answer({ ok: false, why: over });
    }
    // Charged before the call, so a rebuild during it cannot forget the spend.
    this.onStateChanged?.();
    /** @type {ReturnType<typeof readDecideAnswer>} */
    let read = null;
    let timer;
    try {
      const raw = await Promise.race([
        this.decide.ask(state),
        new Promise((_, reject) => {
          timer = this.setTimer(() => reject(new Error('timed out')), DECIDE_TIMEOUT_MS);
        }),
      ]);
      read = readDecideAnswer(raw);
    } catch (e) {
      this.log.warn(`coordinator: decide for ${hostId} failed: ${/** @type {Error} */ (e)?.message || e}`);
    } finally {
      this.clearTimer(timer);
    }
    if (!read) return answer({ ok: false, why: 'error' });
    this.decideLimits.reconcile(held.charge, read.inputTokens);
    this.onStateChanged?.();
    return answer({
      ok: true,
      asked: read.p >= 0.5,
      p: read.p,
      ...(read.kind ? { dialog: read.kind, confidence: read.confidence } : {}),
    });
  }

  // ── Sessions that start sessions (protocol 26, docs/session-trees.md) ─────

  /**
   * A session in a tree asks, through its own box, to start, list, read or
   * stop sessions of its own (`sessionask`), answered on the same socket by a
   * `sessionanswer`, the `decide`/`decided` shape. EVERY ASK IS ANSWERED,
   * and a refusal says why in the words a person reads (C1-C11).
   *
   * WHAT THIS HOLDS, in order (ENGINES-BC 2.4): the asking session is one
   * this box reports in that tree, and whose person the fleet believes it is
   * (believedCreator, through the registry); that person holds a live grant
   * for the tree; a child is no deeper than the grant says and within its
   * day's count across the fleet; it starts as the root runs, in the grant's
   * mode, on what an admin set, only on a machine that runs sessions in a
   * container and speaks 26; and a session reads or stops only the sessions
   * below it. The box that takes a child holds the grant to it again, and
   * its own day's count, members and tree scope besides (sidecar.js).
   *
   * WHAT IT TRUSTS THE BOX FOR is its own session's record, as it trusts it
   * for whose a session is. A box that lied about depth could start a deeper
   * tree, never a bigger one, because the day's count is this side's. So the
   * depth is the deeper of what the ask says and what the box last reported.
   *
   * @param {string} hostId @param {any} msg
   */
  async #onSessionAsk(hostId, msg) {
    const host = this.registry.hosts.get(hostId);
    const id = typeof msg.id === 'string' && FRAME_ID_RE.test(msg.id) ? msg.id : null;
    if (!id) {
      this.log.warn(`coordinator: ${hostId} asked for a session without an id to answer on`);
      return;
    }
    /** @param {Record<string, unknown>} a */
    const answer = (a) => {
      try {
        host?.send?.({ v: PROTOCOL_VERSION, kind: 'sessionanswer', id, ...a });
      } catch { /* the socket is going; the box tells its session it does not know (H8) */ }
    };
    /** @param {string} code @param {string} text */
    const refuse = (code, text) => answer({ ok: false, error: { code }, text });
    // AT MOST SESSION_ASKS_PER_MINUTE A BOX (C10), before anything is looked
    // up: every ask below can start or reach a session.
    const t = this.now();
    const recent = (this.sessionAsks.get(hostId) ?? []).filter((at) => t - at < 60_000);
    if (recent.length >= SESSION_ASKS_PER_MINUTE) {
      this.sessionAsks.set(hostId, recent);
      return refuse('busy', `${hostId} has asked the fleet for too much this minute. Ask again in a minute.`);
    }
    // Bounded by the boxes connected: another's minute that has passed goes.
    for (const [h, times] of this.sessionAsks) if (h !== hostId && (!this.registry.hosts.has(h) || times.every((at) => t - at >= 60_000))) this.sessionAsks.delete(h);
    this.sessionAsks.set(hostId, [...recent, t]);

    // 1. A SESSION THIS BOX REPORTS, IN THAT TREE, from a box that speaks 26.
    const notInTree = () => refuse('not_in_tree', 'This session was not started with leave to start sessions, so nothing was done.');
    // AND ONLY FROM A BOX THAT SAYS ITS SESSIONS MAY START OTHERS: one that
    // runs them in a container with their own hook sockets. Any other box's
    // word about a session in a tree is not one this feature takes part in.
    if (!(Number(host?.health?.protocol) >= SPAWN_PROTOCOL) || host?.health?.startsSessions !== true) return notInTree();
    const session = typeof msg.session === 'string' && SESSION_NAME_RE.test(msg.session) ? msg.session : '';
    const tree = typeof msg.tree === 'string' && TREE_ID_RE.test(msg.tree) ? msg.tree : '';
    if (!session || !tree) return notInTree();
    const asking = /** @type {any} */ (this.registry.findSessions(session).find((c) => c.host?.hostId === hostId));
    if (!asking || asking.tree !== tree) return notInTree();
    const person = treeOwner(asking);
    if (!person) return notInTree();
    // 2. ITS PERSON'S LIVE GRANT FOR THE TREE.
    this.#sweepSpawning();
    const held = this.delegations.spawnFor(person, tree);
    const spawn = held?.grant.spawn;
    if (!held || !spawn) {
      return refuse('no_grant', 'This session’s leave to start sessions has run out or was revoked, so nothing was done. Its person gives it again in the Fleetwright app, when they start a session.');
    }
    const requester = { email: person, admin: this.#isOperator(person) };
    const said = Number.isSafeInteger(msg.depth) && msg.depth >= 0 ? msg.depth : 0;
    const depth = Math.max(said, Number.isSafeInteger(asking.treeDepth) ? asking.treeDepth : 0);
    const params = msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params) ? msg.params : {};
    const op = SESSION_ASK_OPS.includes(msg.op) ? msg.op : null;
    if (!op) return refuse('bad_params', `A session asks the fleet to ${SESSION_ASK_OPS.join(', ')}, and nothing else.`);

    if (op === 'start') {
      // 3. NO DEEPER THAN THE GRANT, AND WITHIN ITS DAY.
      if (depth + 1 > spawn.depth) {
        return refuse('too_deep', `This session is ${depth} deep, and sessions it starts may go only ${spawn.depth} deep, so nothing was started. Do this part of the work here.`);
      }
      const n = this.spawning.count(person, held.grant.id);
      if (n >= spawn.perDay) return refuse('daily_cap', spawnDailyCap(n));
      const words = checkParams('start', { task: params.task, ...(params.title !== undefined ? { title: params.title } : {}) });
      if (words.ok === false) return refuse('bad_params', words.error);
      if (typeof words.params.task !== 'string' || !words.params.task) return refuse('bad_params', 'A session started by a session needs a task: the words it starts working on.');
      // AS THE ROOT RUNS: the grant's one member or the person, never a
      // member the session names.
      const member = held.grant.members?.[0];
      const r = await this.dispatch({
        verb: 'start',
        actor: person,
        requester,
        params: {
          ...words.params, mode: spawn.mode, tree, treeDepth: depth + 1, treeParent: `${hostId}/${session}`,
          ...(member ? { member } : {}),
        },
        spawnGrant: held.grant.id,
      });
      if (r?.ok === false) {
        // C11: the approval's own words, and what to do about them.
        if (r.error?.code === 'needs_approval') return refuse('needs_approval', `${r.text} Nothing was started; ask again once it is given.`);
        return answer({ ok: false, error: r.error ?? { code: 'refused' }, text: r.text });
      }
      const name = typeof r?.sessions?.[0]?.name === 'string' ? r.sessions[0].name : null;
      const on = typeof r?.hostId === 'string' ? r.hostId : null;
      this.record({
        event: 'session.spawned', actor: person, hostId: on ?? 'coordinator', name,
        text: `${person}’s session ${session} on ${hostId} started ${name ?? 'a session'}${on ? ` on ${on}` : ''}`,
      });
      return answer({ ok: true, text: r?.text ?? '', ...(name && on ? { started: { name, hostId: on } } : {}) });
    }

    if (op === 'list') {
      // 5. THE TREE'S SESSIONS, HIS. The in-session wait is built on this.
      /** @type {Array<{ name: string, hostId: string, depth: number, title: string|null, state: string }>} */
      const sessions = [];
      for (const h of this.registry.hosts.values()) {
        for (const s of /** @type {any[]} */ (Array.isArray(h.health?.sessions) ? h.health.sessions : [])) {
          if (s?.tree !== tree || treeOwner(s) !== person) continue;
          sessions.push({ name: String(s.name), hostId: h.hostId, depth: Number.isSafeInteger(s.treeDepth) ? s.treeDepth : 0, title: typeof s.title === 'string' ? s.title : null, state: treeState(s) });
        }
      }
      sessions.splice(256);
      return answer({ ok: true, text: sessions.map((s) => `${s.name} on ${s.hostId}, ${s.depth} deep: ${s.state}`).join('\n'), sessions });
    }

    // 4. READ OR STOP A SESSION BELOW THIS ONE, AND ONLY THAT.
    const asked = checkParams(op, { name: params.name, ...(op === 'peek' && params.lines !== undefined ? { lines: params.lines } : {}) });
    if (asked.ok === false) return refuse('bad_params', asked.error);
    const name = String(asked.params.name);
    const below = this.registry.findSessions(name).filter((c) => /** @type {any} */ (c).tree === tree && treeOwner(c) === person && this.#descends(c, `${hostId}/${session}`, tree));
    if (!below.length) {
      return refuse('not_in_tree', `${name} is not a session this one started, or one those started, so it was not ${op === 'stop' ? 'stopped' : 'read'}.`);
    }
    const r = await this.dispatch({ verb: op, actor: person, requester, params: asked.params, spawnGrant: held.grant.id });
    if (r?.ok === false) return answer({ ok: false, error: r.error ?? { code: 'refused' }, text: r.text });
    return answer({ ok: true, text: r?.text ?? '', ...(op === 'peek' ? { lines: String(r?.text ?? '') } : {}) });
  }

  /**
   * Whether a session is below another in a tree: its `treeParent` chain,
   * as the boxes report it, reaches `ancestor` (`<hostId>/<name>`) within
   * the depth a tree can have. A link that is not in the registry, or not
   * in the tree, ends the chain: cannot tell is not below.
   *
   * @param {any} claim  a registry claim (findSessions), with its tree fields
   * @param {string} ancestor @param {string} tree
   */
  #descends(claim, ancestor, tree) {
    let parent = typeof claim?.treeParent === 'string' ? claim.treeParent : null;
    for (let step = 0; parent && step <= SPAWN_MAX_DEPTH; step++) {
      if (parent === ancestor) return true;
      const at = parent.indexOf('/');
      const [h, n] = [parent.slice(0, at), parent.slice(at + 1)];
      const up = /** @type {any} */ (this.registry.findSessions(n).find((c) => c.host?.hostId === h));
      parent = up?.tree === tree && typeof up.treeParent === 'string' ? up.treeParent : null;
    }
    return false;
  }

  /**
   * Which machines a start in a tree may land on, or null for a start that
   * is in none (scheduler.js `spawnable`). A root: one that speaks 26 and
   * says its sessions can start others. A child as well: in the grant's mode
   * (a bypassed child only where permissions are bypassed), and where what
   * it would run on leaves something (#childEnginesOn). `seen.noEngine` is
   * set when a machine was left out for that alone, which C16 says, and
   * `seen.pinned` when one was left out only for being pinned to a fleet.
   *
   * @param {any} spec @param {{ noEngine: boolean, pinned: boolean }} seen
   * @returns {((host: any) => boolean)|null}
   */
  #spawnable(spec, seen) {
    if (spec.verb !== 'start' || (typeof spec.params?.tree !== 'string' && !spec.spawnGrant)) return null;
    // A GRANT MADE FOR THIS FLEET goes only where it can be checked
    // (#readsFleet): placed on a box that cannot, the child would be refused
    // there as badly signed, after a machine had been chosen for it.
    const person = actorEmail(spec.actor);
    const grant = spec.spawnGrant && person ? this.delegations.listFor(person).find((g) => g.id === spec.spawnGrant) : null;
    const forFleet = Boolean(grant?.fleet);
    // AND ONE MADE WITHOUT IT, on a coordinator that holds several fleets,
    // goes to no box pinned to a fleet. The phones make a tree's grant
    // without the fleet while any box is below 27, and such a grant names no
    // fleet and no box, so it would hold at a box of the same name in any
    // fleet: a pinned box takes none, and refuses every child under one
    // whatever its mode (host intent-keys.js, FLEETWRIGHT_FLEET_SIGNATURES).
    // Placed there, the child was refused after a machine had been chosen for
    // it, with a machine that takes it standing beside.
    const unfleeted = Boolean(this.fleetId && grant && !grant.fleet);
    return (h) => {
      const health = h?.health;
      if (!(Number(health?.protocol) >= SPAWN_PROTOCOL) || health?.startsSessions !== true) return false;
      if (!spec.spawnGrant) return true;
      if (forFleet && !this.#readsFleet(h).ok) return false;
      if (spec.params?.mode === 'dangerous' && health?.permissions !== 'bypassed') return false;
      const run = this.#childEnginesOn(spec, h);
      if (run.ok === false && run.why === 'none') seen.noEngine = true;
      if (!run.ok) return false;
      if (unfleeted && pinnedToAFleet(h)) {
        seen.pinned = true;
        return false;
      }
      return true;
    };
  }

  /**
   * What a child runs on, on one machine: the setting that applies there
   * (spawn.js spawnSettingFor), applied to the root's member or to nobody's,
   * kept inside the engines its grant was signed with (childEngines), then
   * cut to what the machine runs. `cannot_tell` for a machine that has not
   * said what its admins set (C-5: never placed), `none` when nothing is
   * left. THE GRANT'S LINE BOUNDS IT: what this writes is where to place the
   * child, and the box holds it to the same line (delegationGap).
   *
   * @param {any} spec @param {any} host
   * @returns {{ ok: true, engines: Array<{ engine: string, model?: string }>|null } | { ok: false, why: 'cannot_tell'|'none' }}
   */
  #childEnginesOn(spec, host) {
    const applied = spawnSettingFor({ machine: host?.health?.spawnEngines, fleet: this.spawning.setting.engines });
    if (applied.ok === false) return { ok: false, why: 'cannot_tell' };
    const person = actorEmail(spec.actor);
    const grant = person ? this.delegations.listFor(person).find((g) => g.id === spec.spawnGrant) : null;
    if (!grant?.spawn) return { ok: false, why: 'cannot_tell' };
    const asMember = spec.params?.member !== undefined;
    const memberEngines = asMember ? (Array.isArray(spec.memberEngines) && spec.memberEngines.length ? spec.memberEngines : [{ engine: DEFAULT_ENGINE }]) : null;
    const out = childEngines({ memberEngines, setting: applied.setting, grant: grant.spawn.engines });
    if (out.ok === false) return { ok: false, why: 'none' };
    if (out.engines && !enginesOn(out.engines, host?.health?.engines, host?.health?.apiProviders).kept.length) return { ok: false, why: 'none' };
    return { ok: true, engines: out.engines };
  }

  /**
   * Why a start in a tree has nowhere to go: the machine named is too old
   * (C6) or runs sessions without a container (C7); for a member's child,
   * that what it would run on and what the machines run have nothing in
   * common (C16); otherwise that no machine takes it (C5).
   *
   * @param {any} spec @param {any} host  the machine named, when one was
   * @param {{ noEngine: boolean, pinned: boolean }} seen  what #spawnable saw
   */
  #notSpawnable(spec, host, { noEngine, pinned }) {
    if (host) {
      const speaks = Number(host.health?.protocol);
      if (!(Number.isInteger(speaks) && speaks >= SPAWN_PROTOCOL)) return spawnTooOld(host);
      const person = actorEmail(spec.actor);
      const reads = this.#readsFleet(host);
      if (spec.spawnGrant && !reads.ok && person && this.delegations.listFor(person).find((g) => g.id === spec.spawnGrant)?.fleet) {
        return grantUnreadable(String(host.hostId), speaks, { actor: spec.actor, verb: spec.verb }, fleetWhy(reads));
      }
      if (!spec.spawnGrant) {
        return { ok: false, error: { code: 'needs_container' }, text: `${host.hostId} runs sessions without a container, so a session there cannot start others. Pick a machine that runs them in one.` };
      }
    }
    if (spec.spawnGrant && noEngine && spec.params?.member !== undefined) {
      return {
        ok: false,
        error: { code: 'no_engine' },
        text: `${spec.memberSays || spec.params.member}’s engines and the ones set for sessions started by sessions have none in common on any machine that could take it, so nothing was started.`,
      };
    }
    // A grant made for this fleet needs a box that can check it (#spawnable).
    const who = actorEmail(spec.actor);
    const forFleet = Boolean(spec.spawnGrant && who && this.delegations.listFor(who).find((g) => g.id === spec.spawnGrant)?.fleet);
    // And one made without it, a box not pinned to a fleet, which in a
    // coordinator of several is a box below 27: a box at 27 pins the first
    // fleet it is told (host fleet-pin.js). Said when a machine that would
    // otherwise have taken the child was left out for that alone.
    //
    // WITHOUT NAMING A CAUSE IT CANNOT KNOW. The phones make a tree's grant
    // without the fleet whenever they cannot tell that every machine speaks
    // 27: one is older, or the list of machines was empty, stale or did not
    // load, or one listed has said nothing. This blamed machines "not yet on
    // protocol 27" in a fleet of nothing but pinned 27 boxes, whose tree was
    // started while the list blipped.
    if (pinned) {
      return {
        ok: false,
        error: { code: 'no_machine' },
        text:
          `No machine that could take this child can check the grant its session was started with, so nothing was started. ` +
          `That grant was made without this fleet, which the app does when it cannot tell that every machine speaks protocol ${FLEET_PROTOCOL}: ` +
          `one is older, or the app had not heard from them all. A machine pinned to the fleet takes no grant made that way. ` +
          `Start the session again once the app lists every machine at protocol ${FLEET_PROTOCOL}, or remove a machine that is enrolled but gone.`,
      };
    }
    return {
      ok: false,
      error: { code: 'no_machine' },
      text: forFleet
        ? `No machine that runs sessions in a container, speaks protocol ${FLEET_PROTOCOL} and has been told it is in this fleet takes sessions for ${spec.requester?.email ?? spec.actor ?? 'you'} now, so nothing was started.`
        : `No machine that runs sessions in a container and speaks protocol ${SPAWN_PROTOCOL} takes sessions for ${spec.requester?.email ?? spec.actor ?? 'you'} now, so nothing was started.`,
    };
  }

  /**
   * The tree's grant to carry with a request #onSessionAsk made, and a child
   * start counted against its day, or the refusal (C2, C4). Only the grant
   * the ask was made under: `cover` with the tree offers that tree's grant
   * and nothing else (delegations.js).
   *
   * @param {any} spec @param {any} intent @param {string} hostId
   * @returns {{ ok: true, delegation: any } | { ok: false, error: { code: string }, text: string }}
   */
  #spawnCarry(spec, intent, hostId) {
    const person = actorEmail(intent.actor);
    const grant = person ? this.delegations.listFor(person).find((g) => g.id === spec.spawnGrant) : null;
    const covering = grant?.spawn ? this.delegations.cover(intent, hostId, { tree: grant.spawn.tree }) : null;
    if (!covering?.grant.spawn || covering.grant.id !== spec.spawnGrant) {
      return { ok: false, error: { code: 'no_grant' }, text: 'This session’s leave to start sessions has run out or was revoked, so nothing was done. Its person gives it again in the Fleetwright app, when they start a session.' };
    }
    if (intent.verb === 'start') {
      if (!this.spawning.admit(String(person), covering.grant.id, covering.grant.spawn.perDay)) {
        return { ok: false, error: { code: 'daily_cap' }, text: spawnDailyCap(this.spawning.count(String(person), covering.grant.id)) };
      }
      this.onStateChanged?.();
    }
    return { ok: true, delegation: covering };
  }

  /** Keep the spawn record to the grants that are still live. */
  #sweepSpawning() {
    this.spawning.sweep(this.delegations.liveSpawns());
  }

  /**
   * What sessions started by sessions run on, for anybody signed in to read
   * (`GET /api/spawning`).
   *
   * @param {{ email?: string|null, admin?: boolean }|null} _requester
   */
  spawningFor(_requester) {
    return { ok: true, ...this.spawning.read() };
  }

  /**
   * An admin's change to it (`PUT /api/spawning`), refused for anybody else
   * (C12) and for a line that is not engines (C13).
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester @param {unknown} body
   */
  setSpawning(requester, body) {
    const saved = this.spawning.set(requester, body);
    if (saved.ok === false) return saved;
    this.onStateChanged?.();
    // RECORDED AS A ROUTING CHANGE IS: who set what every child runs on.
    this.record({ event: 'spawning.changed', actor: requester?.email || 'an admin', text: `${requester?.email || 'An admin'} set what sessions started by sessions run on: ${saved.text}` });
    return saved;
  }

  /**
   * A box asks for what its people approved it to hold.
   *
   * The request is signed by the box's own key, and the minting Worker decides
   * everything from that signature and the approvals people made from their
   * phones (src/fleet/minter/vault.js). What this adds is one check of its
   * own, that the key is the one this box enrolled with: an honest coordinator
   * refuses a box that presents somebody else's key, and a dishonest one gains
   * nothing by skipping the check, because the answer is sealed to the box.
   *
   * AND ONE FACT ONLY THIS HOLDS: who is still in the fleet (#members). A
   * removal is made here and the minter never heard of it, so every box a
   * removed person had approved went on being given their sign-ins, renewed
   * by the minter each time, and written back by the box over whatever the
   * hand-back's `unlink` had cleared, which reaches a box's own links and not
   * its copy from the vault (#askBackOld; eighth audit, r8-leads-1). Sent
   * with every ask rather than once at the removal, so a removal made while
   * the minter was unreachable is not missed, and a person who signs in again
   * is served again. The minter gives nothing for a grant whose account is
   * not listed (minter/vault.js, answerVaultBox).
   *
   * The one other relay that hands out a vault item is a runner's Claude
   * login (#onRunnerClaude), and it needs no list: the minter gives it only
   * to a runner of the account that kept it, and a removed person's runners
   * are revoked with them (#forgetPerson).
   *
   * @param {string} hostId @param {any} msg
   */
  async #onHostVault(hostId, msg) {
    const host = this.registry.hosts.get(hostId);
    const id = typeof msg.id === 'string' && FRAME_ID_RE.test(msg.id) ? msg.id : null;
    if (!id) {
      this.log.warn(`coordinator: ${hostId} asked for its vault without an id to answer on`);
      return;
    }
    /** @param {Record<string, unknown>} answer */
    const answer = (answer) => {
      try {
        host?.send?.({ v: PROTOCOL_VERSION, kind: 'minted', id, ...answer });
      } catch { /* the socket is going; the box asks again on its next pass */ }
    };
    const request = msg.request;
    const signature = String(msg.signature || '');
    const enrolled = this.hostIds?.get(hostId);
    const k = request?.hostKey;
    if (!request || typeof request !== 'object' || JSON.stringify(request).length > 2048 || signature.length > 200) {
      answer({ ok: false, error: { code: 'bad_params' }, text: 'That vault request is not in the shape one takes.' });
      return;
    }
    if (!enrolled?.publicJwk || enrolled.revokedAt || k?.x !== enrolled.publicJwk.x || k?.y !== enrolled.publicJwk.y) {
      answer({ ok: false, error: { code: 'not_this_box' }, text: `That is not the key ${hostId} enrolled with.` });
      return;
    }
    if (!this.minter?.vault) {
      answer({ ok: false, error: { code: 'no_minter' }, text: 'This fleet has no minting Worker to keep a vault.' });
      return;
    }
    const now = this.now();
    const key = `box-vault:${hostId}`;
    const recent = (this.claudeAsks.get(key) || []).filter((t) => now - t < MINT_WINDOW_MS);
    if (recent.length >= MAX_BOX_VAULT_PER_WINDOW) {
      answer({ ok: false, error: { code: 'too_many' }, text: `${hostId} has asked for its vault ${recent.length} times in ten minutes.` });
      return;
    }
    recent.push(now);
    this.claudeAsks.set(key, recent);
    const r = await this.minter.vault('box', { request, signature, members: this.#members() }).then(
      (x) => (x && typeof x === 'object' ? x : { ok: false, error: { code: 'refused' }, text: 'The minting Worker gave no answer.' }),
      (e) => ({ ok: false, error: { code: 'minter_unreachable' }, text: `The minting Worker did not answer: ${/** @type {Error} */ (e).message}.` }),
    );
    answer(r.ok
      ? { ok: true, sealed: r.sealed, text: String(r.text || '') }
      : { ok: false, error: { code: String(r.error?.code || 'refused') }, text: String(r.text || 'The minting Worker refused it.') });
  }

  /**
   * A box asks for the signing keys people listed with the minter, to check
   * the intents it is sent (docs/signed-intents.md). Relayed as the vault
   * request is: the box's key must be the one it enrolled with, the members
   * list goes beside it, and the answer goes back as the minter signed it.
   * Nothing here can change what the box accepts: it checks the minter's
   * signature against a key it fetched from an address this Worker never
   * serves, so an answer made up here fails there.
   *
   * @param {string} hostId
   * @param {any} msg
   */
  async #onHostKeys(hostId, msg) {
    const host = this.registry.hosts.get(hostId);
    const id = typeof msg.id === 'string' && FRAME_ID_RE.test(msg.id) ? msg.id : null;
    if (!id) {
      this.log.warn(`coordinator: ${hostId} asked for the fleet's device keys without an id to answer on`);
      return;
    }
    /** @param {Record<string, unknown>} answer */
    const answer = (answer) => {
      try {
        host?.send?.({ v: PROTOCOL_VERSION, kind: 'minted', id, ...answer });
      } catch { /* the socket is going; the box asks again on its next pass */ }
    };
    const request = msg.request;
    const signature = String(msg.signature || '');
    const enrolled = this.hostIds?.get(hostId);
    const k = request?.hostKey;
    if (!request || typeof request !== 'object' || JSON.stringify(request).length > 1024 || signature.length > 200) {
      answer({ ok: false, error: { code: 'bad_params' }, text: 'That request for the fleet’s device keys is not in the shape one takes.' });
      return;
    }
    if (!enrolled?.publicJwk || enrolled.revokedAt || k?.x !== enrolled.publicJwk.x || k?.y !== enrolled.publicJwk.y) {
      answer({ ok: false, error: { code: 'not_this_box' }, text: `That is not the key ${hostId} enrolled with.` });
      return;
    }
    if (!this.minter?.vault) {
      answer({ ok: false, error: { code: 'no_minter' }, text: 'This fleet has no minting Worker to list device keys.' });
      return;
    }
    const now = this.now();
    const key = `box-keys:${hostId}`;
    const recent = (this.claudeAsks.get(key) || []).filter((t) => now - t < MINT_WINDOW_MS);
    if (recent.length >= MAX_BOX_VAULT_PER_WINDOW) {
      answer({ ok: false, error: { code: 'too_many' }, text: `${hostId} has asked for the fleet’s device keys ${recent.length} times in ten minutes.` });
      return;
    }
    recent.push(now);
    this.claudeAsks.set(key, recent);
    const r = await this.minter.vault('keys', { request, signature, members: this.#members() }).then(
      (x) => (x && typeof x === 'object' ? x : { ok: false, error: { code: 'refused' }, text: 'The minting Worker gave no answer.' }),
      (e) => ({ ok: false, error: { code: 'minter_unreachable' }, text: `The minting Worker did not answer: ${/** @type {Error} */ (e).message}.` }),
    );
    // WHO MAY START AS EACH MEMBER, read off the answer on its way to the box
    // (`memberCustody`, above). The box checks the signature; this does not,
    // because nothing here is granted by it.
    // Kept, and written only when it differs from the one held: a box asks
    // every ten minutes and is nearly always told the same thing.
    if (r.ok && this.custody.heard(r.payload?.members, this.now())) this.onStateChanged?.();
    answer(r.ok
      ? { ok: true, payload: r.payload, signature: r.signature, text: String(r.text || '') }
      : { ok: false, error: { code: String(r.error?.code || 'refused') }, text: String(r.text || 'The minting Worker refused it.') });
  }

  /**
   * A PIN FOR THE POOL'S OWN MACHINE: a permanent host the box running a
   * policy job clones on the pool, which enrols itself with this and holds
   * the pool's token once its owner approves it, so the pool does not depend
   * on a laptop being awake. docs/hypervisors.md, "A machine of its own".
   *
   * ONLY THE BOX RUNNING THAT JOB, for the person who began it, and a few per
   * job. The name is chosen here and is one no host has: re-enrolling an
   * existing name replaces its key, so a pin a box could point at a name of
   * its choosing would be a way to take over the build server. Single use and
   * ten minutes, like every pin, so the box asks just before it clones.
   *
   * Holding the token is still the person's to give. Enrolling makes the
   * machine a member of the fleet; only approving it on the phone hands it the
   * pool, and nothing here can do that.
   *
   * @param {string} hostId
   * @param {any} msg
   */
  #onHolderPin(hostId, msg) {
    const host = this.registry.hosts.get(hostId);
    const id = typeof msg.id === 'string' && FRAME_ID_RE.test(msg.id) ? msg.id : null;
    if (!id) {
      this.log.warn(`coordinator: ${hostId} asked for a holder pin without an id to answer on`);
      return;
    }
    /** @param {Record<string, unknown>} answer */
    const answer = (answer) => {
      try {
        host?.send?.({ v: PROTOCOL_VERSION, kind: 'minted', id, ...answer });
      } catch { /* the socket is going; the job says so when it gets no answer */ }
    };
    const job = String(msg.job || '');
    const rec = XOSETUP_JOB_RE.test(job) ? this.setups.get(job) : undefined;
    // On the enrolment that began the job (#setupOn), for a box that may act
    // for its owner, and while it runs: the pin admits a machine in the
    // owner's name, which for an admin is operator tier. AND WHILE THE OWNER
    // IS IN THE FLEET: removal ends their setups (#forgetPerson), and this
    // holds if one comes back some other way, as topUpStandby skips them.
    if (
      !rec ||
      !this.#setupOn(job, rec, hostId) ||
      !rec.owner ||
      !this.#hasLiveCredential(String(rec.owner).toLowerCase()) ||
      !mayActFor(host, rec.owner) ||
      (rec.last && ENDED_SETUP.has(rec.last.state))
    ) {
      answer({ ok: false, error: { code: 'not_your_job' }, text: `${hostId} is not running that setup, so it is given no pin.` });
      return;
    }
    rec.holderPins = (rec.holderPins ?? 0) + 1;
    if (rec.holderPins > MAX_HOLDER_PINS) {
      answer({ ok: false, error: { code: 'too_many' }, text: `This setup has asked for a pin ${MAX_HOLDER_PINS} times already. Start it again.` });
      return;
    }
    const address = typeof msg.address === 'string' && XO_ADDRESS_RE.test(msg.address) ? msg.address : '';
    const minted = this.#mintHolder({ owner: rec.owner, address, job, by: hostId });
    answer(minted.ok ? minted : { ok: false, error: { code: minted.code }, text: minted.text });
  }

  /**
   * A PIN AND A NAME FOR A POOL'S OWN MACHINE, asked for by the person
   * themselves, from the phone: a Proxmox VE node set up from the phone has
   * no box running a job to ask for one (#onHolderPin), and the setup script
   * clones the machine itself, as root, outside the fleet's pool.
   * docs/proxmox.md, "A machine of its own".
   *
   * THE SAME PIN AND RESERVATION a box's job is given, for the person signed
   * in and the address they name, and only a few at once each: the
   * reservations are shared by the whole fleet (holder-joins.js), so one
   * person asking over and over would leave no room for anybody else's.
   *
   * @param {{ email?: string|null }|null} requester @param {unknown} body
   * @returns {{ status: number, body: any }}
   */
  holderPinFor(requester, body) {
    const owner = String(requester?.email || '').toLowerCase();
    if (!owner || !this.#hasLiveCredential(owner)) return { status: 403, body: { ok: false, error: { code: 'not_signed_in' }, text: 'Sign in first: a pool\u2019s own machine joins in your name.' } };
    const address = String(/** @type {any} */ (body)?.address ?? '');
    if (!XO_ADDRESS_RE.test(address)) return { status: 400, body: { ok: false, error: { code: 'bad_params' }, text: 'Name the address of the cluster the machine holds.' } };
    if (this.holderJoins.forOwner(owner).filter((r) => !this.#holderJoined(r.hostId)).length >= MAX_HOLDER_PINS) {
      return { status: 429, body: { ok: false, error: { code: 'too_many' }, text: `You have ${MAX_HOLDER_PINS} pool machines waiting to join already. Approve or decline those, or wait a day for them to lapse.` } };
    }
    const minted = this.#mintHolder({ owner, address, job: null, by: 'your phone' });
    if (!minted.ok) return { status: minted.code === 'pins_full' ? 507 : 503, body: { ok: false, error: { code: minted.code }, text: minted.text } };
    return { status: 200, body: minted };
  }

  /**
   * The name, pin and day-long reservation both of the above give.
   *
   * @param {{ owner: string, address: string, job: string|null, by: string }} spec
   * @returns {{ ok: true, pin: string, hostId: string, expiresAt: number, until?: number } | { ok: false, code: string, text: string }}
   */
  #mintHolder({ owner, address, job, by }) {
    let name = '';
    for (let tries = 0; tries < 20 && (!name || this.hostIds?.get(name) || this.registry.hosts.has(name)); tries++) {
      const bytes = globalThis.crypto.getRandomValues(new Uint8Array(3));
      name = `holder-${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
    }
    if (this.hostIds?.get(name) || this.registry.hosts.has(name)) return { ok: false, code: 'no_name', text: 'No free name was found for the machine. Try again.' };
    const pin = this.enrollment.mint({ purpose: 'host', label: `Holds a pool for ${owner}`, actor: owner, hostId: name });
    if (!pin) return { ok: false, code: 'pins_full', text: PINS_FULL };
    // AND THE NAME HELD FOR A DAY, so a machine whose first boot outlasts the
    // pin can still ask to join and be let in from the phone (holder-joins.js).
    // The pin stays for machines made from an image older than the asking.
    const held = address ? this.holderJoins.reserve({ hostId: name, owner, address, job }) : null;
    this.record({ event: 'holder.pin', actor: owner, text: `${by} was given a pin for ${name}, the pool's own machine` });
    this.onStateChanged?.();
    return { ok: true, pin: pin.code, hostId: name, expiresAt: pin.expiresAt, ...(held ? { until: held.until } : {}) };
  }

  /**
   * A POOL'S OWN MACHINE ASKING TO JOIN, from the machine itself, which has no
   * credential yet: the name it was booted with, the key it made, and a proof
   * made with the secret the person's phone gave the policy job
   * (src/fleet/protocol/holder-join.js). Kept for its owner, who is told on
   * their phone; the coordinator never has the secret, so it cannot check the
   * proof and does not try. The phone does, before it asks for Face ID.
   *
   * @param {unknown} body
   * @returns {Promise<{ status: number, body: any }>}
   */
  async holderJoin(body) {
    const r = await this.holderJoins.ask(body);
    if (!r.ok) return { status: r.code === 'bad_request' ? 400 : 404, body: { ok: false, error: { code: r.code }, text: r.text } };
    const rec = r.reservation;
    if (this.#holderJoined(rec.hostId)) {
      this.onStateChanged?.();
      return { status: 409, body: { ok: false, error: { code: 'already_joined' }, text: `${rec.hostId} has joined already.` } };
    }
    this.onStateChanged?.();
    // ONCE PER NAME PER REFUSAL_EVERY_MS, as recordRefusal says a refused
    // host. Anybody may ask and only the phone can tell a real request from
    // rubbish, so every fresh key was an entry in the shared ring and a buzz
    // on the owner's phone: 210 of them erased the stored history and sent
    // 210 pushes in the second Workers audit. Every request is still kept
    // (holder-joins.js) and the phone lists them all when it is opened; what
    // is bounded is how often the fleet says so.
    if (r.fresh) {
      const now = this.now();
      if (now - (this.#holderAskedAt.get(rec.hostId) ?? -Infinity) >= REFUSAL_EVERY_MS) {
        for (const [other, at] of this.#holderAskedAt) if (now - at >= REFUSAL_EVERY_MS) this.#holderAskedAt.delete(other);
        this.#holderAskedAt.set(rec.hostId, now);
        this.record({ event: 'holder.asked', actor: rec.owner, hostId: rec.hostId, text: `${rec.hostId} is waiting to join, to manage ${rec.address}` });
        await this.#pushHolderAsk(rec);
      }
    }
    return { status: 202, body: { ok: true, text: `${rec.hostId} joins once whoever made it approves it from their phone.`, until: rec.until } };
  }

  /** When each reserved name's last request was announced (holderJoin). */
  #holderAskedAt = new Map();

  /**
   * The pool's own machines waiting on this person, each with the requests
   * made under its name, for the phone to check and answer.
   *
   * @param {{ email?: string|null }|null} requester
   */
  holdersFor(requester) {
    const owner = String(requester?.email || '').toLowerCase();
    if (!owner) return [];
    for (const r of this.holderJoins.forOwner(owner)) this.#holderJoined(r.hostId);
    return this.holderJoins.forOwner(owner);
  }

  /**
   * LET IT IN: the owner, from the phone that checked the request's proof and
   * then their face, names the key they are admitting. It enrols as a
   * permanent host of nobody's, as a pin would have enrolled it. Holding the
   * pool is the phone's next call, to the vault, for this key alone.
   *
   * @param {{ email?: string|null }|null} requester @param {string} hostId @param {unknown} body
   * @returns {Promise<{ status: number, body: any }>}
   */
  async approveHolder(requester, hostId, body) {
    const owner = String(requester?.email || '').toLowerCase();
    const found = this.holderJoins.find(owner, hostId, String(/** @type {any} */ (body)?.key || ''));
    if (!found.ok) return { status: found.code === 'bad_request' ? 400 : 404, body: { ok: false, error: { code: found.code }, text: found.text } };
    if (this.#holderJoined(hostId)) {
      this.onStateChanged?.();
      return { status: 409, body: { ok: false, error: { code: 'already_joined' }, text: `${hostId} has joined already.` } };
    }
    const result = await this.hostIds.enrol({ hostId, publicJwk: found.request.publicJwk, enrolledBy: `holder:${owner}` });
    if (!result.ok || !result.host) {
      const full = 'code' in result ? result.code : null;
      return { status: full ? 507 : 400, body: { ok: false, error: { code: full ?? 'bad_request' }, text: result.error } };
    }
    this.holderJoins.joined(hostId);
    this.record({ event: 'host.enrolled', hostId, fingerprint: result.host.fingerprint });
    this.record({ event: 'holder.approved', actor: owner, hostId, text: `${owner} let ${hostId} join, to hold ${found.reservation.address}` });
    this.onStateChanged?.();
    return {
      status: 200,
      body: { ok: true, hostId, address: found.reservation.address, fingerprint: result.host.fingerprint, text: `${hostId} has joined.` },
    };
  }

  /**
   * Not this one. The name stays held, since the request declined may have
   * been a stranger's beside the real machine's.
   *
   * @param {{ email?: string|null }|null} requester @param {string} hostId @param {unknown} body
   */
  declineHolder(requester, hostId, body) {
    const r = this.holderJoins.decline(String(requester?.email || ''), hostId, String(/** @type {any} */ (body)?.key || ''));
    if (!r.ok) return { status: /** @type {any} */ (r).code === 'bad_request' ? 400 : 404, body: { ok: false, error: { code: /** @type {any} */ (r).code }, text: /** @type {any} */ (r).text } };
    this.record({ event: 'holder.declined', actor: String(requester?.email || '').toLowerCase(), hostId });
    this.onStateChanged?.();
    return { status: 200, body: { ok: true, text: 'Declined. It is still waited on, in case the right one asks.' } };
  }

  /** Enrolled already, by its pin: not waited on any more. @param {string} hostId */
  #holderJoined(hostId) {
    const live = this.hostIds?.get(hostId);
    if (!live || live.revokedAt) return false;
    this.holderJoins.joined(hostId);
    return true;
  }

  /**
   * The owner's phones are told the machine asks. THE PHONE THAT MADE IT
   * LETS IT IN BY ITSELF, from this push: the secret it kept at Apply proves
   * the request, so iOS is asked to wake the app (`wake`), Android gets it
   * as data (`drawnByApp`), and the phone replaces the ask with the word
   * that it joined. The category puts Let it in on the notification for a
   * phone that could not settle it by itself. Asked for: "If I authorize the
   * creation of a holder why do I need to let it in?"
   *
   * SAID AS THE PHONES SAY IT (docs/design-system.md, "Words"): the result
   * in the title, one action in the body. "Asks to join" and "lets it in"
   * are this file's narration and retired from anything a person reads
   * (test/design-words.test.js); the button is still Let it in, because that
   * names the one action.
   *
   * @param {import('./holder-joins.js').Reservation} rec
   */
  async #pushHolderAsk(rec) {
    if (!this.push) return;
    const devices = this.#devicesOf(rec.owner);
    if (!devices.length) return;
    try {
      await this.push.send(devices, {
        title: `${rec.hostId} is ready to join`,
        body: `The pool\u2019s own machine for ${rec.address}. The phone that made it approves it by itself; from any other phone, open Fleetwright to approve it.`,
        data: { kind: 'holder-join', name: `holder-join-${rec.hostId}`, hostId: rec.hostId, address: rec.address },
        category: HOLDER_JOIN_CATEGORY,
        drawnByApp: true,
        wake: true,
      });
    } catch (e) {
      this.log.warn(`coordinator: push failed: ${/** @type {Error} */ (e).message}`);
    }
  }

  serialiseHolderJoins() {
    return this.holderJoins.serialise();
  }

  /** @param {unknown} saved */
  restoreHolderJoins(saved) {
    this.holderJoins.restore(saved);
  }

  /**
   * The box running a policy job asks for the token its machine image's build
   * VM reports with (imageReport below). Answered on the same socket by a
   * `minted` frame, as a holder pin is.
   *
   * ONLY FOR THE MACHINE RUNNING THE JOB, and one live token per job: a new
   * one replaces the last, so a build started over leaves nothing behind for
   * the VM it gave up on. The coordinator keeps the hash; the token goes to
   * the box and from there into the build VM's cloud-init drive, which the
   * build deletes before the VM becomes the template.
   *
   * @param {string} hostId
   * @param {any} msg
   */
  async #onImageReporter(hostId, msg) {
    const host = this.registry.hosts.get(hostId);
    const id = typeof msg.id === 'string' && FRAME_ID_RE.test(msg.id) ? msg.id : null;
    if (!id) {
      this.log.warn(`coordinator: ${hostId} asked for a report token without an id to answer on`);
      return;
    }
    /** @param {Record<string, unknown>} answer */
    const answer = (answer) => {
      try {
        host?.send?.({ v: PROTOCOL_VERSION, kind: 'minted', id, ...answer });
      } catch { /* the socket is going; the build goes on without reports */ }
    };
    const job = String(msg.job || '');
    const rec = XOSETUP_JOB_RE.test(job) ? this.setups.get(job) : undefined;
    if (!rec || !this.#setupOn(job, rec, hostId) || (rec.last && ENDED_SETUP.has(rec.last.state))) {
      answer({ ok: false, error: { code: 'not_your_job' }, text: `${hostId} is not running that setup, so it is given no token.` });
      return;
    }
    rec.reporters = (rec.reporters ?? 0) + 1;
    if (rec.reporters > MAX_IMAGE_REPORTERS) {
      answer({ ok: false, error: { code: 'too_many' }, text: `This setup has asked for a report token ${MAX_IMAGE_REPORTERS} times already. Start it again.` });
      return;
    }
    const secret = randomHex(24);
    const expiresAt = this.now() + IMAGE_REPORT_TTL_MS;
    rec.reporter = { hash: await hashSecret(secret), expiresAt, reports: 0, ends: 0 };
    this.onStateChanged?.();
    answer({ ok: true, token: `fwi_${job}_${secret}`, expiresAt });
  }

  /**
   * A machine image's build VM says which step of its install it is on.
   * Passed to the box running the job, whose sentence for that step is what
   * the phone shows: until now the box could see only the VM's power state,
   * and the bar was a guess against time.
   *
   * REACHABLE WITHOUT A CREDENTIAL because the token is one: minted for one
   * job, held as a hash, gone when the job ends or after an hour, and good for
   * MAX_IMAGE_REPORTS reports. A step is a word from IMAGE_REPORT_STEPS and
   * nothing else; only `failed` carries text, the end of the install log,
   * cut short and stripped of control characters, and only `image` carries
   * numbers, its bytes, passed on when each is a whole count in range and
   * dropped when it is not. Every refusal is the same 403, so a guess learns
   * nothing about which part was wrong.
   *
   * @param {any} body  `{ token, step, detail?, got?, of? }`
   * @returns {Promise<{ status: number, body: Record<string, any> }>}
   */
  async imageReport(body) {
    const refuse = () => ({ status: 403, body: { ok: false, error: { code: 'unknown' }, text: 'That token is not one this fleet gave a build, or the build is over.' } });
    const m = IMAGE_REPORT_TOKEN_RE.exec(String(body?.token || ''));
    if (!m) return refuse();
    const [, job, secret] = m;
    const rec = this.setups.get(job);
    const reporter = rec?.reporter;
    if (!rec || !reporter || this.now() > reporter.expiresAt) return refuse();
    if (!constantTimeEqual(reporter.hash, await hashSecret(secret))) return refuse();
    const step = String(body?.step || '');
    if (!IMAGE_REPORT_STEPS.includes(step)) {
      return { status: 400, body: { ok: false, error: { code: 'bad_step' }, text: `step is one of ${IMAGE_REPORT_STEPS.join(', ')}` } };
    }
    // THE END IS ALWAYS HEARD. A build that said `image` every 15 seconds for
    // an hour has spent its count, and `done` is the one report the box
    // makes a template on; a count that refuses it fails a finished build.
    // The ends have a small count of their own, so a VM that says done
    // for ever cannot say it for ever.
    if (step === 'done' || step === 'failed') {
      reporter.ends = (reporter.ends ?? 0) + 1;
      if (reporter.ends > IMAGE_REPORT_ENDS) return { status: 429, body: { ok: false, error: { code: 'too_many' }, text: 'This build has reported its end enough.' } };
    } else if (++reporter.reports > MAX_IMAGE_REPORTS) {
      return { status: 429, body: { ok: false, error: { code: 'too_many' }, text: 'This build has reported enough.' } };
    }
    const detail = step === 'failed' && typeof body?.detail === 'string'
      ? body.detail.replace(/[^\P{C}\n\t]/gu, '').slice(-IMAGE_REPORT_DETAIL)
      : null;
    const bytes = (/** @type {unknown} */ n) => Number.isSafeInteger(n) && /** @type {number} */ (n) >= 0 && /** @type {number} */ (n) <= IMAGE_REPORT_BYTES_MAX;
    const counts = step === 'image'
      ? { ...(bytes(body?.got) ? { got: body.got } : {}), ...(bytes(body?.of) && body.of > 0 ? { of: body.of } : {}) }
      : {};
    const host = this.registry.hosts.get(rec.hostId);
    if (!host?.connected || typeof host.send !== 'function') {
      return { status: 503, body: { ok: false, error: { code: 'host_away' }, text: 'The machine running this build is not connected just now.' } };
    }
    try {
      host.send({ v: PROTOCOL_VERSION, kind: 'image-report', job, step, ...(detail ? { detail } : {}), ...counts });
    } catch {
      return { status: 503, body: { ok: false, error: { code: 'host_away' }, text: 'The machine running this build is not connected just now.' } };
    }
    return { status: 202, body: { ok: true } };
  }

  /**
   * Ask the minting Worker's Claude half, and turn "there is none" and "it did
   * not answer" into refusals like any other, so no caller has to know which
   * of the three it was.
   *
   * @param {'key'|'deposit'|'login'} route @param {Record<string, unknown>} ask
   * @returns {Promise<any>}
   */
  async #askMinterClaude(route, ask) {
    if (!this.minter?.claude) {
      return {
        ok: false,
        error: { code: 'no_minter' },
        text: 'This fleet has no minting Worker that keeps Claude logins. See docs/runner-central.md, “Your Claude login on a runner”.',
      };
    }
    return this.minter.claude(route, ask).then(
      (r) => (r && typeof r === 'object' ? r : { ok: false, error: { code: 'refused' }, text: 'The minting Worker gave no answer.' }),
      (e) => ({ ok: false, error: { code: 'minter_unreachable' }, text: `The minting Worker did not answer: ${/** @type {Error} */ (e).message}.` }),
    );
  }

  /**
   * The key a person seals their Claude login to, as the minting Worker states
   * it. Offered so the deposit tool can show it — and compare it with the pin
   * the person was given, because a coordinator is exactly what would swap it.
   *
   * @returns {Promise<{ ok: boolean, key?: string, error?: { code: string }, text?: string }>}
   */
  async claudeLoginKey() {
    const r = await this.#askMinterClaude('key', {});
    return r.ok && typeof r.key === 'string' && SEAL_KEY_RE.test(r.key)
      ? { ok: true, key: r.key }
      : { ok: false, error: { code: String(r.error?.code || 'refused') }, text: String(r.text || 'The minting Worker has no deposit key.') };
  }

  /**
   * A person deposits, replaces or forgets their Claude login.
   *
   * The body is sealed on their computer to the minting Worker's key, and this
   * carries it through unread. Whose login it is comes from GitHub, inside the
   * seal, and is the minter's to decide. The requester goes with it, and the
   * minter keeps it as the one fleet account whose runners may be handed the
   * login (#onRunnerClaude); it is also recorded, so the fleet's events say
   * which member made a deposit for which GitHub account.
   *
   * @param {{ email?: string|null }|null} requester @param {any} body
   * @returns {Promise<Record<string, unknown>>}
   */
  async depositClaudeLogin(requester, body) {
    const sealed = body?.sealed;
    if (!sealed || typeof sealed !== 'object' || JSON.stringify(sealed).length > 8192) {
      return { ok: false, error: { code: 'bad_params' }, text: 'That is not a sealed Claude login.' };
    }
    const r = await this.#askMinterClaude('deposit', { sealed: { epk: sealed.epk, iv: sealed.iv, ct: sealed.ct }, email: requester?.email ?? null });
    if (r.ok) this.#vaultChanged();
    this.record({
      event: r.ok ? (r.forgotten ? 'claude.forgotten' : 'claude.deposited') : 'claude.deposit-refused',
      actor: requester?.email ?? null,
      text: r.ok
        ? `${requester?.email ?? 'someone'} ${r.forgotten ? 'forgot' : 'deposited'} the Claude login for GitHub account ${r.login}`
        : `${requester?.email ?? 'someone'}’s Claude login was refused: ${r.text || 'no reason given'}`,
    });
    return r.ok
      ? { ok: true, login: String(r.login || ''), forgotten: r.forgotten === true, text: String(r.text || '') }
      : { ok: false, error: { code: String(r.error?.code || 'refused') }, text: String(r.text || 'The minting Worker refused it.') };
  }

  /**
   * Everything a client can see about the fleet.
   *
   * FILTERED FOR WHOEVER IS ASKING, which it was not. This route returned
   * every host's health blob verbatim — and that blob carries, for every
   * session on every box, the name, the title, the working directory, who
   * created it, whose account it runs on, and the live prompt text
   * (`sidecar.js` health). So the visibility filter on `list` was being
   * enforced one route over while this one handed the whole fleet's work to
   * any member who asked.
   *
   * Topology is NOT filtered — which machines exist, what state they are in,
   * what code they run. A member needs the host picker to work, and the
   * existence of a box is not somebody's private information. What is private
   * is what is running on it.
   *
   * @param {{ email?: string|null, admin?: boolean }|null} [requester]
   */
  snapshot(requester = null) {
    const actsFor = this.#actsFor(requester);
    const startsAs = this.#startsAs(requester);
    // WHOSE EACH PERSON'S SITES ARE, for whoever administers a box: a box
    // names a person by tag (egressSeenBy), and the address is this
    // coordinator's to put back. Only worked out when some box reported any.
    const people = this.registry.list().some((h) => h?.health?.egressSeen || h?.health?.egressAllowed) ? this.#peopleByOwner() : new Map();
    return {
      protocol: PROTOCOL_VERSION,
      // WHETHER EACH CAN TAKE A NEW SESSION FROM THIS PERSON NOW, by the rule
      // placement uses, so New session › Where offers only the machines a
      // start would reach (C-2): not one that is not reporting or degraded,
      // not somebody else's temporary machine, and never a pool's own
      // machine, which runs no sessions and says so (`holder`), and which
      // pool it holds (`holds`, and `holdsKind`), for the person whose pool
      // it is, so its row can name the hypervisor and its page can offer
      // Make it again for that pool (holdsFor).
      //
      // AND WHETHER THIS PERSON ADMINISTERS IT, by the rule placement refuses
      // with (hosts.js administers), so a machine's releases, image, labels,
      // update and reboot are drawn only where they do something (C-2): every
      // machine for the admin, a member's only on one that acts for them
      // alone. Read from the registry entry, which carries `actsFor`; list()
      // leaves it out. A coordinator too old to send it omits it, and absent
      // is cannot-tell.
      // AND WHICH OF THE MEMBERS THEY MAY ACT FOR ARE SIGNED IN TO WHICH ENGINE
      // ON IT (health `engineSignins`, signinsSeenBy), so a member's
      // Credentials can say "Signed in on ops-box" and nobody else is shown
      // it.
      hosts: this.registry.list().map((h) => ({
        ...withSendFacts(withEgressFacts(withTreeFacts(visibleHost(h, requester, this.registry.hosts.get(h.hostId), actsFor, people))), requester, startsAs),
        takesSessions: takesSessions(h, requester, this.registry.hosts.get(h.hostId)),
        administers: administers(this.registry.hosts.get(h.hostId), requester),
        ...(runsNoSessions(h.hostId) ? { holder: true, ...holdsFor(this.registry.hosts.get(h.hostId), requester) } : {}),
        // A LASTING MACHINE (v32): where it was made, for its page's
        // "Lasting machine" fact and its Remove (lastingOn).
        ...lastingOn(this.hostIds.get(h.hostId), requester),
      })),
      devices: this.devices.size,
      events: visibleEvents(this.events.slice(-20), requester),
      // WHETHER THIS FLEET CAN START A MACHINE, so a phone offers the button
      // on exactly the fleets where it does something. `provision` refuses
      // with a sentence when no runner repository is configured, and that
      // sentence is right for an agent that just asked — but a button that
      // answers "an operator sets FLEETWRIGHT_RUNNER_REPO" is a dead control
      // on every fleet that has not, which is most of them. The repository
      // name is not a secret: it is where the runner workflows live, and the
      // host it dispatches from names it in every refusal already.
      //
      // NULL IS AN ANSWER HERE, not cannot-tell: this coordinator knows it has
      // nowhere to start a machine. A coordinator too old to send the field
      // omits it, which decodes to the same nothing and is right as well.
      //
      // AND WHOSE: a person with their own runner repository sees theirs,
      // everybody else the fleet's. `own` tells a screen which it is, so the
      // setting shows what is in effect rather than what is typed.
      runners: this.#runnersFor(requester),
      // THE MACHINE IMAGES THIS PERSON CAN START A VM FROM, one per image,
      // with the boxes that can make it. Only theirs: an image is offered by
      // a box holding a pool token from somebody's vault, and it is that
      // somebody's pool. Empty is an answer (no box holds one of yours);
      // a coordinator too old to send it omits it, which reads the same.
      vmImages: this.vmImagesFor(requester),
      // AND THE MACHINES ALREADY MADE FROM THEM, as the boxes holding the pool
      // saw them on their last look: what each is, where, its address, and
      // when it ends, so a machine's page can show it and offer what can be
      // done to it (`vmctl`). Only the person's own.
      vmMachines: this.vmMachinesFor(requester),
      // AND EVERY HYPERVISOR THEY ARE ON, of either kind, with what each box
      // holding it saw: the phone's one Hypervisors page. Empty is an answer.
      hypervisors: this.hypervisorsFor(requester),
      // WHAT THIS PERSON KEEPS READY, and how many are: null is keeping none.
      vmStandby: this.vmStandbyFor(requester),
      // AND HOW EACH POOL'S EDGE ROUTERS ARE, as the box watching them last
      // read them: which holds the gateway address, whether each answers
      // names, and what they said lately. Only the person's own pools.
      vmEdges: this.vmEdgesFor(requester),
    };
  }

  /**
   * The machines on a person's pools, by what the boxes holding them reported
   * (health `xo[].machines`), one per name.
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester
   * @returns {Array<Record<string, any>>}
   */
  vmMachinesFor(requester) {
    const email = String(requester?.email || '').toLowerCase();
    if (!email) return [];
    /** @type {Map<string, Record<string, any>>} */
    const found = new Map();
    // A NUMBER OR CANNOT TELL: `Number(null)` is 0, which would say a machine
    // that did not report its end ended at the epoch.
    const num = (/** @type {unknown} */ v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
    // WHAT IT SENT AND RECEIVED, as the hypervisor counted it: bytes a second,
    // one point an interval, oldest first. Bounded, and every point a real
    // count or null for a gap, never a 0 the pool did not say.
    const series = (/** @type {unknown} */ a) =>
      Array.isArray(a) && a.length <= MAX_NET_POINTS ? a.map((v) => (num(v) === null ? null : Math.round(/** @type {number} */ (v)))) : null;
    const netOf = (/** @type {any} */ n) => {
      const interval = num(n?.interval);
      const rx = series(n?.rx);
      const tx = series(n?.tx);
      if (!interval || interval > 86_400 || !rx || !tx || rx.length !== tx.length || num(n?.end) === null) return null;
      return { interval, end: n.end, rx, tx };
    };
    for (const host of this.registry.reachable()) {
      if (host.ephemeral || !Array.isArray(host.health?.xo)) continue;
      for (const e of xoFor(host, email)) {
        if (!Array.isArray(e?.machines)) continue;
        for (const m of e.machines) {
          const name = String(m?.name || '');
          if (!/^vm-[0-9a-f]{12}$/.test(name) || found.has(name)) continue;
          found.set(name, {
            name,
            vm: XO_UUID_RE.test(String(m.vm)) ? String(m.vm) : null,
            state: typeof m.state === 'string' ? m.state.slice(0, 20) : null,
            ip: typeof m.ip === 'string' ? m.ip.slice(0, 45) : null,
            until: num(m.until),
            madeAt: num(m.madeAt),
            cpus: Number.isInteger(m.cpus) ? m.cpus : null,
            memory: num(m.memory),
            image: typeof m.image === 'string' ? m.image.slice(0, 80) : null,
            network: typeof m.network === 'string' ? m.network.slice(0, 80) : null,
            net: netOf(m.net),
            // The group network it is also on, and its address there.
            group: typeof m.group === 'string' ? m.group.slice(0, 80) : null,
            // The lab it is in, by its network's name, and whether that lab is
            // open to the internet or reaches only the fleet and Claude. Null
            // is in no lab (a box from before labs says nothing, and so did
            // not put it in one).
            lab: m.lab && typeof m.lab === 'object' && isLabName(m.lab.name) && typeof m.lab.open === 'boolean' ? { name: String(m.lab.name), open: m.lab.open } : null,
            groupIp: typeof m.groupIp === 'string' && /^10\.200\.\d{1,3}\.\d{1,3}$/.test(m.groupIp) ? m.groupIp : null,
            address: String(e.address || ''),
            // WHICH HYPERVISOR, and on Proxmox VE the node and number its own
            // console is opened by (`?console=kvm&vmid=&node=`): the phone
            // linked Xen Orchestra's page for a Proxmox machine without them.
            kind: placeKind(e),
            // WHICH BOX, for a container on a box of the person's own
            // (docs/api-engines.md), named in `provider`: its page says it is
            // on that box, and offers neither a console nor a restart.
            provider: placeProvider(e),
            own: placeOwn(e),
            node: /** @type {any} */ (e).kind === 'proxmox' && typeof m.node === 'string' && /^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/.test(m.node) ? m.node : null,
            vmid: /** @type {any} */ (e).kind === 'proxmox' && Number.isInteger(m.vmid) && m.vmid >= 100 && m.vmid <= 999_999_999 ? m.vmid : null,
            hosts: [host.hostId],
            // Kept ready and not yet taken by a session.
            standby: this.vmStandby.isKept(name),
          });
        }
      }
    }
    return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Work a machine on a person's pool: asked of each box holding one of
   * their pools in turn, the ones that last saw the machine first, until one
   * finds it. Only its owner may ask: a machine that enrolled is checked
   * against its enrolment, and the box checks its own pools again.
   *
   * @param {any} spec @param {Record<string, any>} params
   */
  async #vmctl(spec, params) {
    const owner = String(spec.requester?.email || '').toLowerCase();
    if (!owner) return { ok: false, error: { code: 'not_signed_in' }, text: 'A machine is worked by the person it belongs to, so this needs a signed-in identity.' };
    const name = String(params.name || '');
    const enrolled = this.hostIds.get(name);
    if (enrolled && String(enrolled.owner || '').toLowerCase() !== owner) {
      return { ok: false, error: { code: 'not_yours' }, text: `${name} is somebody else’s machine.` };
    }
    if (params.action === 'extend' && params.minutes === undefined) return { ok: false, error: { code: 'bad_params' }, text: 'Say how many minutes longer.' };
    if (params.action === 'resize' && params.cpus === undefined && params.memory === undefined) {
      return { ok: false, error: { code: 'bad_params' }, text: 'Say how many vCPUs, or how much memory.' };
    }
    /** @type {Array<{ host: any, seen: boolean }>} */
    const holders = [];
    for (const host of this.registry.reachable()) {
      if (host.ephemeral || !Array.isArray(host.health?.xo)) continue;
      const mine = xoFor(host, owner);
      if (!mine.length) continue;
      const seen = mine.some((/** @type {any} */ e) => Array.isArray(e?.machines) && e.machines.some((/** @type {any} */ m) => m?.name === name));
      holders.push({ host, seen });
    }
    holders.sort((a, b) => Number(b.seen) - Number(a.seen) || Number(holds(b.host, owner)) - Number(holds(a.host, owner)) || a.host.hostId.localeCompare(b.host.hostId));
    if (!holders.length) {
      return { ok: false, error: { code: 'no_hosts' }, text: 'No connected machine manages one of your pools, so nothing can reach that machine.' };
    }
    this.record({ event: 'vm.control', actor: spec.actor ?? null, text: `${owner} asked to ${params.action} ${name}` });
    /** @type {string[]} */
    const skipped = [];
    let askedAny = false;
    for (const { host } of holders) {
      if (this.#cannotCarry(host, spec)) {
        skipped.push(`${host.hostId} (needs updating)`);
        continue;
      }
      askedAny = true;
      let answer;
      try {
        answer = explainUnknownVerb(await this.send(host, { ...spec, params }), host);
      } catch (e) {
        skipped.push(`${host.hostId} (${/** @type {Error} */ (e).message})`);
        continue;
      }
      // NOT ON THIS BOX'S POOLS, or the pool could not be reached: the next
      // box may hold the pool it is on. Anything else is the answer.
      if (answer?.ok === false && (answer.unreachable === true || answer.notHere === true)) {
        skipped.push(`${host.hostId} (${answer.text || 'not there'})`);
        continue;
      }
      return { ...answer, hostId: host.hostId };
    }
    // NOT ASKED IS NOT "COULD NOT FIND". When every holder was too old to be
    // sent this, no box looked, and saying none could find the machine told
    // the person to look for it (C-5). What is known is what each needs.
    if (!askedAny) {
      return {
        ok: false,
        error: { code: 'host_outdated' },
        text: `None of the machines managing your pools is new enough to work ${name}: ${skipped.join(', ')}. Update one and ask again.`,
      };
    }
    return { ok: false, error: { code: 'not_found' }, text: `No machine managing your pools could find ${name}: ${skipped.join(', ')}.` };
  }

  /**
   * A pool's page for a phone that cannot reach it (`xolook`, `xoact`), asked
   * of the boxes that reported holding THIS person's token for THIS address:
   * the ones that last reached it first, then the rest, until one answers.
   * docs/manage.md, "From away".
   *
   * ONLY THE POOL'S OWNER, and only a pool by the address it is kept under:
   * a box answers for the token it holds, so asking a box that holds somebody
   * else's would be asking it to read their pool. The box checks again.
   *
   * @param {any} spec @param {Record<string, any>} params
   */
  async #poolPage(spec, params) {
    const owner = String(spec.requester?.email || '').toLowerCase();
    if (!owner) return { ok: false, error: { code: 'not_signed_in' }, text: 'A pool\u2019s page is read by the person whose pool it is, so this needs a signed-in identity.' };
    const address = String(params.address || '');
    if (spec.verb === 'xoact') {
      const checked = xoActionArgs(String(params.method || ''), params.args);
      if (!checked.ok) return { ok: false, error: { code: 'bad_params' }, text: checked.error };
    }
    /** @type {Array<{ host: any, reached: boolean }>} */
    const holders = [];
    for (const host of this.registry.reachable()) {
      if (host.ephemeral || !Array.isArray(host.health?.xo)) continue;
      const entry = xoFor(host, owner).find((/** @type {any} */ e) => String(e?.address || '') === address);
      if (entry) holders.push({ host, reached: entry.reachable === true });
    }
    if (!holders.length) {
      return {
        ok: false,
        error: { code: 'no_hosts' },
        text: `No connected machine holds your token for ${address}, so the fleet cannot reach it for you. A machine you approved in your vault for it holds one once it is connected.`,
      };
    }
    holders.sort((a, b) => Number(b.reached) - Number(a.reached) || a.host.hostId.localeCompare(b.host.hostId));
    if (spec.verb === 'xoact') this.record({ event: 'xo.act', actor: spec.actor ?? null, text: `${owner} asked for ${params.method} on ${address}` });
    /** @type {string[]} */
    const skipped = [];
    let askedAny = false;
    for (const { host } of holders) {
      if (this.#cannotCarry(host, spec)) {
        skipped.push(`${host.hostId} (needs updating)`);
        continue;
      }
      askedAny = true;
      let answer;
      try {
        // AS THE OWNER CHECKED ABOVE: the box picks the token by the actor,
        // so the actor is the person this was checked for, whatever came in.
        answer = explainUnknownVerb(await this.send(host, { ...spec, actor: owner, params }), host);
      } catch (e) {
        skipped.push(`${host.hostId} (${/** @type {Error} */ (e).message})`);
        continue;
      }
      // THIS BOX COULD NOT REACH THE POOL EITHER, or no longer holds the
      // token: the next one may. Anything else is the answer, a refusal from
      // Xen Orchestra included, because another box would be refused the same.
      if (answer?.ok === false && (answer.unreachable === true || answer.notHere === true)) {
        skipped.push(`${host.hostId} (${answer.text || 'not there'})`);
        continue;
      }
      return { ...answer, hostId: host.hostId };
    }
    // NOT ASKED IS NOT "COULD NOT REACH": with every holder too old for the
    // verb, none tried, and "could not reach" sent the person to check the
    // pool's network (C-5). What is known is that the boxes need updating.
    if (!askedAny) {
      return {
        ok: false,
        error: { code: 'host_outdated' },
        text: `None of the machines holding your token for ${address} is new enough to show its page from away, so none was asked: ${skipped.join('; ')}. Update one and ask again.`,
      };
    }
    return { ok: false, error: { code: 'unreachable' }, text: `None of the machines holding your token could reach ${address}: ${skipped.join('; ')}.` };
  }

  /**
   * How a person's pools' edge routers are, by what the boxes watching them
   * reported (health `xo[].edges`, src/fleet/host/edge-watch.js): one entry a
   * pool. When two boxes watch the same one, the report from the box that saw
   * more of its routers wins, and the fresher of two that saw as much.
   *
   * SEEN, NOT FRESHEST, FIRST. A box that holds the pool's key but has no way
   * to the routers (a cloud runner, a box on another network) reports both as
   * cannot tell every thirty seconds, and the freshest report used to be
   * that one, hiding the box on the routers' network that read them and was
   * sent their logs. Seen a router is reached or not (its API answered, or
   * it refused something that showed it was there) or heard from (its syslog
   * reached the box). Only connected boxes report here, so a box that saw
   * them and then went away stops counting.
   *
   * CANNOT TELL STAYS CANNOT TELL. Every flag is true, false or null, and a
   * router the box could not read says so in `problem` rather than coming
   * through as down. A pool no box watches is absent, which the phones say
   * as "nothing is watching", never as "fine".
   *
   * MEASURED (edge-router.js, MEASURED): a router built to measure itself
   * also reports its way out's latency and loss, how many names Unbound
   * answered and the lists refused since it started counting, and the names
   * refused most. Each is a number in range or null; the names are names as
   * DNS allows, at most EDGE_REPORT.topBlocked. The box says whether it
   * holds the syslog port (`listening`), so the phone can tell "no log
   * lines" from "could not listen".
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester
   * @returns {Array<{ address: string, hostId: string, at: number, listening: boolean|null, routers: Array<Record<string, any>>, events: Array<Record<string, any>> }>}
   */
  vmEdgesFor(requester) {
    const email = String(requester?.email || '').toLowerCase();
    if (!email) return [];
    const flag = (/** @type {unknown} */ v) => (typeof v === 'boolean' ? v : null);
    const when = (/** @type {unknown} */ v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : null);
    const text = (/** @type {unknown} */ v, /** @type {number} */ max) => (typeof v === 'string' && v.trim() ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max) : null);
    const num = (/** @type {unknown} */ v, /** @type {number} */ max) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? v : null);
    const count = (/** @type {unknown} */ v) => (Number.isInteger(v) && /** @type {number} */ (v) >= 0 && /** @type {number} */ (v) < 1_000_000_000 ? /** @type {number} */ (v) : null);
    // Memory in bytes: a whole number above none and up to a tebibyte.
    const bytes = (/** @type {unknown} */ v) => (Number.isInteger(v) && /** @type {number} */ (v) > 0 && /** @type {number} */ (v) <= 1024 ** 4 ? /** @type {number} */ (v) : null);
    /** @type {Map<string, { address: string, hostId: string, at: number, listening: boolean|null, routers: Array<Record<string, any>>, events: Array<Record<string, any>>, seen: number }>} */
    const found = new Map();
    for (const host of this.registry.reachable()) {
      if (host.ephemeral || !Array.isArray(host.health?.xo)) continue;
      for (const e of xoFor(host, email)) {
        if (!e?.edges || typeof e.edges !== 'object') continue;
        const address = String(e.address || '');
        const at = when(e.edges.at);
        if (!address || at === null) continue;
        const routers = (Array.isArray(e.edges.routers) ? e.edges.routers : [])
          .filter((/** @type {any} */ r) => EDGE_REPORT.name.test(String(r?.name || '')))
          .slice(0, 2)
          .map((/** @type {any} */ r) => ({
            name: String(r.name),
            address: typeof r.address === 'string' && /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(r.address) ? r.address : null,
            reached: flag(r.reached),
            role: EDGE_REPORT.roles.includes(r.role) ? r.role : null,
            dns: flag(r.dns),
            gateway: flag(r.gateway),
            leases: Number.isInteger(r.leases) && r.leases >= 0 && r.leases < 100_000 ? r.leases : null,
            // A minute's latency and all of it lost are the most dpinger can say.
            delay: num(r.delay, 60_000),
            loss: num(r.loss, 100),
            answered: count(r.answered),
            blocked: count(r.blocked),
            since: when(r.since),
            topBlocked: Array.isArray(r.topBlocked)
              ? r.topBlocked
                  .filter((/** @type {any} */ t) => typeof t?.name === 'string' && t.name.length <= 253 && EDGE_REPORT.hostname.test(t.name) && count(t.count) !== null)
                  .slice(0, EDGE_REPORT.topBlocked)
                  .map((/** @type {any} */ t) => ({ name: String(t.name), count: /** @type {number} */ (count(t.count)) }))
              : null,
            heardAt: when(r.heardAt),
            problem: text(r.problem, 200),
            // HOW MUCH MEMORY IT HAS, AND HOW MUCH IT NEEDS, as the box read
            // its hypervisor and as the box would build it. Asked for as
            // "prompt users to one click fix": a router with less than it
            // needs crashes, and the phone can only say so with both. Null
            // is not read (or a box from before it said), never "none".
            memory: bytes(r.memory),
            needs: bytes(r.needs),
          }));
        const events = (Array.isArray(e.edges.events) ? e.edges.events : [])
          .slice(-EDGE_REPORT.events)
          .filter((/** @type {any} */ v) => when(v?.at) !== null && EDGE_REPORT.name.test(String(v?.router || '')) && EDGE_REPORT.kinds.includes(v?.kind) && text(v?.text, EDGE_REPORT.text))
          .map((/** @type {any} */ v) => ({ at: /** @type {number} */ (when(v.at)), router: String(v.router), kind: String(v.kind), text: /** @type {string} */ (text(v.text, EDGE_REPORT.text)) }));
        const seen = routers.filter((r) => r.reached !== null || r.heardAt !== null).length;
        const have = found.get(address);
        if (have && (have.seen > seen || (have.seen === seen && have.at >= at))) continue;
        found.set(address, { address, hostId: host.hostId, at, listening: flag(e.edges.listening), routers, events, seen });
      }
    }
    return [...found.values()].map(({ seen: _, ...e }) => e).sort((a, b) => a.address.localeCompare(b.address));
  }

  /**
   * The machine images a person can start a VM from, by what the boxes
   * holding their pools' tokens reported (health `xo`, src/fleet/host/xo-pools.js).
   *
   * @param {{ email?: string|null, admin?: boolean }|null} requester
   * @returns {Array<{ template: string, name: string, pool: string|null, poolName: string|null, address: string, kind: 'xo'|'proxmox'|'sandbox', provider: string|null, own: boolean, hosts: string[], networks: Array<{ id: string, name: string }>, groups: Array<{ id: string, name: string }>, labs: LabOffer[], nested?: string|null, nestedWhy?: string|null, nestedNode?: string|null, disk?: number|null }>}
   */
  vmImagesFor(requester) {
    const email = String(requester?.email || '').toLowerCase();
    if (!email) return [];
    /** @type {Map<string, { template: string, name: string, pool: string|null, poolName: string|null, address: string, kind: 'xo'|'proxmox'|'sandbox', provider: string|null, own: boolean, hosts: string[], networks: Array<{ id: string, name: string }>, groups: Array<{ id: string, name: string }>, labs: LabOffer[], nested?: string|null, nestedWhy?: string|null, nestedNode?: string|null, disk?: number|null }>} */
    const found = new Map();
    for (const h of this.#vmHolders(email, null)) {
      for (const entry of h.entries) {
        for (const image of entry.images) {
          const have = found.get(image.id);
          if (have) {
            if (!have.hosts.includes(h.host.hostId)) have.hosts.push(h.host.hostId);
            // NESTED FROM WHICHEVER BOX COULD TELL: one from before v32 says
            // nothing, which is not "no".
            const told = /** @type {any} */ (image);
            const kept = /** @type {any} */ (have);
            if (kept.nested === null && told.nested) Object.assign(kept, { nested: told.nested, nestedWhy: told.nestedWhy, nestedNode: told.nestedNode });
            if (kept.disk === null && told.disk) kept.disk = told.disk;
            // A LAB ANOTHER BOX SAW counts too: one box may predate labs, or
            // have looked more recently. Taken by either is taken.
            for (const l of this.#labsOf(entry, image.pool)) {
              const known = have.labs.find((x) => x.id === l.id);
              if (!known) have.labs.push(l);
              else known.free = known.free && l.free;
            }
            have.labs.sort((a, b) => a.name.localeCompare(b.name));
            continue;
          }
          found.set(image.id, {
            template: image.id,
            name: image.name,
            pool: image.pool,
            poolName: image.poolName,
            address: entry.address,
            kind: entry.kind,
            provider: entry.provider,
            own: entry.own,
            hosts: [h.host.hostId],
            // THE NETWORKS IT CAN GO ON besides the uplink: the pool's, that
            // the fleet may use, for "reachable from my network".
            networks: entry.networks.filter((/** @type {any} */ n) => !n.group && !n.lab && !isLabName(n.name) && (!image.pool || !n.pool || n.pool === image.pool)).map((/** @type {any} */ n) => ({ id: n.id, name: n.name })),
            // THE GROUP NETWORKS, apart: a machine joins one as well as its
            // own network, to reach the others in its group.
            groups: entry.networks.filter((/** @type {any} */ n) => n.group && (!image.pool || !n.pool || n.pool === image.pool)).map((/** @type {any} */ n) => ({ id: n.id, name: n.name })),
            // AND THE LABS (docs/hypervisors.md, "Labs"): the pool's lab
            // networks on its edge router, each open or closed, and whether
            // one is free now. A box from before labs reports none, and its
            // lab networks are not offered as ordinary ones either.
            labs: this.#labsOf(entry, image.pool),
            // WHETHER A LASTING MACHINE CAN BE MADE FROM IT (v32): its
            // machines can have nested virtualization (`yes`), cannot
            // (`no`, and why), or nobody could tell (null). And its disk.
            nested: /** @type {any} */ (image).nested ?? null,
            nestedWhy: /** @type {any} */ (image).nestedWhy ?? null,
            nestedNode: /** @type {any} */ (image).nestedNode ?? null,
            disk: /** @type {any} */ (image).disk ?? null,
          });
        }
      }
    }
    return [...found.values()].sort((a, b) => a.name.localeCompare(b.name) || a.template.localeCompare(b.template));
  }

  /**
   * EVERY HYPERVISOR OF A PERSON'S, OF EITHER KIND, as the boxes holding its
   * token last saw it: for the one Hypervisors page on the phone. Asked for:
   * "unify the two hypervisor pages". A Proxmox VE cluster's token lives in
   * the vault and on the boxes alone, so the phone has no other way to know
   * one exists, or that no box can use it.
   *
   * ONE ROW PER HYPERVISOR, and under it every box that holds it and what
   * that box saw: answered, did not answer and why, or cannot tell yet.
   * `reachable` is the box's word; null is "has not looked yet", never "no"
   * (C-5). A person's own only, as placement believes it (xoFor).
   *
   * @param {{ email?: string|null }|null} requester
   * @returns {HypervisorRow[]}
   */
  hypervisorsFor(requester) {
    const email = String(requester?.email || '').toLowerCase();
    if (!email) return [];
    const text = (/** @type {any} */ v, /** @type {number} */ n) => (typeof v === 'string' && v ? v.slice(0, n) : null);
    /** @typedef {{ hostId: string, holder: boolean, images: any[], diskResize: boolean|null }} LastingAsk */
    /** @type {Map<string, HypervisorRow & { imageIds: Set<string>, machineNames: Set<string>, lastingSeen: Map<string, any>|null, reached: boolean, asks: LastingAsk[] }>} */
    const found = new Map();
    for (const host of this.registry.reachable()) {
      if (host.ephemeral || !Array.isArray(host.health?.xo)) continue;
      // THE BOX'S OWN WORDS, so read as `any` and checked field by field.
      for (const e of /** @type {any[]} */ (xoFor(host, email))) {
        const address = String(e?.address || '');
        if (!address || address.length > 260) continue;
        const kind = placeKind(e);
        const key = `${kind} ${address}`;
        let row = found.get(key);
        if (!row) {
          row = {
            address, kind, provider: placeProvider(e), own: placeOwn(e), boxes: [], pools: [], version: null, supported: null, fenced: null, images: 0, machines: 0, holder: null, edge: null,
            lasting: null, lastingBy: null, lastingWhy: null, nested: null, diskResize: null,
            imageIds: new Set(), machineNames: new Set(), lastingSeen: null, reached: false, asks: [],
          };
          found.set(key, row);
        }
        // WHY NOT, where a box said: one that could not reach the place, or a
        // box of the person's own that has no image to offer yet (it is
        // building one, or the build failed), which it can be while reached.
        row.boxes.push({ hostId: host.hostId, reachable: typeof e.reachable === 'boolean' ? e.reachable : null, problem: e.reachable === false || placeOwn(e) ? text(e.problem, 200) : null });
        // A LASTING MACHINE (v32): the ones each box saw, from a box that
        // speaks 32 only, and which boxes could be asked to make one.
        const lastingBox = Number(host.health?.protocol) >= LASTING_PROTOCOL;
        if (e.reachable === true) row.reached = true;
        if (lastingBox && Array.isArray(e.lasting)) {
          row.lastingSeen ??= new Map();
          for (const m of e.lasting.slice(0, 64)) {
            const shaped = lastingMachineShape(m);
            if (shaped && !row.lastingSeen.has(shaped.name)) row.lastingSeen.set(shaped.name, shaped);
          }
        }
        if (lastingBox && e.reachable === true) {
          row.asks.push({ hostId: host.hostId, holder: e.holder === true, images: Array.isArray(e.images) ? e.images.filter((/** @type {any} */ i) => XO_UUID_RE.test(String(i?.id))) : [], diskResize: typeof e.diskResize === 'boolean' ? e.diskResize : null });
        }
        for (const p of Array.isArray(e.pools) ? e.pools.slice(0, 32) : []) {
          const name = text(p?.name ?? p?.name_label, 80);
          if (name && !row.pools.includes(name)) row.pools.push(name);
        }
        row.version ??= text(e.version, 20);
        // TRUE FROM ANY BOX THAT COULD TELL, false only when one said so and
        // none said otherwise, null when none could tell.
        if (typeof e.supported === 'boolean') row.supported = row.supported === true || e.supported;
        if (typeof e.fenced === 'boolean') row.fenced = row.fenced === true || e.fenced;
        for (const i of Array.isArray(e.images) ? e.images : []) if (typeof i?.id === 'string') row.imageIds.add(i.id);
        for (const m of Array.isArray(e.machines) ? e.machines : []) if (typeof m?.name === 'string') row.machineNames.add(m.name);
        // ITS OWN MACHINE (docs/proxmox.md, "A machine of its own"): false
        // only from a box that looked and saw none, null when none said, and
        // running when any box saw it up.
        if (Array.isArray(e.holders)) {
          const h = e.holders.find((/** @type {any} */ x) => typeof x?.name === 'string' && x.name);
          if (h) {
            const was = row.holder || null;
            row.holder = { name: text(h.name, 80) ?? '', running: Boolean(was?.running) || h.running === true };
          } else row.holder ??= false;
        }
        // ITS EDGE ROUTER (docs/proxmox.md, "The edge router"), said the same
        // way: false only from a box that looked, running when any saw it up,
        // and a pair when a box saw two of them by name (docs/proxmox.md,
        // "Two of them"), which is what the setup's Make it again keeps.
        if (Array.isArray(e.edges)) {
          const named = e.edges.filter((/** @type {any} */ x) => typeof x?.name === 'string' && x.name);
          const r = named[0];
          if (r) {
            const was = row.edge || null;
            const pair = new Set(named.map((/** @type {any} */ x) => x.name)).size >= 2;
            row.edge = { running: Boolean(was?.running) || named.some((/** @type {any} */ x) => x.running === true), blocks: Boolean(was?.blocks) || r.blocks === true, pair: Boolean(was?.pair) || pair };
          } else row.edge ??= false;
        }
      }
    }
    return [...found.values()]
      .map(({ imageIds, machineNames, lastingSeen, reached, asks, ...row }) => ({
        ...row,
        boxes: row.boxes.sort((a, b) => a.hostId.localeCompare(b.hostId)),
        images: imageIds.size,
        machines: machineNames.size,
        ...this.#lastingRow(email, row, lastingSeen, reached, asks),
      }))
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.address.localeCompare(b.address));
  }

  /**
   * A HYPERVISOR'S LASTING MACHINES (v32), for its page: the ones the boxes
   * saw, each with whether it has joined; which box a phone signs a new one
   * for (`lastingBy`); and why none can be made (`lastingWhy`), which is
   * what the page says in place of the button (C-2).
   *
   *  - `lasting` is null when no box that speaks 32 said, which is cannot
   *    tell and draws no section; `[]` is that it has none.
   *  - `lastingBy` is the box to ask: one that speaks 32 and reached the
   *    hypervisor on its last look, the pool's own machine first, then by
   *    name, as #vmHolders orders them. It stays set while a machine cannot
   *    be made, because removing one still needs a box to ask.
   *  - `lastingWhy`: `unreachable` (no box reached it), `outdated` (none that
   *    reached it speaks 32), `no_image` (it has no image), `nested_off`,
   *    `nested_unknown` or `no_hvm` (no image's machines can be shown to run
   *    microVMs), or null. A box of the person's own is never a hypervisor,
   *    so it has none of this.
   *  - `nested`, the row's own: the image a machine would be made from.
   *
   * @param {string} email @param {{ kind: string, address: string }} row
   * @param {Map<string, any>|null} seen
   * @param {boolean} reached @param {Array<{ hostId: string, holder: boolean, images: any[], diskResize: boolean|null }>} asks
   */
  #lastingRow(email, row, seen, reached, asks) {
    if (row.kind === 'sandbox') return {};
    const joinedOf = (/** @type {string} */ name) => {
      const h = this.hostIds.get(name);
      if (!h?.madeOn || h.madeOn.address !== row.address || emailOf(h.enrolledBy) !== email) return 'no';
      return h.revokedAt ? 'revoked' : 'yes';
    };
    const lasting = seen ? [...seen.values()].sort((a, b) => a.name.localeCompare(b.name)).map((m) => ({ ...m, joined: joinedOf(m.name) })) : null;
    const by = [...asks].sort((a, b) => Number(b.holder) - Number(a.holder) || a.hostId.localeCompare(b.hostId))[0] ?? null;
    const images = (by?.images ?? []).map((/** @type {any} */ i) => nestedOf(i));
    const able = images.find((i) => i.nested === 'yes');
    const first = able ?? images.find((i) => i.nestedWhy) ?? images[0] ?? null;
    /** @type {string|null} */
    let why = null;
    if (!by) why = !reached ? 'unreachable' : 'outdated';
    else if (!images.length) why = 'no_image';
    else if (!able) why = images.some((i) => i.nestedWhy === 'no_hvm') ? 'no_hvm' : images.some((i) => i.nestedWhy === 'node_off' || i.nested === 'no') ? 'nested_off' : 'nested_unknown';
    return {
      lasting,
      lastingBy: by?.hostId ?? null,
      lastingWhy: why,
      nested: first ? { state: first.nested, why: first.nestedWhy, node: first.nestedNode, vendor: first.nestedVendor } : null,
      diskResize: by?.diskResize ?? null,
    };
  }

  /**
   * A pool's labs as a person is offered them: each lab network the box
   * reported in that pool, open or closed, and whether it is free. FREE IS
   * KNOWN, never assumed: a lab the box could not say was empty, or one a
   * machine was asked for on a moment ago and has not been seen on yet, is
   * not free.
   *
   * @param {{ networks: any[] }} entry @param {string|null} pool
   * @returns {LabOffer[]}
   */
  #labsOf(entry, pool) {
    const pending = this.#labsAskedFor();
    return entry.networks
      .filter((/** @type {any} */ n) => n.lab && (!pool || !n.pool || n.pool === pool))
      .map((/** @type {any} */ n) => ({ id: n.id, name: n.name, open: n.lab === 'open', free: n.taken === false && !pending.has(n.id) }))
      .sort((/** @type {LabOffer} */ a, /** @type {LabOffer} */ b) => a.name.localeCompare(b.name));
  }

  /**
   * The lab networks a machine was asked for on and not yet reported there,
   * by network id: a lab is held for the asker from the moment the box is
   * asked, so a second ask cannot be sent to the same one before the box has
   * looked again. Forgotten after LAB_HOLD_MS, when the box has long since
   * said.
   *
   * @returns {Map<string, { owner: string, vm: string, at: number, address: string }>}
   */
  #labsAskedFor() {
    const now = this.now();
    const seen = new Set(this.#allVmNames());
    for (const [id, a] of this.labAsks) if (now - a.at > LAB_HOLD_MS || seen.has(a.vm)) this.labAsks.delete(id);
    return this.labAsks;
  }

  /** Every machine name any box holding a pool reported. @returns {string[]} */
  #allVmNames() {
    /** @type {string[]} */
    const out = [];
    for (const host of this.registry.reachable()) {
      if (host.ephemeral || !Array.isArray(host.health?.xo)) continue;
      for (const e of host.health.xo) for (const m of Array.isArray(e?.machines) ? e.machines : []) if (typeof m?.name === 'string') out.push(m.name);
    }
    return out;
  }

  /**
   * How many labs a person holds on one Xen Orchestra: their machines the
   * boxes saw in a lab there, and the ones asked for there and not yet seen.
   * Counted by Xen Orchestra and not by pool, because a machine reports its
   * lab by name and each pool numbers its labs from 1.
   *
   * @param {string} owner @param {string} address
   */
  #labsHeldBy(owner, address) {
    const seen = this.vmMachinesFor({ email: owner }).filter((m) => m.lab && m.address === address).map((m) => m.name);
    const asked = [...this.#labsAskedFor().values()].filter((a) => a.owner === owner && a.address === address && !seen.includes(a.vm)).length;
    return seen.length + asked;
  }

  /**
   * THE MOST LABS ONE PERSON MAY HOLD AT ONCE on the pool a lab is on, as its
   * admin set it in the policy ("Labs per person"), which the box reports on
   * each of the pool's lab networks; and the Xen Orchestra that lab is on.
   * NO LIMIT UNLESS ONE IS SET: a policy from before the setting, or a box
   * from before it, says nothing, and nothing is no limit, never 0. Two boxes
   * that disagree (one has looked since the admin changed it) are held to the
   * smaller.
   *
   * @param {string} owner @param {string} template @param {string} network
   * @returns {{ limit: number|null, address: string }}
   */
  #labLimit(owner, template, network) {
    /** @type {number|null} */
    let limit = null;
    let address = '';
    for (const h of this.#vmHolders(owner, template)) {
      for (const e of h.entries) {
        const n = e.networks.find((x) => x.id === network && x.lab);
        if (!n) continue;
        address ||= e.address;
        if (n.perPerson !== null) limit = limit === null ? n.perPerson : Math.min(limit, n.perPerson);
      }
    }
    return { limit, address };
  }

  /**
   * The permanent boxes that hold one of this person's pool tokens, and what
   * each said its pools have — narrowed to one image when `template` is
   * given. In hostId order, so the same request goes to the same box.
   *
   * A box whose last look at the pool failed (`reachable: false`) is left
   * out, since nothing can be asked of it; with `unreached` it is the only
   * kind listed, for the refusal that says a box holds the pool and could
   * not reach it rather than that nobody holds it.
   *
   * @param {string} email @param {string|null} template @param {{ unreached?: boolean }} [opts]
   * @returns {Array<{ host: any, entries: Array<{ address: string, kind: 'xo'|'proxmox'|'sandbox', provider: string|null, own: boolean, networks: Array<{ id: string, name: string, pool: string|null, group: boolean, lab: 'open'|'closed'|null, taken: boolean|null, perPerson: number|null }>, images: Array<{ id: string, name: string, pool: string|null, poolName: string|null }> }> }>}
   */
  #vmHolders(email, template, { unreached = false } = {}) {
    /** @type {Array<{ host: any, entries: any[] }>} */
    const out = [];
    for (const host of this.registry.reachable()) {
      if (host.ephemeral || !Array.isArray(host.health?.xo)) continue;
      const entries = xoFor(host, email)
        .filter((/** @type {any} */ e) => (unreached ? e?.reachable === false : e?.reachable !== false))
        .map((/** @type {any} */ e) => ({
          address: String(e.address || ''),
          // WHICH HYPERVISOR, as the box said: Proxmox's entries say so
          // (src/fleet/host/pve-pools.js), and an entry that says nothing is
          // Xen Orchestra's, which is every entry from before Proxmox.
          kind: placeKind(e),
          provider: placeProvider(e),
          own: placeOwn(e),
          networks: (Array.isArray(e.networks) ? e.networks : [])
            .filter((/** @type {any} */ n) => XO_UUID_RE.test(String(n?.id)))
            .map((/** @type {any} */ n) => ({
              id: String(n.id),
              name: String(n.name || '').slice(0, 80),
              pool: typeof n.pool === 'string' ? n.pool : null,
              group: n.group === true,
              // A LAB NETWORK: which kind, and whether a machine is on it now,
              // as the box saw. Null for either is cannot tell, never free.
              lab: n.lab === 'open' || n.lab === 'closed' ? n.lab : null,
              taken: typeof n.taken === 'boolean' ? n.taken : null,
              // And how many labs one person may hold on its pool, which the
              // admin sets in the policy: a whole number from 1, or null for
              // no limit, which is also what a box that does not say means.
              perPerson: n.lab && Number.isInteger(n.perPerson) && n.perPerson >= 1 ? n.perPerson : null,
            })),
          images: (Array.isArray(e.images) ? e.images : [])
            .filter((/** @type {any} */ i) => XO_UUID_RE.test(String(i?.id)) && (!template || i.id === template))
            .map((/** @type {any} */ i) => ({
              id: String(i.id),
              name: String(i.name || 'Machine image').slice(0, 80),
              pool: typeof i.pool === 'string' ? i.pool : null,
              poolName: typeof i.poolName === 'string' ? i.poolName.slice(0, 80) : null,
              // WHETHER ITS MACHINES CAN HAVE NESTED VIRTUALIZATION (v32), as
              // the box measured it, and its disk in GiB: what a lasting
              // machine is offered from, and the smallest disk one may have.
              ...nestedOf(i),
              disk: Number.isInteger(i.disk) && i.disk > 0 && i.disk <= 65_536 ? i.disk : null,
            })),
          // WHETHER THE TOKEN MAY CHANGE A DISK'S SIZE (v32): null is not said.
          diskResize: typeof e.diskResize === 'boolean' ? e.diskResize : null,
        }))
        .filter((/** @type {any} */ e) => e.images.length);
      if (entries.length) out.push({ host, entries });
    }
    // THE POOL'S OWN MACHINE FIRST, where it has one: it is there for this,
    // and is up when the laptop that set the pool up is asleep. Any other box
    // holding the token is the fallback, in name order.
    return out.sort((a, b) => Number(holds(b.host, email)) - Number(holds(a.host, email)) || a.host.hostId.localeCompare(b.host.hostId));
  }

  /**
   * A machine from the person's own hypervisor: a ticket for it, the session
   * to start on it when it joins, and the clone asked of a box that holds the
   * pool's token — each such box in turn until one has made it.
   *
   * WHAT DIFFERS FROM A RUNNER is only where the machine comes from. The
   * ticket, the held start and the temporary host it becomes are the same:
   * it enrols itself with the ticket at /api/enroll/vm, under a name derived
   * here from the ticket (`vm-<id>`), owned by the person who asked.
   *
   * @param {any} spec @param {Record<string, any>} params
   */
  async #provisionVm(spec, params) {
    const owner = String(spec.requester?.email || '').toLowerCase();
    if (!owner) {
      return {
        ok: false,
        error: { code: 'not_signed_in' },
        text: 'A machine belongs to the person who asked for it, so this needs a signed-in identity rather than the fleet-wide admin token.',
      };
    }
    const template = typeof params.template === 'string' ? params.template : '';
    if (!template) return { ok: false, error: { code: 'bad_params' }, text: 'Say which machine image to start: `template`, as status lists it.' };
    // A LAB (docs/hypervisors.md, "Labs"): one of the pool's lab networks on
    // its edge router, named in `network`, with the machine on it alone. It
    // takes no group (it is already on a network of its own) and is never a
    // machine kept ready (one of those is on the uplink).
    const lab = params.platform === 'lab';
    /** The Xen Orchestra the lab is on, which its hold is counted against. */
    let labAt = '';
    /** The hold on the lab, from before the first await (below) until the box has seen the machine there. */
    /** @type {{ owner: string, vm: string, at: number, address: string }|null} */
    let hold = null;
    if (lab) {
      const network = typeof params.network === 'string' ? params.network : '';
      if (!network) return { ok: false, error: { code: 'bad_params' }, text: 'Say which lab: `network`, one of the labs status lists under that image.' };
      if (params.group) return { ok: false, error: { code: 'bad_params' }, text: 'A machine in a lab is on the lab’s network alone, so it joins no group.' };
      const offered = this.vmImagesFor({ email: owner }).find((i) => i.template === template)?.labs.find((l) => l.id === network);
      if (!offered) return { ok: false, error: { code: 'bad_params' }, text: 'That is not a lab on the pool that image is on.' };
      if (!offered.free) return { ok: false, error: { code: 'lab_taken' }, text: `${offered.name} is in use. Choose another lab, or wait for its machine to end.` };
      const { limit, address } = this.#labLimit(owner, template, network);
      labAt = address;
      const held = this.#labsHeldBy(owner, address);
      if (limit !== null && held >= limit) {
        return {
          ok: false,
          error: { code: 'too_many_labs' },
          text: `This pool’s policy lets one person hold ${limit === 1 ? 'one lab' : `${limit} labs`} at once, and you hold ${held}. End one and ask again.`,
        };
      }
      // THE LAB IS HELD FROM HERE, before the first await, and counted against
      // the limit just read. It was held only once the box had answered, and
      // requests to this object interleave at the awaits between (the ticket,
      // the box), so two asks at once for two free labs each counted the
      // other's as not held and both were sent: a limit of one became two.
      // The same move noteMade made for a machine kept ready. The machine's
      // name is filled in once there is a ticket, and the hold is let go on
      // every refusal after this line.
      hold = { owner, vm: '', at: this.now(), address: labAt };
      this.labAsks.set(network, hold);
    }
    /** Let the lab go if it is still ours to let go: a refusal after the hold was taken. */
    const unhold = () => {
      if (hold && this.labAsks.get(String(params.network)) === hold) this.labAsks.delete(String(params.network));
    };
    // A MACHINE KEPT READY, when this person keeps one from that image on
    // that network: the session starts on it now, and another is made behind
    // it. A machine is taken only with the time asked for still left on it.
    // NOT FOR A GROUP: a kept machine has no group network, and one cannot be
    // added to a running machine without restarting it.
    if (!spec.standby && !params.group && !lab) {
      const network = typeof params.network === 'string' && params.network ? params.network : null;
      const minutes = Number(params.minutes) || 60;
      const taken = this.vmStandby.claim(owner, template, network, this.#standbyReady(owner, minutes));
      if (taken) return this.#startOnKept(spec, owner, taken);
    }
    // A LAB IS ASKED OF A BOX THAT SAW IT: the lab network is one of that
    // box's pool's, and the box checks it again against its own look.
    const holders = this.#vmHolders(owner, template).filter((h) => !lab || h.entries.some((e) => e.networks.some((n) => n.id === params.network && n.lab)));
    if (!holders.length) {
      unhold();
      // A BOX THAT HOLDS IT AND COULD NOT REACH IT is a different fact from
      // nobody holding it, and was told as the second: "approve a box that
      // can reach it" to somebody whose box is approved and whose Xen
      // Orchestra is down or unreachable from it (C-5). #vmHolders leaves
      // out a box whose last look at the pool failed; here they are asked
      // for by name.
      const blind = this.#vmHolders(owner, template, { unreached: true }).map((h) => h.host.hostId);
      if (blind.length) {
        return {
          ok: false,
          error: { code: 'unreachable' },
          text:
            `${blind.length === 1 ? 'The box' : 'The boxes'} holding your token for the pool with that machine image (${blind.join(', ')}) could not reach ` +
            `Xen Orchestra the last time ${blind.length === 1 ? 'it' : 'they'} looked, so no machine can be asked for from ${blind.length === 1 ? 'it' : 'them'} now. ` +
            'Check that Xen Orchestra is up and reachable from that network, then ask again; or approve a box that can reach it.',
        };
      }
      return {
        ok: false,
        error: { code: 'no_hosts' },
        text:
          'No connected machine manages a pool with that machine image. Keep the pool in your vault from the ' +
          'app (Machines › the hypervisor › Keep in the fleet) and approve a machine that can reach it.',
      };
    }
    /** @type {Record<string, any>|null} */
    let start = null;
    if (spec.startAfter && typeof spec.startAfter === 'object') {
      const wanted = heldStartOf(spec.startAfter);
      const checked = checkParams('start', wanted);
      if (checked.ok === false) {
        unhold();
        return { ok: false, error: { code: 'bad_params' }, text: checked.error };
      }
      const wrong = heldStartProblem(checked.params);
      if (wrong) {
        unhold();
        return { ok: false, error: { code: 'bad_params' }, text: wrong };
      }
      start = /** @type {any} */ (checked.params);
    }
    const image = holders[0].entries[0].images[0];
    const ticket = await this.runnerTickets.mint({ owner, platform: `vm:${template}`, repository: null, start, ttlMs: VM_TICKET_TTL_MS });
    if (!ticket) {
      unhold();
      return { ok: false, error: { code: 'tickets_full' }, text: TICKETS_FULL };
    }
    const vmHost = `vm-${ticket.id}`;
    // The hold now names the machine, so the box reporting it in the lab is
    // what lets the hold go (#labsAskedFor).
    if (hold) hold.vm = vmHost;
    // A MACHINE KEPT READY IS BEING MADE FROM HERE, not from the box's answer.
    // Counted only once the box said yes, a top-up set off by a health frame
    // in between saw none being made and asked for a second: two machines
    // for one kept ready, on a real pool.
    const kept = spec.standby ? { owner, template, network: typeof params.network === 'string' && params.network ? params.network : null } : null;
    if (kept && !this.vmStandby.noteMade(vmHost, kept)) {
      return { ok: false, error: { code: 'full' }, text: 'As many machines as may be kept ready for you are already being made.' };
    }
    this.onStateChanged?.();
    this.record({
      event: 'vm.requested',
      actor: spec.actor ?? null,
      text: `${owner} asked for a machine from ${image.name} on ${imageWhere(holders[0].entries[0].kind, holders[0].entries[0].provider)}${lab ? ' in a lab' : ''}, as ${vmHost}`,
    });
    /** @type {Record<string, any>} */
    const vmParams = { platform: lab ? 'lab' : 'vm', template, ticket: ticket.token };
    if (params.minutes !== undefined) vmParams.minutes = params.minutes;
    if (typeof params.network === 'string' && params.network) vmParams.network = params.network;
    if (typeof params.group === 'string' && params.group) vmParams.group = params.group;
    const vmSpec = { ...spec, params: vmParams };
    /** @type {string[]} */
    const skipped = [];
    for (const { host } of holders) {
      const outdated = this.#cannotCarry(host, vmSpec);
      if (outdated) {
        skipped.push(`${host.hostId} (needs updating)`);
        continue;
      }
      let answer;
      try {
        answer = explainUnknownVerb(await this.send(host, vmSpec), host);
      } catch (e) {
        skipped.push(`${host.hostId} (${/** @type {Error} */ (e).message})`);
        continue;
      }
      // ONLY "COULD NOT REACH THE POOL" moves on. Anything else is the answer:
      // a clone that was made, or a refusal from the pool itself (no room in
      // its limits), which another box would be given too.
      if (answer?.ok === false && answer.unreachable === true) {
        skipped.push(`${host.hostId} (${answer.text || 'could not reach the pool'})`);
        continue;
      }
      if (kept && answer?.ok === false) {
        this.vmStandby.forget(vmHost);
        this.onStateChanged?.();
      }
      // THE LAB STAYS HELD for this machine until the box reports it there,
      // unless the box would not make it.
      if (answer?.ok === false) unhold();
      // AND ONE MADE FOR A SESSION is replaced in the ready set, if this
      // person keeps some, the next time the pool is looked at.
      return { ...answer, hostId: host.hostId, vm: answer?.ok === false ? null : vmHost };
    }
    if (kept) {
      this.vmStandby.forget(vmHost);
      this.onStateChanged?.();
    }
    unhold();
    return {
      ok: false,
      error: { code: 'unreachable' },
      text: `None of the machines managing that pool could make it: ${skipped.join(', ')}.`,
    };
  }

  /**
   * A LASTING MACHINE (protocol 32, docs/hypervisors.md "A lasting machine"),
   * made or removed on the one box the person's phone signed for.
   *
   * WHO MAY: the person whose hypervisor it is, signed in, and signed on
   * their phone for this request. The box makes it only on a pool or cluster
   * whose token is that person's (xoFor), so its cost falls on nobody else;
   * being this fleet's admin is not asked, since any member may already add
   * a machine with a join token, and the host that admits acts for them
   * alone. A request that is not signed is refused here with what to do: a
   * box refuses it unsigned, and under a delegation, whatever its mode.
   *
   * ONE BOX, NAMED, NEVER ANOTHER. A signature binds one box, so a box that
   * cannot be asked is said as that, and nothing falls back to another.
   *
   * MAKE: the image must be one the box saw on that person's hypervisor, with
   * nested virtualization measured on (`nested: 'yes'`): a lasting machine is
   * for running microVMs, and one that could not is refused before anything
   * is minted, in words that say why. Then a join token for the name, an hour
   * long, under the asker and marked with where the machine is made, which is
   * sent in `token` (setBy fleet, outside what was signed). A box that would
   * not make it has the token cancelled at once.
   *
   * REMOVE: the box deletes the VM with its disk. Only once it says the VM is
   * gone is the host taken out of the fleet and any token still waiting for
   * that name cancelled, so a box that could not reach the hypervisor leaves
   * the machine running and in the fleet, as it was.
   *
   * @param {any} spec @param {Record<string, any>} params  as checkParams shaped them
   */
  async #lasting(spec, params) {
    /** @param {string} code @param {string} text @param {string} [why] */
    const refuse = (code, text, why) => ({ ok: /** @type {false} */ (false), error: { code, ...(why ? { why } : {}) }, text });
    const remove = params.op === 'remove';
    const nothing = remove ? 'Nothing was removed.' : 'Nothing was made.';
    const owner = String(spec.requester?.email || '').toLowerCase();
    if (!owner) return refuse('not_signed_in', `A lasting machine is made on the hypervisor of the person asking, and only they may remove one, so this needs a signed-in identity. ${nothing}`);
    const name = String(params.name || '');
    const hostId = typeof spec.preferHost === 'string' ? spec.preferHost : '';
    if (!hostId) return refuse('bad_params', `Name the machine that manages the hypervisor: a lasting machine is asked of the one your phone signed for. ${nothing}`);
    const host = this.registry.reachable().find((h) => h.hostId === hostId);
    if (!host) return refuse('host_unavailable', `${hostId} is not connected to the fleet now, so it cannot be asked. ${nothing}`, 'unreachable');
    const speaks = Number(host.health?.protocol);
    if (!(Number.isInteger(speaks) && speaks >= LASTING_PROTOCOL)) {
      return refuse('host_outdated', `${hostId} runs a release from before lasting machines. Update fleetwright on it, then ask again. ${nothing}`);
    }
    if (typeof spec.sig !== 'string' || !SIG_RE.test(spec.sig)) {
      return refuse('signature_required', `${hostId} ${remove ? 'removes' : 'makes'} a lasting machine only as you signed it, and this request was not signed. Ask again from the hypervisor’s page in the Fleetwright app. ${nothing}`);
    }
    if (remove) return this.#lastingRemove(spec, host, owner, name);
    const template = typeof params.template === 'string' ? params.template : '';
    if (!template) return refuse('bad_params', 'Say which machine image to make it from: `template`, as status lists it. Nothing was made.');
    const holder = this.#vmHolders(owner, template).find((h) => h.host.hostId === hostId);
    if (!holder) {
      if (this.#vmHolders(owner, template, { unreached: true }).some((h) => h.host.hostId === hostId)) {
        return refuse('unreachable', `${hostId} could not reach the hypervisor with that image the last time it looked, so it cannot make a machine there now. Nothing was made.`);
      }
      return refuse('not_yours', `${hostId} manages no hypervisor of yours with that machine image, so it cannot make a lasting machine from it. Nothing was made.`);
    }
    const entry = /** @type {any} */ (holder.entries.find((e) => e.images.some((i) => i.id === template)));
    const image = entry.images.find((/** @type {any} */ i) => i.id === template);
    if (entry.own || entry.kind === 'sandbox') return refuse('bad_params', 'A machine on one of your own machines is a container, so it can’t be a lasting machine. Nothing was made.');
    if (image.nested !== 'yes') return refuse('bad_params', nestedRefusal(entry.kind, image));
    if (typeof params.network === 'string' && params.network && !entry.networks.some((/** @type {any} */ n) => n.id === params.network && !n.group && !n.lab)) {
      return refuse('bad_params', 'That network is not one the machine managing this hypervisor saw there, so nothing was made. Choose one the page lists, or leave it behind the firewall.');
    }
    if (params.disk !== undefined) {
      if (entry.diskResize === false) {
        return refuse('bad_params', `This ${entry.kind === 'proxmox' ? 'cluster’s' : 'pool’s'} token cannot change a disk’s size, so a lasting machine there has the image’s disk. Set the cluster up again from its page to choose a larger one. Nothing was made.`);
      }
      if (typeof image.disk === 'number' && params.disk < image.disk) {
        return refuse('bad_params', `The image’s disk is ${image.disk} GB, so a lasting machine made from it has at least that. Nothing was made.`);
      }
    }
    const asked = this.joinTokens.check({ hostId: name, hours: LASTING_TOKEN_HOURS }, (id) => Boolean(this.hostIds.get(id)));
    if (!asked.ok) {
      // THE JOIN TOKEN'S OWN REFUSALS, in this sheet's words: a lasting
      // machine takes no pin, so "use a pin for that machine" is no answer.
      const text = asked.code === 'name_taken'
        ? `A machine named ${name} is already in this fleet, or was. Pick another name. Nothing was made.`
        : asked.code === 'name_waiting'
          ? `A join token for ${name} is already waiting, so a machine by that name may be joining now. Pick another name, or cancel that token under Add a machine. Nothing was made.`
          : `${asked.text} Nothing was made.`;
      return refuse(asked.code, text);
    }
    const made = await this.joinTokens.mint({ hostId: name, actor: owner, hours: LASTING_TOKEN_HOURS, runAs: null, madeOn: { kind: entry.kind, address: entry.address } });
    if (!made.ok) return refuse(made.code, `${made.text} Nothing was made.`);
    /** @type {any} */
    let answer;
    try {
      answer = explainUnknownVerb(await this.send(host, { ...spec, params: { ...(spec.params || {}), token: made.token } }), host);
    } catch (e) {
      this.joinTokens.cancel(made.id);
      return refuse('unreachable', `${hostId} did not answer (${/** @type {Error} */ (e).message}), so nothing was made.`);
    }
    if (answer?.ok === false) {
      // NOT MADE IS NOT JOINING: the token goes, so the name is free again.
      this.joinTokens.cancel(made.id);
      return { ...answer, hostId };
    }
    this.record({
      event: 'lasting.requested',
      actor: spec.actor ?? null,
      text: `${owner} asked ${hostId} for a lasting machine named ${name} from ${image.name} on ${imageWhere(entry.kind, entry.provider)}`,
    });
    this.onStateChanged?.();
    return { ...answer, hostId };
  }

  /**
   * The remove half of #lasting: a machine of this person's, by its name,
   * asked of the box they signed for, and out of the fleet only once that box
   * says its VM is gone.
   *
   * @param {any} spec @param {any} host @param {string} owner @param {string} name
   */
  async #lastingRemove(spec, host, owner, name) {
    const hostId = host.hostId;
    const enrolled = this.hostIds.get(name);
    if (enrolled && !enrolled.madeOn) {
      return { ok: false, error: { code: 'bad_params' }, text: `${name} joined the fleet another way, so it is not a lasting machine and has no VM here to remove. Nothing was removed.` };
    }
    if (enrolled && emailOf(enrolled.enrolledBy) !== owner) {
      return { ok: false, error: { code: 'not_yours' }, text: `${name} is somebody else’s lasting machine. Nothing was removed.` };
    }
    if (!xoFor(host, owner).length) {
      return { ok: false, error: { code: 'not_yours' }, text: `${hostId} manages none of your hypervisors, so it cannot remove ${name}. Nothing was removed.` };
    }
    /** @type {any} */
    let answer;
    try {
      answer = explainUnknownVerb(await this.send(host, { ...spec, params: { ...(spec.params || {}) } }), host);
    } catch (e) {
      return { ok: false, error: { code: 'unreachable' }, text: `${hostId} did not answer (${/** @type {Error} */ (e).message}), so ${name} was not removed.` };
    }
    if (answer?.ok === false) return { ...answer, hostId };
    // GONE FROM THE HYPERVISOR, SO GONE FROM THE FLEET: its key revoked and
    // any token still waiting for its name cancelled, so nothing joins as it.
    const revoked = enrolled && !enrolled.revokedAt ? this.revokeHost(name) : false;
    for (const t of this.joinTokens.outstanding()) if (t.hostId === name) this.joinTokens.cancel(t.id);
    this.record({ event: 'lasting.removed', actor: spec.actor ?? null, hostId: revoked ? name : null, text: `${owner} removed the lasting machine ${name} through ${hostId}` });
    this.onStateChanged?.();
    return { ...answer, hostId };
  }

  /**
   * Whether a kept machine can take a session that wants `minutes`: enrolled
   * under its owner and not revoked, connected and healthy, and with that
   * long still to run by its pool's last look (a machine whose end was not
   * reported is taken; the box sweeps it at its end either way).
   *
   * THIS DECIDES WHO IS CLAIMED, NOT WHO IS COUNTED. It was also what
   * `tally` forgot a machine by, and a kept machine is not healthy for a
   * while after it enrols (vm-standby.js says what that cost); what forgets
   * one is #standbyGone.
   *
   * @param {string} owner @param {number} [minutes]
   * @returns {(hostId: string) => boolean}
   */
  #standbyReady(owner, minutes = 30) {
    const ends = new Map(this.vmMachinesFor({ email: owner }).map((m) => [m.name, m.until]));
    return (hostId) => {
      const enrolled = this.hostIds.get(hostId);
      if (!enrolled || enrolled.revokedAt || String(enrolled.owner || '').toLowerCase() !== owner) return false;
      const live = this.registry.get(hostId);
      if (!live?.connected || live.state !== 'healthy') return false;
      const until = ends.get(hostId);
      return typeof until !== 'number' || until - this.now() >= minutes * 60_000;
    };
  }

  /**
   * Whether an enrolled kept machine is no longer in the fleet, which is the
   * only thing that forgets one: its enrolment revoked or gone (a box's
   * goodbye and retireStranded both revoke a temporary host, the latter ten
   * minutes after it was last connected, so a machine that dropped and may
   * dial back is still counted), no longer this person's, or past its end
   * by its pool's last look. Not connected, not healthy: still counted, as
   * starting.
   *
   * @param {string} owner
   * @returns {(hostId: string) => boolean}
   */
  #standbyGone(owner) {
    const ends = new Map(this.vmMachinesFor({ email: owner }).map((m) => [m.name, m.until]));
    return (hostId) => {
      const enrolled = this.hostIds.get(hostId);
      if (!enrolled || enrolled.revokedAt || String(enrolled.owner || '').toLowerCase() !== owner) return true;
      const until = ends.get(hostId);
      return typeof until === 'number' && until <= this.now();
    };
  }

  /** Both questions `tally` asks about a kept machine, for one owner. @param {string} owner */
  #standbyBy(owner) {
    return { gone: this.#standbyGone(owner), ready: this.#standbyReady(owner) };
  }

  /**
   * Start the session asked for on a kept machine, as its owner, by name:
   * the same start a held one gets when its machine joins. A machine asked
   * for without a session is simply handed over.
   *
   * @param {any} spec @param {string} owner @param {string} hostId
   */
  async #startOnKept(spec, owner, hostId) {
    this.onStateChanged?.();
    this.record({ event: 'vm.taken', hostId, actor: spec.actor ?? null, text: `${owner} took ${hostId}, which was kept ready` });
    void this.topUpStandby(owner).catch((e) => this.log.warn(`coordinator: could not top up ready machines: ${e?.message || e}`));
    if (!spec.startAfter || typeof spec.startAfter !== 'object') {
      return { ok: true, vm: hostId, hostId, standby: true, text: `${hostId} was ready and is yours. Another is being made to keep one ready.` };
    }
    const wanted = heldStartOf(spec.startAfter);
    const checked = checkParams('start', wanted);
    if (checked.ok === false) return { ok: false, error: { code: 'bad_params' }, text: checked.error };
    const reply = await this.dispatch({
      verb: 'start',
      params: /** @type {any} */ (checked.params),
      actor: owner,
      preferHost: hostId,
      requester: { email: owner, admin: false },
    }).catch((e) => ({ ok: false, text: /** @type {Error} */ (e).message }));
    return {
      ...reply,
      vm: hostId,
      hostId,
      standby: true,
      text: reply?.ok === false
        ? `${hostId} was ready, but the session would not start on it: ${reply?.text || 'no reason given'}`
        : `Starting your session on ${hostId}, which was ready. Another is being made to keep one ready.`,
    };
  }

  /**
   * What this person keeps ready, and how many are, for the snapshot. Null
   * is keeping none.
   *
   * @param {{ email?: string|null }|null} requester
   */
  vmStandbyFor(requester) {
    const owner = String(requester?.email || '').toLowerCase();
    const wish = owner ? this.vmStandby.wishFor(owner) : null;
    if (!wish) return null;
    const by = this.#standbyBy(owner);
    const { ready, starting } = this.vmStandby.tally(owner, by);
    // WHEN THE ONE BEING MADE WAS ASKED FOR, and why the last did not come:
    // "0 being made" said nothing about a machine that had just failed.
    const since = this.vmStandby.makingSince(owner, by.ready);
    const failed = this.vmStandby.failureFor(owner);
    return { template: wish.template, count: wish.count, network: wish.network, ready, starting, ...(since === null ? {} : { since }), ...(failed ? { failed } : {}) };
  }

  /**
   * Keep a delegation a person signed (delegations.js), and say so in the
   * fleet's events: it is a standing permission, which is worth a line.
   *
   * @param {string} email  who is asking, as their credential says
   * @param {unknown} raw
   */
  keepDelegation(email, raw) {
    // MADE FOR THIS FLEET OR FOR NONE (protocol 27). A grant made for another
    // fleet holds at none of this fleet's boxes, which check it with their
    // own; kept, it would be carried and refused at every one. And a fleet
    // with no id (single mode) has nothing such a grant could be for.
    const fleet = delegationShape(raw)?.grant.fleet;
    if (fleet !== undefined && fleet !== this.fleetId) {
      return {
        ok: false, error: { code: 'wrong_fleet' },
        text: this.fleetId
          ? 'That delegation was made for another fleet, so no machine here would take it. Allow it again from the app signed in to this one.'
          : 'That delegation was made for a fleet with an id, and this one has none, so no machine here would take it. Allow it again from the app signed in to this fleet.',
      };
    }
    const kept = this.delegations.put(email, raw);
    if (kept.ok === false) return kept;
    this.#sweepSpawning();
    this.onStateChanged?.();
    // The other form of one kept already is the same delegation, said once.
    if (kept.twin) return { ok: true, id: kept.id, text: 'Kept. The fleet carries it with what it covers.' };
    const g = /** @type {any} */ (raw).grant;
    const until = new Date(Number(g.expires)).toISOString().slice(0, 16).replace('T', ' ');
    this.record({
      event: 'delegation.kept', actor: email.toLowerCase(),
      text: `${email.toLowerCase()} let the fleet send ${g.verbs.join(', ')} to ${g.hosts[0] === '*' ? 'any box' : g.hosts.join(', ')} in their name until ${until} UTC`,
    });
    return { ok: true, id: kept.id, text: 'Kept. The fleet carries it with what it covers.' };
  }

  /**
   * Stop carrying one, and with `pairs` both forms of it when it was made
   * both ways (delegations.js `remove`): only a phone that asked for the
   * list in pairs revokes both at the minter. What makes a box refuse it is
   * the minter listing it as revoked, which the phone asks for itself.
   *
   * @param {{ email?: string|null }|null} requester @param {string} id @param {{ pairs?: boolean }} [opts]
   */
  dropDelegation(requester, id, { pairs = false } = {}) {
    const email = String(requester?.email || '').toLowerCase();
    if (!email) return { ok: false, error: { code: 'not_signed_in' }, text: 'A delegation is a person’s, so this needs a signed-in identity.' };
    if (!this.delegations.remove(email, String(id), { pairs })) return { ok: false, error: { code: 'not_found' }, text: 'You keep no delegation with that id.' };
    this.#sweepSpawning();
    this.onStateChanged?.();
    this.record({ event: 'delegation.dropped', actor: email, text: `${email} withdrew a delegation` });
    return { ok: true, text: 'The fleet no longer carries it.' };
  }

  /**
   * A person's grants, for their app to list: each form a row, or with
   * `pairs` a grant made both ways once with `twin` beside it
   * (delegations.js `rowsFor`). A grant for a session
   * to start sessions carries `session` beside it, unsigned: where the
   * session it was made with is, as its start's reply said, or null when
   * that is not known (org-spawning.js). Display only.
   *
   * @param {{ email?: string|null }|null} requester @param {{ pairs?: boolean }} [opts]
   */
  delegationsFor(requester, { pairs = false } = {}) {
    const email = String(requester?.email || '').toLowerCase();
    return this.delegations.rowsFor(email, { pairs }).map((g) => (g.spawn ? { ...g, session: this.spawning.rootOf(email, g.spawn.tree) } : g));
  }

  /**
   * Keep machines ready, or stop: `{ template, count: 0..3, network? }`. The
   * image has to be one this person can start a machine from now; machines
   * kept beyond the new count are ended.
   *
   * @param {{ email?: string|null }|null} requester @param {any} body
   */
  async setVmStandby(requester, body) {
    const owner = String(requester?.email || '').toLowerCase();
    if (!owner) return { ok: false, error: { code: 'not_signed_in' }, text: 'Machines are kept ready for a person, so this needs a signed-in identity.' };
    // WHAT THE PHONE SIGNED FOR IT: one delegation to make machines from this
    // image and one to end them, without which a box that takes only signed
    // requests refuses both (delegations.js). Kept before anything changes, so
    // a delegation in the wrong shape changes nothing.
    for (const d of Array.isArray(body?.delegations) ? body.delegations.slice(0, 2) : []) {
      const kept = this.keepDelegation(owner, d);
      if (kept.ok === false) return kept;
    }
    const count = Number(body?.count);
    const template = String(body?.template || '');
    const network = body?.network === undefined || body?.network === null || body?.network === '' ? null : String(body.network);
    if (!Number.isInteger(count) || count < 0 || count > MAX_READY) {
      return { ok: false, error: { code: 'bad_params' }, text: `Keep between 0 and ${MAX_READY} machines ready.` };
    }
    if (count > 0 && !XO_UUID_RE.test(template)) return { ok: false, error: { code: 'bad_params' }, text: 'Say which machine image: `template`, as status lists it.' };
    if (network !== null && !XO_UUID_RE.test(network)) return { ok: false, error: { code: 'bad_params' }, text: 'That is not a network id.' };
    if (count > 0) {
      const offered = this.vmImagesFor(requester).find((i) => i.template === template);
      if (!offered) return { ok: false, error: { code: 'no_hosts' }, text: 'No connected machine managing your pools offers that machine image now.' };
      if (network !== null && !offered.networks.some((n) => n.id === network)) {
        return { ok: false, error: { code: 'bad_params' }, text: 'That network is not one your pool offers for that image.' };
      }
    }
    const set = this.vmStandby.set(owner, { template, count, network });
    if (!set.ok) return { ok: false, error: { code: 'full' }, text: set.text };
    this.onStateChanged?.();
    this.record({ event: 'vm.standby', actor: owner, text: count ? `${owner} keeps ${count} machine${count === 1 ? '' : 's'} ready` : `${owner} stopped keeping machines ready` });
    // THE ONES NO LONGER WANTED are ended, through the boxes holding the
    // pool, as End it now would end them.
    for (const name of set.extra) {
      void this.dispatch({ verb: 'vmctl', params: { name, action: 'stop' }, actor: owner, requester: { email: owner, admin: false } }).catch(() => {});
    }
    if (count > 0) void this.topUpStandby(owner).catch((e) => this.log.warn(`coordinator: could not top up ready machines: ${e?.message || e}`));
    return { ok: true, vmStandby: this.vmStandbyFor(requester), text: count ? `Keeping ${count} ready. The first is being made now.` : 'No machines are kept ready now.' };
  }

  /**
   * Ask for one more machine for each person short of what they keep ready,
   * one at a time per person, so a burst of frames cannot ask for a pool's
   * worth. Made like any other: a ticket, a box holding the pool, its full
   * life, and no session until one takes it.
   *
   * @param {string} [only]  one person, or everybody who keeps some
   */
  async topUpStandby(only) {
    const owners = only ? [only] : [...this.vmStandby.wishes.keys()];
    for (const owner of owners) {
      const wish = this.vmStandby.wishFor(owner);
      if (!wish) continue;
      // NOBODY BEHIND IT, NOTHING MADE. The background top-up acts for a
      // person who is not asking, so it asks first whether they are still
      // here: a wish whose owner holds no live credential is one left behind
      // (#forgetPerson), and a machine made for it would join as theirs.
      // `only` is a person acting now, signed in to do it.
      if (!only && !this.#hasLiveCredential(owner)) continue;
      // ONE AT A TIME PER PERSON, taken before the first await: the count
      // below is read before a ticket exists, so two top-ups at once (the
      // Keep button and a health frame, on a real pool) both found none
      // being made and asked for one each.
      if (this.#toppingUp.has(owner)) continue;
      const { ready, starting } = this.vmStandby.tally(owner, this.#standbyBy(owner));
      if (ready + starting >= wish.count) continue;
      this.#toppingUp.add(owner);
      try {
        await this.#topUpOne(owner, wish);
      } finally {
        this.#toppingUp.delete(owner);
      }
    }
  }

  /** People a machine to keep ready is being asked for right now. @type {Set<string>} */
  #toppingUp = new Set();

  /** @param {string} owner @param {{ template: string, network: string|null }} wish */
  async #topUpOne(owner, wish) {
    /** @type {Record<string, any>} */
    const params = { platform: 'vm', template: wish.template, minutes: 350 };
    if (wish.network) params.network = wish.network;
    // THE ACTOR IS THE OWNER: the box makes the machine for whoever the
    // intent's actor is (sidecar.js, #makeVm), as it does for a person's own.
    const r = await this.#provisionVm({ verb: 'provision', params, actor: owner, requester: { email: owner, admin: false }, standby: true }, params);
    if (r?.ok === false) {
      this.log.warn(`coordinator: could not make a machine to keep ready for ${owner}: ${r.text}`);
      // SAID WHERE THE PERSON LOOKS, not only in this log.
      // WITH THE ONE WORD the phones say it by (vm-standby.js FAILURE_CODES):
      // a machine the pool could not be reached to make, or one it refused.
      this.vmStandby.noteFailed(
        owner,
        String(r.text || 'The machine managing the pool would not make it.'),
        r.error?.code === 'unreachable' ? 'unreachable' : 'refused',
      );
      this.onStateChanged?.();
    }
  }

  /** What is kept ready, for storage. */
  serialiseStandby() {
    return this.vmStandby.serialise();
  }

  /** @param {unknown} saved */
  restoreStandby(saved) {
    this.vmStandby.restore(saved);
  }

  /**
   * A machine from somebody's hypervisor enrolling itself, with the ticket it
   * was booted with. The ticket is the whole of what admits it — there is no
   * GitHub token here — so it is a VM ticket, spent once, minutes old and
   * bound to the person who asked, and the name is derived from it.
   *
   * WHAT A LEAKED ONE COSTS, which is more than a runner's: it admits a
   * machine. Somebody holding it before the VM spends it could enrol a
   * machine of their own as that person's temporary host, which is placed
   * only for them and named by them, and be started the session they asked
   * for with it, and asks for their Claude login as the machine would. It
   * travels only in the VM's cloud-init drive, which Xen Orchestra lets every
   * box holding the pool's token export until boot destroys it (G14), so it
   * lives fifteen minutes rather than a runner's forty-five, and the VM wipes
   * the drive and spends it as it boots.
   *
   * SPENT TWICE IS SAID, AND UNDONE. Nothing here can tell the machine from
   * somebody who read its drive: both hold the same value, and the drive and
   * the VM's id are both shown to whoever can export it. What can be told is
   * that two parties held it, because the VM always presents it once. So the
   * spending is remembered until the ticket would have expired
   * (RunnerTickets#spentFor), and a second presentation of the whole value
   * is refused, recorded for the owner and the fleet's admins to see, and the
   * host enrolled with it is taken out of the fleet with whatever it was
   * running, because it is as likely to be the copy as the machine. A
   * machine lost that way is asked for again; a copy left in is somebody
   * else running that person's work.
   *
   * @param {any} body  `{ ticket, publicJwk }`
   * @returns {Promise<{ status: number, body: Record<string, any> }>}
   */
  async enrolVm(body) {
    const presented = String(body?.ticket || '');
    const refuse = () => ({
      status: 403,
      body: {
        ok: false,
        error: { code: 'unclaimed' },
        text: 'That ticket is not one this fleet issued for a machine, or it has already been spent or has expired. Ask for the machine again.',
      },
    });
    const peeked = RunnerTickets.looksLikeTicket(presented) ? await this.runnerTickets.peek(presented) : null;
    if (!peeked) {
      const spent = RunnerTickets.looksLikeTicket(presented) ? await this.runnerTickets.spentFor(presented) : null;
      return spent && isVmTicket(spent) ? this.#vmTicketSpentTwice(spent, body?.publicJwk) : refuse();
    }
    if (!isVmTicket(peeked)) return refuse();
    const ticket = await this.runnerTickets.redeem(presented, { remember: true });
    if (!ticket) return refuse();
    const hostId = `vm-${ticket.id}`;
    const result = await this.hostIds.enrol({
      hostId,
      publicJwk: body?.publicJwk,
      enrolledBy: `vm:${ticket.platform.slice(3)}`,
      owner: ticket.owner,
      ephemeral: true,
    });
    if (!result.ok || !result.host) {
      const full = 'code' in result ? result.code : null;
      return { status: full ? 507 : 400, body: { ok: false, error: { code: full ?? 'bad_request' }, text: result.error } };
    }
    this.noteRunnerEnrolled(hostId, ticket);
    if (this.vmStandby.isKept(hostId)) {
      this.vmStandby.noteEnrolled(hostId);
      this.onStateChanged?.();
    }
    this.record({
      event: 'host.enrolled',
      hostId,
      fingerprint: result.host.fingerprint,
      // Whose machine, as the actor: a name only in the text was shown to every
      // member as fleet topology (visibleEvents).
      actor: ticket.owner,
      text: this.vmStandby.isKept(hostId)
        ? `a machine kept ready on ${ticket.owner}’s hypervisor enrolled itself`
        : `a machine from ${ticket.owner}’s hypervisor enrolled itself`,
    });
    return { status: 200, body: { ok: true, hostId, fingerprint: result.host.fingerprint, ephemeral: true } };
  }

  /**
   * A machine's ticket presented after it was spent: refused, said where its
   * owner and the fleet's admins read the events, and the host it enrolled
   * taken out of the fleet (enrolVm says why that one).
   *
   * THE SAME KEY AGAIN IS THE SAME MACHINE: a VM whose answer was lost on the
   * way back keeps its ticket and presents it on its next start
   * (vm-join.js), and is answered as it was the first time. Its key is
   * public, so somebody else presenting it gains a name they cannot sign as.
   *
   * @param {{ id: string, owner: string, spentAt: number }} spent
   * @param {any} publicJwk  what this presentation came with
   * @returns {{ status: number, body: Record<string, any> }}
   */
  #vmTicketSpentTwice(spent, publicJwk) {
    const hostId = `vm-${spent.id}`;
    const enrolled = this.hostIds.get(hostId);
    if (enrolled && !enrolled.revokedAt && enrolled.publicJwk?.x === publicJwk?.x && enrolled.publicJwk?.y === publicJwk?.y) {
      return { status: 200, body: { ok: true, hostId, fingerprint: enrolled.fingerprint, ephemeral: true } };
    }
    const given = this.vmLoginsGiven.has(hostId);
    const removed = this.revokeHost(hostId);
    if (removed) {
      this.runnerStarts.delete(hostId);
      this.vmStandby.forget(hostId);
      this.onStateChanged?.();
    }
    this.record({
      event: 'vm.ticket-reused',
      hostId,
      actor: spent.owner,
      text:
        `the ticket ${spent.owner}\u2019s machine ${hostId} was made with was presented again after it had been spent, so somebody ` +
        `other than the machine read it from its cloud-init drive. ${removed ? `${hostId} was taken out of the fleet, since it may be the copy` : `${hostId} was not in the fleet any more`}` +
        `${given ? `, and it had been handed ${spent.owner}\u2019s Claude login: make a new one (claude setup-token) and keep it in the vault in place of the old` : ''}. ` +
        'Ask for the machine again, and tell the pool\u2019s admin.',
    });
    this.log.warn(`coordinator: the ticket for ${hostId} was presented twice; ${removed ? 'revoked it' : 'it was not enrolled'}`);
    return {
      status: 403,
      body: {
        ok: false,
        error: { code: 'ticket_reused' },
        text: 'That ticket was spent already, by something else holding a copy of it, so this machine is not let in and the one that was has been taken out. Ask for the machine again.',
      },
    };
  }
}

/**
 * A ticket minted for a machine on somebody's hypervisor rather than a GitHub
 * run: its platform names the image.
 *
 * @param {{ platform?: string|null, repository?: string|null }|null|undefined} ticket
 */
function isVmTicket(ticket) {
  return String(ticket?.platform || '').startsWith('vm:');
}

/**
 * `unsupported_version`, which had no explanation at all.
 *
 * The sibling of the function below and the more serious of the two, because
 * the two failures are not the same shape. `unknown_verb` means the host
 * understood the request and does not have that one command — so everything
 * else still gets through, INCLUDING `update`, and the fleet can fix it. A
 * version mismatch is refused by `validateIntent` before the verb is even read,
 * so nothing at all arrives and the remedy cannot be delivered over the
 * protocol that is refusing it.
 *
 * That difference is the whole message. Told the wrong one, somebody presses
 * Apply update, watches it be refused for the same reason, and concludes the
 * product is broken rather than that this box needs a person.
 *
 * The bare code reached a phone as one word — `unsupported_version` — while the
 * verb existed on the coordinator, so the request looked perfectly valid.
 * Finding D2 says the drift error "names `fleetwright update --restart`". It does
 * not: that is the OTHER error, and this one named nothing at all.
 *
 * WHAT CHANGED SINCE THAT PARAGRAPH WAS WRITTEN is the sentence in capitals it
 * used to end on. `update` now travels in a frozen envelope the coordinator
 * labels with the host's own version (RESCUE_VERB), so on a box that is BEHIND
 * it is the one command that still arrives — and telling somebody the fleet
 * cannot help would now be sending them to a machine they do not need to visit.
 * On a box that is AHEAD nothing changed and nothing should: pulling code on a
 * host that is already newer than the fleet is the fleet prescribing its own
 * symptom.
 *
 * @param {any} reply
 * @param {{ hostId: string, health?: any }|undefined} host
 */
function explainUnsupportedVersion(reply, host) {
  if (reply?.error?.code !== 'unsupported_version' || !host) return reply;
  // Below the fleet FLOOR now, not merely below its max — a host inside the
  // range is negotiated with and never reaches here. See PROTOCOL_MIN.
  const theirs = host.health?.protocol;
  const behind = Number.isInteger(theirs) && theirs < PROTOCOL_MIN;
  const fleet = PROTOCOL_MIN === PROTOCOL_VERSION ? `${PROTOCOL_VERSION}` : `${PROTOCOL_MIN}..${PROTOCOL_VERSION}`;
  const preamble =
    `${host.hostId} speaks protocol ${theirs ?? 'an older version'} and this fleet speaks ` +
    `${fleet}, so it refuses every command before reading it — not just this one.\n`;
  return {
    ...reply,
    text: behind
      ? preamble +
        'ONE COMMAND STILL GETS THROUGH. Apply update is sent in this box\u2019s own version precisely so a\n' +
        'drifted machine can be repaired from here, and it is the thing to try first:\n' +
        `  Apply update, on ${host.hostId}, from the app or \`fleet_update\`\n` +
        'If it comes back still on the old version, the pull found nothing newer — this box is pinned to a\n' +
        'channel that has no release for it, and that is the case that needs somebody on the machine:\n' +
        // /bin/sh by its path, for the reason enrollment.js installCommand gives.
        '  curl -fsSL <your coordinator>/install | sudo /bin/sh\n' +
        'Nothing else in the fleet is affected, and this host is already marked degraded so no new work ' +
        'is being sent to it.'
      : preamble +
        'THIS HOST IS AHEAD OF THE FLEET, which is what half a deploy looks like — hosts upgrade first and\n' +
        'the coordinator follows. THE FLEET CANNOT FIX THIS ONE from inside itself, and `update` is the\n' +
        'wrong direction: the box is already newer than the thing refusing it. What it is waiting for is\n' +
        'this coordinator to be deployed. Nothing else in the fleet is affected, and this host is already ' +
        'marked degraded so no new work is being sent to it.',
  };
}

/**
 * A session started where it cannot be archived SAYS SO, in the reply that
 * started it.
 *
 * `start.archive` is `since: 11`, so a host from before it is spoken an older
 * version and never handed the repository. Unlike a `task`, losing it does not
 * make the session wrong — it works, and stopping it loses only what stopping
 * always lost — so the start goes ahead rather than being refused. What must
 * not happen is the person believing it will be pushed: C-5, a state nobody
 * knows is not reported as one. `archived: false` is the same fact as data.
 *
 * @param {any} answer
 * @param {any} spec
 * @param {{ hostId: string, health?: any }|undefined} host
 */
function withArchiveNote(answer, spec, host) {
  const archive = spec?.verb === 'start' ? spec.params?.archive : null;
  if (!archive || answer?.ok === false) return answer;
  const speaks = Number(host?.health?.protocol);
  if (Number.isInteger(speaks) && speaks >= 11) return answer;
  return {
    ...answer,
    archived: false,
    text:
      `${answer?.text ? `${answer.text} ` : ''}${host?.hostId ?? 'That machine'} is too old to archive a session, so this ` +
      `one will not be pushed to ${archive} when it stops. Update it and the sessions you start there afterwards will be.`,
  };
}

/**
 * The refusal for `reboot` or `upgrade` on a machine that says it has neither
 * from the fleet (`platform.reboot`, `platform.systemUpgrades`: `unavailable`),
 * or null to send it. Only that word refuses: absent is cannot tell, and the
 * box is asked.
 *
 * @param {string} verb
 * @param {{ hostId: string, health?: any }} host
 * @returns {{ ok: false, error: { code: string }, text: string }|null}
 */
function cannotFromHere(verb, host) {
  const platform = host.health?.platform;
  const field = verb === 'reboot' ? 'reboot' : verb === 'upgrade' ? 'systemUpgrades' : null;
  if (!field || platform?.[field] !== 'unavailable') return null;
  const mac = platform.os === 'darwin';
  const text =
    verb === 'reboot'
      ? mac
        ? `${host.hostId} is a Mac, and rebooting it from the fleet is not available on macOS: one with FileVault on waits at its unlock screen until somebody is there to sign in.`
        : `${host.hostId} says it cannot be rebooted from the fleet.`
      : mac
        ? `${host.hostId} is a Mac, and system upgrades from the fleet are not available on macOS: its updates are installed on the Mac itself.`
        : `${host.hostId} says its system cannot be upgraded from the fleet.`;
  return { ok: false, error: { code: 'platform_unavailable' }, text };
}

/**
 * Turn `unknown_verb` from a host into the sentence somebody can act on.
 *
 * This refusal is the protocol working exactly as designed — adding a verb
 * costs no version bump precisely BECAUSE an older host answers `unknown_verb`
 * rather than misbehaving. What was missing is that the answer, as it reached
 * a phone, was the bare word: the verb exists on the coordinator, so the
 * request looked valid, and the failure named a thing rather than a remedy.
 *
 * The remedy is also the awkward part, and saying it out loud is the whole
 * point: THE VERB THAT FIXES THIS IS OFTEN THE ONE THAT IS UNKNOWN. `update`
 * over the fleet cannot update a box too old to have `update`. What works is
 * a shell on that box, which talks to fleetwright directly rather than
 * through this protocol. (This named the box's own Telegram bot too, until
 * that adapter was archived; the message below already did not.)
 *
 * A pull that did not restart looks identical from here, and is at least as
 * common: the files are new and the running process still holds the old verb
 * table. So the message names both, in the order they are likely.
 *
 * @param {any} reply
 * @param {{ hostId: string, health?: any }|undefined} host
 */
function explainUnknownVerb(reply, host) {
  if (reply?.error?.code !== 'unknown_verb' || !host) return reply;
  const behind = host.health?.updates?.appBehind ?? 0;
  const head = host.health?.version?.head;
  return {
    ...reply,
    text:
      `${host.hostId} does not know that command — it is running older code than this coordinator` +
      `${head ? ` (${head}${behind > 0 ? `, ${behind} behind` : ''})` : ''}.\n` +
      'This is the protocol refusing cleanly rather than guessing, and unlike a version mismatch it is\n' +
      'fixable from here, because everything EXCEPT the new verb still gets through:\n' +
      `  Apply update, on ${host.hostId}, from the app or \`fleet_update\`\n` +
      `  fleetwright update --restart      (or a shell on ${host.hostId})\n` +
      'A pull without a restart looks the same from here — the files are new and the running ' +
      'service still holds the old command list, which is why the shell line says --restart.',
  };
}

/**
 * Fold per-host `connections` replies into one answer with coverage in it.
 *
 * The catalogue is the same everywhere, so the first host's wins. What differs
 * is `connected`, and the difference is the point: `hosts` names where each
 * credential actually is, and `missing` names where it is not.
 *
 * @param {any[]} results
 */
function mergeConnections(results) {
  const withConnections = results.filter((r) => r?.connections?.catalogue);
  if (!withConnections.length) return null;

  /** @type {string[]} */
  const everywhere = results.map((r) => r.hostId).filter(Boolean);
  /** @type {Map<string, { provider: string, label: string|null, account: string|null, hosts: string[], usage?: any }>} */
  const byProvider = new Map();
  for (const r of withConnections) {
    for (const c of r.connections.connected || []) {
      // SPREAD THE HOST'S RECORD, then add coverage — rather than building a
      // fresh object from the four fields I happened to think of. The first
      // version dropped `missing` (the PERMISSIONS a token was not granted)
      // entirely, which is worse than the collision it was avoiding: a screen
      // that had been saying "missing workflow" would simply stop.
      const found = byProvider.get(c.provider) || { ...c, hosts: /** @type {string[]} */ ([]) };
      found.hosts.push(r.hostId);
      // An account name differing between hosts is possible and worth surfacing
      // rather than averaging: it means two different tokens are in play.
      if (c.account && found.account && c.account !== found.account) found.account = 'differs between machines';
      // WHAT THE ACCOUNT HAS LEFT is one fact about one plan, however many
      // boxes asked: the box that asked most recently has the answer, and a
      // box that could not ask never overwrites one that could.
      //
      // "COULD NOT ASK" IS NOT ONLY NULL. A box whose copy of the login has
      // expired answers with a report and no figures ("the credential has
      // expired and has not renewed yet"), and because it asked last, that
      // replaced a real reading from a box where the same account works. The
      // row then said expired while a Test on the other box said two hours
      // left. A reading beats a reason whenever it was taken; between two of
      // the same kind, the newer one wins.
      if (c.usage && (!found.usage || newerOrBetter(c.usage, found.usage))) {
        found.usage = c.usage;
      }
      byProvider.set(c.provider, found);
    }
  }

  return {
    catalogue: withConnections[0].connections.catalogue,
    connected: [...byProvider.values()].map((c) => ({
      ...c,
      // `absentFrom`, NOT `missing`. A connected credential already carries a
      // `missing` — the PERMISSIONS it was not granted — and spreading this on
      // top would have silently replaced "missing workflow" with "missing
      // deb14". Two different absences, and one word for both is how a screen
      // ends up telling somebody the wrong thing about their token.
      absentFrom: everywhere.filter((h) => !c.hosts.includes(h)),
    })),
    hosts: everywhere,
  };
}

/**
 * Whether usage report `a` should replace `b`: a report with figures beats one
 * without, and otherwise the newer one wins.
 *
 * @param {any} a @param {any} b
 */
function newerOrBetter(a, b) {
  const read = (/** @type {any} */ u) => Boolean(u?.windows);
  if (read(a) !== read(b)) return read(a);
  return (a.checkedAt ?? 0) > (b.checkedAt ?? 0);
}

/**
 * Whether a record belongs to the person asking.
 *
 * `fleet:<email>` is what the sidecar records as `createdBy`, and the
 * comparison is made in that form on purpose — see src/core/accounts.js. An
 * unattributed record belongs to the fleet, which is to say the admin: the
 * scenario this exists for is "my client must not read my org's other work",
 * and erring open would quietly break exactly that promise.
 *
 * @param {unknown} owner  a createdBy or an actor
 * @param {{ email?: string|null, admin?: boolean }|null} requester
 */
function ownedBy(owner, requester) {
  if (!requester || requester.admin) return true;
  const mine = String(requester.email || '').toLowerCase();
  if (!mine) return false;
  const theirs = String(owner || '').toLowerCase();
  return theirs === `fleet:${mine}` || theirs === mine;
}

/**
 * One host's listing, written from the records the caller may see.
 *
 * The host's own rendering cannot be reused: it describes every session on the
 * box, and the box does not know who is asking. So this is the same listing
 * said again over the filtered records — glyphs and shape borrowed from
 * `/list` in src/adapters/commands.js so the two read as one product, and
 * deliberately a separate few lines rather than an import, because that file
 * is host code with a filesystem behind it and this one runs in a Worker.
 *
 * "nothing of yours" and never "no sessions": the box may be holding a dozen,
 * and a screen may not report a state it does not know (C-5).
 *
 * AN ADMIN'S IS THE SAME LISTING OVER EVERY RECORD, with whose each one is,
 * as the fleet believes the box that said it (hosts.js believedCreator). Its
 * empty listing is the box's own report of none, which is what it says.
 *
 * @param {any[]} sessions  already filtered to the requester when `own`
 * @param {boolean} own  the caller is a member, and these are theirs
 */
function describeSessions(sessions, own) {
  if (!sessions.length) return own ? 'nothing of yours' : 'no sessions reported';
  const running = sessions.filter((s) => String(s?.status || '') === 'running');
  const rest = sessions.filter((s) => String(s?.status || '') !== 'running');
  const lines = [own ? `${running.length} of your sessions running, ${rest.length} resumable` : `${running.length} running, ${rest.length} resumable`, ''];
  /** @param {any} s */
  const whose = (s) => (own || !s?.createdBy ? '' : ` · ${oneLine(String(s.createdBy).replace(/^fleet:/, ''), 128)}`);
  // The Remote Control URL rides along on a running session, the way the
  // host's listing carries it: it is the caller's own session, and it is the
  // link they would otherwise ask for next. Only an https link, which is all
  // a Remote Control URL is: on a line of its own, anything else a box put
  // there was a line of its choosing in the listing.
  /** @param {any} s */
  const link = (s) => (typeof s?.rcUrl === 'string' && /^https:\/\/\S{1,500}$/.test(s.rcUrl) ? `\n   ${s.rcUrl}` : '');
  for (const s of running) lines.push(`▶ ${sessionLabel(s)}${whose(s)}${link(s)}`);
  if (rest.length) {
    lines.push('', 'Resumable:');
    for (const s of rest) lines.push(`◼ ${sessionLabel(s)}${whose(s)}`);
  }
  return lines.join('\n');
}

/**
 * A session on one line. A title is a label, not a transcript — somebody
 * pasted a whole task in as one, and the listing rendered its first paragraph.
 *
 * AND ONE LINE WHATEVER THE BOX SENT. This split on `\n` alone, so a title
 * or a name carrying `\r`, U+2028 or a bidirectional override still broke
 * the line or reordered it, in a listing an admin's agent now reads from
 * every box (eighth audit).
 *
 * @param {any} s
 */
function sessionLabel(s) {
  const title = s?.title ? oneLine(String(s.title).split(/[\r\n\u2028\u2029]/)[0], 200) : '';
  const short = title.length > 48 ? `${title.slice(0, 47)}…` : title;
  const name = oneLine(s?.name ?? '', 40);
  return short ? `${name} · ${short}` : name;
}

/**
 * What a box said in a fan-out reply, quoted and attributed on one line:
 * `deb13 said: “…”`. Its words still reach the reader, who asked for them,
 * and cannot be read as anybody else's (dispatch, the merged `text`).
 *
 * @param {string} hostId @param {unknown} text
 */
function boxSaid(hostId, text) {
  const said = text == null ? '' : oneLine(text, 2000);
  return said ? `${hostId} said: “${said}”` : `${hostId} said nothing`;
}

/**
 * Whether a host would take a new session from this person now: the filter
 * placement applies (registry.js `schedulable`, scheduler.js) before it ranks.
 *
 * AND THE TWO RULES ABOUT WHO, which it left out: a box another member
 * enrolled acts only for them (hosts.js mayActFor), and a box whose sessions
 * are not sandboxed, or that has not said, runs only the sessions of those who
 * administer it (hosts.js runsSessionsFor, G8). Without them a phone offered a
 * member machines a start refused. Both read the registry entry, which carries
 * `actsFor`; list() leaves it out.
 *
 * @param {any} host
 * @param {{ email?: string|null, admin?: boolean }|null} requester
 * @param {any} entry  the host's registry entry
 */
function takesSessions(host, requester, entry) {
  if (!host?.connected || host.state !== 'healthy' || !host.health || runsNoSessions(host.hostId)) return false;
  if (host.ephemeral && host.owner && host.owner !== requester?.email) return false;
  const whose = requester ? requester.email ?? null : null;
  return mayActFor(entry, whose) && runsSessionsFor(entry, requester);
}

/** How many pinned admins a box's health may list. A box pins a few people; more is not a box's word. */
const MAX_PINNED = 64;

/**
 * Who a box pins as its admins (`health.admins`, src/fleet/host/pinned-admins.js),
 * as this person may see it, or undefined for a field that is not the shape a
 * box sends.
 *
 * THE ADDRESSES ARE PEOPLE'S, so the list goes only to whoever already sees
 * everybody (the admin, and the break-glass token) and to somebody on it, who
 * administers the box with the others. Anybody else is told how many, and
 * that they are not one: enough for a phone to draw Update and Reboot only
 * where the box will take them from this person (C-2), and no list of whom
 * to ask.
 *
 * `count` and `you` are null when the box said it cannot read its record,
 * which is cannot tell (C-5): it refuses those verbs from everybody until it
 * can, and `problem` says so. `left` is said when the box pins somebody and
 * takes those verbs from nobody: every admin it pins left the fleet, none of
 * them can sign, or it cannot check a signature at all (`stranded`).
 *
 * BOTH SENTENCES ARE THIS FILE'S, never the box's (intents.js
 * PIN_SENTENCES). They go to everybody who sees the box, people not shown the
 * addresses included, so a box's own text there would be a way to put an
 * address, or anything else, in front of all of them. The box sends a code;
 * one it does not name, or no code beside its own sentence, reads as `left`.
 *
 * `stranded` goes with `left`, and only ever as one of the three codes this
 * file names, never as the box sent it. A phone reads it for one thing: on
 * `unchecked` the box can check nobody's signature, so it refuses even a
 * person's restore of their own work, and the phone does not draw Restore.
 *
 * @param {unknown} admins
 * @param {{ email?: string|null, admin?: boolean }|null} requester
 * @returns {{ count: number|null, you: boolean|null, pinned?: string[], left?: string, stranded?: 'left'|'unlisted'|'unchecked', problem?: string }|undefined}
 */
export function adminsSeenBy(admins, requester) {
  if (!admins || typeof admins !== 'object' || Array.isArray(admins)) return undefined;
  const a = /** @type {Record<string, unknown>} */ (admins);
  const raw = a.pinned;
  /** @type {string[]|null} */
  let pinned = null;
  if (Array.isArray(raw)) {
    if (raw.length > MAX_PINNED || !raw.every((e) => typeof e === 'string' && e.length <= 254 && emailOf(e))) return undefined;
    pinned = [...new Set(raw.map((e) => /** @type {string} */ (emailOf(e))))];
  } else if (raw !== null) {
    return undefined;
  }
  const said = (/** @type {unknown} */ v) => typeof v === 'string' && v.length > 0;
  // ANY CODE AT ALL IS STRANDED. One this file does not name, from a newer box
  // or a broken one, still means the box takes those verbs from nobody, and
  // read as nothing it drew controls the box refuses; it reads as `left`.
  /** @type {'left'|'unlisted'|'unchecked'|null} */
  const code = said(a.stranded) || said(a.left)
    ? (['unlisted', 'unchecked'].includes(/** @type {string} */ (a.stranded)) ? /** @type {'unlisted'|'unchecked'} */ (a.stranded) : 'left')
    : null;
  const left = pinned && pinned.length > 0 && code ? PIN_SENTENCES[code] : null;
  const problem = pinned === null ? PIN_SENTENCES.unreadable : null;
  const email = emailOf(requester?.email ?? '');
  const you = pinned ? Boolean(email) && pinned.includes(/** @type {string} */ (email)) : null;
  const sees = !requester || Boolean(requester.admin) || you === true;
  return {
    count: pinned ? pinned.length : null,
    you,
    ...(sees && pinned ? { pinned } : {}),
    ...(left && code ? { left, stranded: code } : {}),
    ...(problem ? { problem } : {}),
  };
}

/**
 * A box's word on which members are signed in to which engine there (health
 * `engineSignins`, docs/engines.md "What a machine reports"), as one person
 * may see it: a member's id, an engine and since when, for the members that
 * person may act for; and from a box that speaks 25, their own sign-ins.
 *
 * WHO SEES WHAT. An admin and the break-glass token see every member's entry
 * a box sends. Anybody else sees the entries for members they manage or may
 * start a session as, which for a person includes their own, and only from a
 * box that may act for them: a box another member enrolled can say anything
 * of anybody, and its word about a member is shown to that one person.
 *
 * A PERSON'S OWN ENTRY IS SHOWN TO THAT PERSON ALONE, the admin included,
 * and only from a box that may act for them. A box names it `person.` and the
 * person's tag (owner-tag.js), never an address, so the coordinator matches
 * the tag it works out from the address it verified, and a phone can take
 * every such entry it is shown as its own. The break-glass token names
 * nobody, so it is shown none. Its shape is the box's: `{ owner, engine,
 * since }`.
 *
 * ABSENT IS CANNOT TELL, and stays absent: a box older than the verb, a
 * frame with no list, or a list that is not one. An empty list is an answer:
 * this box says nobody this person may see is signed in there. Each entry
 * is held to its shape, and the rest of what a box put under the name is
 * dropped with the list's own bound, so nothing a box writes here reaches a
 * screen as a sentence.
 *
 * @param {unknown} list @param {unknown} protocol  what the box speaks
 * @param {{ email?: string|null, admin?: boolean }|null} requester
 * @param {{ actsFor?: string|null }|null|undefined} entry  the box's registry entry
 * @param {string[]} members
 * @returns {Array<{ member: string, engine: string, since: number } | { owner: string, engine: string, since: number }>|undefined}
 */
export function signinsSeenBy(list, protocol, requester, entry, members) {
  if (!Array.isArray(list) || list.length > MAX_ENGINE_SIGNINS) return undefined;
  if (!(Number.isInteger(protocol) && Number(protocol) >= ENGINE_SIGNIN_PROTOCOL)) return undefined;
  const all = !requester || Boolean(requester.admin);
  const fromTheirs = Boolean(entry) && mayActFor(entry, requester?.email);
  if (!all && !fromTheirs) return [];
  const mine = fromTheirs && Number(protocol) >= OWN_ENGINES_PROTOCOL ? personOwner(requester?.email) : null;
  /** @param {any} e */
  const signedIn = (e) => SIGNIN_ENGINES.includes(e.engine) && Number.isFinite(e.since) && e.since > 0;
  return list
    .filter((e) => e && typeof e === 'object' && signedIn(e) && (
      typeof e.member === 'string'
        ? MEMBER_ID_RE.test(e.member) && (all || members.includes(e.member))
        : mine !== null && e.owner === mine))
    .map((e) => (typeof e.member === 'string'
      ? { member: e.member, engine: e.engine, since: Math.round(e.since) }
      : { owner: e.owner, engine: e.engine, since: Math.round(e.since) }));
}

/**
 * A host as the phones read it, with whether its sessions may start others
 * and what its admins set for them always said (protocol 26): null for a box
 * under 26, or one that has not said, which the phones read as cannot tell
 * and draw nothing for (C-5). Only on a host with a report at all.
 *
 * @param {any} host
 */
function withTreeFacts(host) {
  if (!host?.health) return host;
  return { ...host, health: { ...host.health, startsSessions: host.health.startsSessions ?? null, spawnEngines: host.health.spawnEngines ?? null } };
}

/**
 * A box's word on which sites its sessions reached (health `egressSeen`,
 * protocol 30, docs/egress.md "Who sees which sites"), as one person may see
 * it.
 *
 * A HOSTNAME IS WHAT SOMEBODY'S SESSION ASKED FOR, and a session can put a
 * secret in a subdomain. So:
 *
 *  - a person sees their own entry (`person.` and their tag), and only from
 *    a box that may act for them: a box another member enrolled can say
 *    anything of anybody, and its word about a person is shown to that
 *    person alone. It carries `you: true`.
 *  - whoever administers the box (hosts.js administers: the fleet's admin, or
 *    a member on a box that acts for them alone) and the break-glass token
 *    see every entry, the box's own (`box`) included, each with `who`, the
 *    address this fleet has for that tag or null, and `you`.
 *  - anybody else sees no entry, and still whether the box is recording and
 *    when it last read its proxies, which say nothing about anybody.
 *
 * ABSENT STAYS ABSENT, NULL STAYS NULL: a box under 30, or one that has not
 * said, is cannot tell (C-5), never "nothing reached". The shape is already
 * the box's word held to seenShape (registry.js); nothing here adds to an
 * entry but `who` and `you`.
 *
 * @param {unknown} seen  as the registry kept it
 * @param {unknown} protocol  what the box speaks
 * @param {{ email?: string|null, admin?: boolean }|null} requester
 * @param {{ actsFor?: string|null }|null|undefined} entry  the box's registry entry
 * @param {Map<string, string>} people  the fleet's addresses by `person.<tag>`
 * @returns {any}  undefined to leave the field out
 */
export function egressSeenBy(seen, protocol, requester, entry, people) {
  if (seen === undefined) return undefined;
  if (!(Number(protocol) >= EGRESS_SEEN_PROTOCOL)) return undefined;
  if (seen === null || typeof seen !== 'object') return null;
  const s = /** @type {import('../protocol/egress.js').SeenReport} */ (seen);
  const mine = personOwner(requester?.email);
  const all = !requester || administers(entry ?? undefined, requester);
  const entries = Array.isArray(s.people) ? s.people : [];
  if (all) {
    return {
      ...s,
      people: entries.map((p) => ({ ...p, who: p.owner === 'box' ? null : people.get(p.owner) ?? null, you: mine !== null && p.owner === mine })),
    };
  }
  const fromTheirs = Boolean(entry) && mayActFor(entry, requester?.email);
  return {
    ...s,
    people: fromTheirs && mine ? entries.filter((p) => p.owner === mine).map((p) => ({ ...p, who: null, you: true })) : [],
  };
}

/**
 * What a box says is allowed from a phone (health `egressAllowed`, protocol
 * 31, docs/egress.md "Allowing a site from the phone"), as one person may see
 * it, by the rules egressSeenBy keeps for the sites reached:
 *
 *  - whoever administers the box, and the break-glass token, see the
 *    machine's list and every person's, each with `who` and `you`.
 *  - a person the box may act for sees the machine's list, which is what
 *    their own sessions there reach too, and their own entry (`you: true`).
 *  - anybody else sees `machine: null`, which a phone says as not shown,
 *    and no entry.
 *
 * ABSENT STAYS ABSENT, NULL STAYS NULL (C-5), and a box under 31 has made
 * no such report: what it sent is left out.
 *
 * @param {unknown} allowed  as the registry kept it (allowedShape)
 * @param {unknown} protocol  what the box speaks
 * @param {{ email?: string|null, admin?: boolean }|null} requester
 * @param {{ actsFor?: string|null }|null|undefined} entry  the box's registry entry
 * @param {Map<string, string>} people  the fleet's addresses by `person.<tag>`
 * @returns {any}  undefined to leave the field out
 */
export function egressAllowedBy(allowed, protocol, requester, entry, people) {
  if (allowed === undefined) return undefined;
  if (!(Number(protocol) >= EGRESS_ALLOW_PROTOCOL)) return undefined;
  if (allowed === null || typeof allowed !== 'object') return null;
  const a = /** @type {import('../protocol/egress.js').AllowedReport} */ (allowed);
  const mine = personOwner(requester?.email);
  const entries = Array.isArray(a.people) ? a.people : [];
  if (!requester || administers(entry ?? undefined, requester)) {
    return {
      ...a,
      people: entries.map((p) => ({ ...p, who: p.owner === 'box' ? null : people.get(p.owner) ?? null, you: mine !== null && p.owner === mine })),
    };
  }
  if (!(Boolean(entry) && mayActFor(entry, requester?.email))) return { machine: null, people: [] };
  return {
    ...a,
    people: mine ? entries.filter((p) => p.owner === mine).map((p) => ({ ...p, who: null, you: true })) : [],
  };
}

/**
 * A host as the phones read it, with what its sessions can reach on the
 * internet always said: the machine's mode, where it came from and why it is
 * open, and what each session started with, each null where the box has not
 * said (registry.js egressFacts). Null is Unknown, and a phone says so and
 * asks for an update (C-5): absent must not read as open, which is what a
 * field a phone defaults would say. Only on a host with a report at all.
 *
 * @param {any} host
 */
function withEgressFacts(host) {
  if (!host?.health) return host;
  const { health } = host;
  return {
    ...host,
    health: {
      ...health,
      egress: health.egress ?? null, egressSource: health.egressSource ?? null, egressWhy: health.egressWhy ?? null,
      // And the sites its sessions reached, as this person may see them
      // (egressSeenBy): null from a box that has not said, which is
      // Unknown and never "none reached".
      egressSeen: health.egressSeen ?? null,
      // And what is allowed from a phone (egressAllowedBy): null from a box
      // that has not said, which is Unknown, and which a phone reads as a
      // box that cannot be asked to allow a site.
      egressAllowed: health.egressAllowed ?? null,
      ...(Array.isArray(health.sessions)
        ? { sessions: health.sessions.map((/** @type {any} */ s) => (s && typeof s === 'object' ? { ...s, egress: s.egress ?? null } : s)) }
        : {}),
    },
  };
}

/**
 * Whether the person asking may send each session a message (`send`,
 * protocol 34), and how many are waiting to be typed into it.
 *
 * `maySend` IS THIS COORDINATOR'S WORD AND NEVER A BOX'S: true when the
 * session's machine speaks 34 and the session is the asker's by the rule
 * placement refuses with (scheduler.js mayActOn, with no admin bypass, and
 * for a member's session only whom they may start as, #startsAs), false
 * when it is not, and anything a box wrote under the name is replaced. It is
 * what a phone draws its message field from (C-2): a coordinator from before
 * 34 sends no such field, a machine from before 34 gets false, and an admin
 * looking at somebody else's session gets false, so the field is offered
 * exactly where a send would be taken as far as this side can tell. The box
 * still decides (sidecar.js), from its own record.
 *
 * `queuedMessages` is the box's count, held to a small whole number, kept
 * only from a box that speaks 34 and null when it did not say: absent and
 * null are cannot tell, never zero (C-5).
 *
 * @param {any} host
 * @param {{ email?: string|null, admin?: boolean }|null} requester
 * @param {string[]} members  whom the requester may start a session as (#startsAs)
 */
function withSendFacts(host, requester, members) {
  if (!host?.health || !Array.isArray(host.health.sessions)) return host;
  const speaks = Number(host.health.protocol) >= SEND_PROTOCOL;
  return { ...host, health: { ...host.health, sessions: host.health.sessions.map((/** @type {any} */ s) => sessionSendFacts(s, speaks, requester, members)) } };
}

/**
 * One session with `maySend` and `queuedMessages` as this coordinator says
 * them (withSendFacts), for /api/hosts and for a `list`.
 *
 * @param {any} s  a session as a box reported it
 * @param {boolean} speaks  whether its machine speaks 34
 * @param {{ email?: string|null, admin?: boolean }|null} requester
 * @param {string[]} members
 */
function sessionSendFacts(s, speaks, requester, members) {
  if (!s || typeof s !== 'object') return s;
  const asker = requester?.email ? { email: requester.email, members } : null;
  const { maySend: _box, queuedMessages: said, ...rest } = s;
  const waiting = Number.isSafeInteger(said) && said >= 0 && said <= 64 ? said : null;
  return { ...rest, maySend: Boolean(speaks && asker && mayActOn(s, asker)), ...(speaks ? { queuedMessages: waiting } : {}) };
}

/**
 * How many engine sign-ins one box's frame may carry: every member there is,
 * on both engines, and from 25 every person signed in there on their own.
 */
const MAX_ENGINE_SIGNINS = 800;

/**
 * One host, with everything private to somebody else removed.
 *
 * The host keeps its identity, its state, its capacity and its version. It
 * loses the per-session detail that is not the requester's, and `resumable`
 * with it — a list of names somebody cannot act on is an existence oracle
 * wearing a convenience.
 *
 * Its pinned admins are shaped for everybody, the admin included, because
 * whether the asker is one of them (`you`) is the part a phone draws from
 * (adminsSeenBy).
 *
 * @param {any} host
 * @param {{ email?: string|null, admin?: boolean }|null} requester
 * @param {{ actsFor?: string|null }|null|undefined} entry  the host's registry
 *   entry, for whom it acts, which `host` may not carry (registry.js list).
 *   Without one no pool entry is believed.
 * @param {string[]} [members]  the members the requester may act for (core.js
 *   #actsFor), for which of a box's engine sign-ins they are shown
 * @param {Map<string, string>} [people]  the fleet's addresses by `person.<tag>`
 *   (#peopleByOwner), to name whose sites an administrator is shown
 */
function visibleHost(host, requester, entry, members = [], people = new Map()) {
  // THE SITES ITS SESSIONS REACHED, each person's to see and nobody else's
  // but whoever administers the box (egressSeenBy).
  if (host?.health && 'egressSeen' in host.health) {
    const { egressSeen, ...rest } = host.health;
    const seen = egressSeenBy(egressSeen, host.health.protocol, requester, entry, people);
    host = { ...host, health: seen === undefined ? rest : { ...rest, egressSeen: seen } };
  }
  // AND WHAT IS ALLOWED FROM A PHONE, the machine's to the people it acts
  // for, and each person's own to them (egressAllowedBy).
  if (host?.health && 'egressAllowed' in host.health) {
    const { egressAllowed, ...rest } = host.health;
    const allowed = egressAllowedBy(egressAllowed, host.health.protocol, requester, entry, people);
    host = { ...host, health: allowed === undefined ? rest : { ...rest, egressAllowed: allowed } };
  }
  if (host?.health && 'admins' in host.health) {
    const { admins, ...rest } = host.health;
    const seen = adminsSeenBy(admins, requester);
    host = { ...host, health: seen ? { ...rest, admins: seen } : rest };
  }
  // WHO IS SIGNED IN TO WHICH ENGINE THERE, shaped for everybody, the admin
  // included, because what a box sends under this name is not carried as it
  // came (signinsSeenBy).
  if (host?.health && 'engineSignins' in host.health) {
    const { engineSignins, ...rest } = host.health;
    const seen = signinsSeenBy(engineSignins, host.health.protocol, requester, entry, members);
    host = { ...host, health: seen ? { ...rest, engineSignins: seen } : rest };
  }
  // WHAT A BOX OPENS FOR A PHONE'S WEB VIEW (docs/browse.md): whether it opens
  // a session's ports is everybody's, because each person's own session is
  // theirs to open; the names its owner listed and whether it opens the web
  // are the owner's settings, and the names are places on the owner's own
  // network, so only people who administer the box are shown them.
  if (host?.health?.browse && typeof host.health.browse === 'object' && !administers(entry ?? undefined, requester)) {
    host = { ...host, health: { ...host.health, browse: { sessions: host.health.browse.sessions === true, web: false, hosts: [] } } };
  }
  if (!requester || requester.admin || !host) return host;
  // WHOSE TEMPORARY MACHINE IT IS is an email, and a member is shown it only
  // when it is theirs, as /api/hosts/enrolled already did (enrolledHostsFor).
  // This route handed every member every runner's owner, before its first
  // health frame as well as after (third Workers audit).
  const owner = host.owner && emailOf(host.owner) !== String(requester.email || '').toLowerCase() ? null : host.owner;
  if (!host.health) return { ...host, ...('owner' in host ? { owner } : {}) };
  const sessions = Array.isArray(host.health.sessions)
    ? host.health.sessions.filter((/** @type {any} */ s) => ownedBy(s?.createdBy, requester))
    : host.health.sessions;
  const mine = new Set((sessions || []).map((/** @type {any} */ s) => s?.name));
  return {
    ...host,
    ...('owner' in host ? { owner } : {}),
    health: {
      ...host.health,
      sessions,
      // WHICH POOLS A BOX HOLDS TOKENS FOR is the people's who kept them: an
      // address on somebody's network and the names of their pools. A
      // member sees their own, AS PLACEMENT BELIEVES IT (xoFor): `owner` is
      // the box's word, and this took it from any box, so one another member
      // enrolled could name a member as the owner of a pool at an address it
      // chose and have it listed in her hosts as hers (fifth Workers audit).
      ...(Array.isArray(host.health.xo)
        ? { xo: entry ? xoFor({ actsFor: entry.actsFor ?? null, health: host.health }, String(requester.email || '').toLowerCase()) : [] }
        : {}),
      resumable: Array.isArray(host.health.resumable)
        ? host.health.resumable.filter((/** @type {any} */ n) => mine.has(n))
        : host.health.resumable,
      // THE BIN IS SOMEBODY'S TOO: the names and titles of forgotten
      // sessions and who forgot them. The sidecar sends `createdBy` so this
      // could filter on it, and nothing did, so every member saw everyone's.
      // The same rule as the live list, unattributed entries included.
      ...(Array.isArray(host.health.bin)
        ? { bin: host.health.bin.filter((/** @type {any} */ b) => ownedBy(b?.createdBy, requester)) }
        : {}),
    },
  };
}

/**
 * What a host may report: one of its sessions, `session.<what happened>`.
 * Nothing the coordinator records is in that namespace, so it is also how an
 * entry in the ring is known to be a host's word rather than the fleet's
 * (hostReported), across a restart and without a field to forge.
 */
const HOST_EVENT_RE = /^session\.[a-z][a-z-]{0,39}$/;

/**
 * What is kept of a start that waits for its machine: one asked for with a
 * new temporary machine, a machine from a hypervisor, or one kept ready. Its
 * words, a mode, and its checkpoint setting. ONE LIST, read in each of the
 * three places a start is held: it was three copies of the first four, and a
 * checkpoint setting added to `start` and to none of them was dropped exactly
 * where it matters most, on the machine that takes its work with it when it
 * ends, with the reply saying the session started. The phones sign a held
 * start over the same names (Fleet.swift placedGrants, Fleet.kt).
 */
export const HELD_START_KEYS = Object.freeze(['title', 'brief', 'mode', 'task', 'checkpointBranch', 'checkpointEvery', 'checkpointPublic']);

/**
 * What is kept of the start asked for beside a machine, as `start`'s own
 * rules will then be asked of it: the names above, and nothing else.
 *
 * AN INTERVAL WRITTEN AS DIGITS IS READ AS THE NUMBER IT IS. A held start is
 * not an intent: it arrives beside a provision as an app wrote it, and both
 * phones carry it as words, the mode and the task among them. On the wire
 * `checkpointEvery` is an integer, so there is one spelling to sign, and the
 * start this becomes carries the integer; the grant the phone signs for it
 * holds either spelling to the same value (intent-signature.js compares a
 * grant's `match` as text). Anything that is not whole digits is left as it
 * came, and refused by the parameter's own rule.
 *
 * @param {Record<string, any>} startAfter
 * @returns {Record<string, any>}
 */
function heldStartOf(startAfter) {
  /** @type {Record<string, any>} */
  const wanted = {};
  for (const k of HELD_START_KEYS) {
    if (startAfter[k] !== undefined && startAfter[k] !== null) wanted[k] = startAfter[k];
  }
  if (typeof wanted.checkpointEvery === 'string' && /^[0-9]{1,3}$/.test(wanted.checkpointEvery)) wanted.checkpointEvery = Number(wanted.checkpointEvery);
  return wanted;
}

/**
 * What is wrong with a held start beyond each parameter's own shape, or null:
 * a checkpoint setting that says no branch, and one for a machine that is
 * given nobody to push as.
 *
 * @param {Record<string, any>} start @param {string} [platform]
 * @returns {string|null}
 */
function heldStartProblem(start, platform = '') {
  const said = checkpointProblem(start);
  if (said) return said;
  if (start.checkpointBranch !== undefined && platform === 'windows') {
    return `${CHECKPOINT_HOST_WHY.windows} Ask for a Linux or macOS machine, or start this session without a checkpoint. Nothing was started.`;
  }
  return null;
}

/** How much of the 200-entry ring hosts' news may hold, all of them and each. */
const HOST_EVENTS = 100;
const HOST_EVENTS_EACH = 25;
/** And how much one person's records may, as one host's (#makeRoom). */
const ACTOR_EVENTS_EACH = 25;

/**
 * A Remote Control link as the hub finds one in a pane (src/core/pane.js
 * RC_URL_RE), the whole of the value and over https, or null. What a box
 * puts in an event's `url` is the box's word, and this is the only shape the
 * field has ever carried (core.js onHostMessage, and fleet_events).
 *
 * @param {unknown} v
 * @returns {string|null}
 */
export function rcLink(v) {
  if (typeof v !== 'string' || v.length > 500 || !v.startsWith('https://')) return null;
  return v.match(RC_URL_RE)?.[0] === v ? v : null;
}

/**
 * Did a host write this, rather than the coordinator? See HOST_EVENT_RE.
 *
 * OR CHOOSE WHEN IT WAS WRITTEN. `host.degraded` and `host.recovered` are the
 * coordinator's words about a box's health frames, and the box decides how
 * often its health changes: counted as the coordinator's own, a new hub
 * reason per frame wrote one per frame into the share the audit records keep
 * (third Workers audit). A host cannot send either itself (HOST_EVENT_RE), so
 * the name still cannot be forged. `xo.pool-lost` and `xo.pool-back` are the
 * same kind of thing: the coordinator's words about what a box's frames say
 * of a pool, at a moment the box chose. So are `xo.storage-lost` and
 * `xo.storage-back`, about its storage.
 *
 * @param {any} e
 */
export function hostReported(e) {
  return typeof e?.event === 'string'
    && (e.event.startsWith('session.') || e.event === 'host.degraded' || e.event === 'host.recovered'
      || e.event === 'xo.pool-lost' || e.event === 'xo.pool-back'
      || e.event === 'xo.storage-lost' || e.event === 'xo.storage-back');
}

/**
 * The event ring, minus other people's work.
 *
 * An event with neither an actor nor a session name is fleet topology — a host
 * connected, a credential was revoked — and stays. Anything naming a person or
 * a session is theirs.
 *
 * This is not tidiness. The ring records "somebody asked for connect claude
 * for the box itself" the moment an admin starts a box login, which is the
 * timing half of a real attack: it tells a member exactly when a login is open
 * to be finished. The login flow now refuses that, and the feed should not
 * have been offering the schedule either.
 *
 * @param {any[]} events
 * @param {{ email?: string|null, admin?: boolean }|null} requester
 */
function visibleEvents(events, requester) {
  if (!requester || requester.admin) return events;
  return events.filter((e) => {
    if (!e) return false;
    if (!e.actor && !e.name) return true;
    return ownedBy(e.actor, requester);
  });
}

/** How many events a catch-up returns. One number, two coordinators. */
const EVENT_PAGE = 50;

/**
 * How long a fan-out read waits for any single host. Deliberately much shorter
 * than the intent timeout: a mutating intent addressed to one host is worth
 * waiting a minute for, but a read fanned to everyone must not let its slowest
 * member set the price for the whole fleet.
 */
const FANOUT_TIMEOUT_MS = 10_000;

/**
 * How long before the same host fact is worth saying again.
 *
 * An hour. Long enough that a flapping or restarting box says it once, short
 * enough that a machine still broken tomorrow morning says so again — a fault
 * reported once at midnight and never repeated is a fault somebody scrolls
 * past.
 */
const HOST_STATE_QUIET_MS = 60 * 60_000;

/**
 * How long a pool must be gone from Xen Orchestra, by the box's own count,
 * before its owner is told (#onPoolsSeen). Five minutes: a pool master
 * restarting for an update is back well inside it, and a pool still gone
 * after it is not coming back by itself.
 */
const POOL_LOST_AFTER_MS = 5 * 60_000;
/** And how long before the same pool is said to be gone again: an hour, as a host's fault (#poolLost). */
const POOL_LOST_QUIET_MS = 60 * 60_000;
/** How many addresses one person may be told about in that hour (#poolLost), and how many storage repositories (#storageLostSay). */
const POOLS_LOST_EACH = 8;
/**
 * How long a storage repository must stay disconnected on some of its hosts,
 * by its own count, before its owner is told (#onStorageSeen). Fifteen
 * minutes: the reconnect watchdog plugs a connection that has been down for
 * three and tries again on a doubling wait, and a host still booting plugs
 * its own, so storage still out after this is past what fixes itself.
 */
const STORAGE_LOST_AFTER_MS = 15 * 60_000;
/**
 * How long storage said to be out, and never seen back, is remembered as
 * still to be said back: a day, as the box remembers an SR it has stopped
 * seeing. Storage still out is said again every hour, which keeps it.
 */
const STORAGE_OPEN_MS = 24 * 60 * 60_000;
/**
 * How many of those are kept across a rebuild (serialisePushLimits): sixteen
 * of the widest rows restore admits are about 16 KB, beside the pools' 105,
 * inside the 128 KiB a Durable Object value holds
 * (test/do-key-bounds.test.js measures it).
 */
const MAX_STORAGE_LOST_ROWS = 16;

/**
 * Whether a row of storage said to be out is still worth keeping: inside
 * its hour's quiet, or with its recovery still to be said and less than a
 * day old.
 *
 * @param {{ at: number, open: boolean }} v @param {number} now
 */
function storageRowLive(v, now) {
  return now - v.at < (v.open ? STORAGE_OPEN_MS : POOL_LOST_QUIET_MS);
}

/**
 * The storage a box lists as disconnected in one `xo[]` entry, narrowed to
 * the shape it is read in: an id fit for a key, a name a person can read, how
 * many connections are out and of how many. At most eight, as the box sends.
 * Anything else is not read, so nothing of a PBD's beyond the counts could
 * reach a push if a box sent it.
 *
 * @param {unknown} list
 * @returns {Array<{ id: string, name: string, out: number, of: number }>}
 */
function narrowStorage(list) {
  if (!Array.isArray(list)) return [];
  /** @type {Array<{ id: string, name: string, out: number, of: number }>} */
  const kept = [];
  for (const s of list.slice(0, 8)) {
    const id = String(s?.id ?? '');
    const out = Number(s?.out);
    const of = Number(s?.of);
    if (!/^[\w.:-]{1,64}$/.test(id) || !Number.isInteger(out) || !Number.isInteger(of) || out < 1 || of < out || of > 64) continue;
    if (kept.some((k) => k.id === id)) continue;
    const name = String(s?.name || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 80) || id;
    kept.push({ id, name, out, of });
  }
  return kept;
}

/**
 * Names as a person lists them: "a", "a and b", "a, b and c", and past
 * three "a, b and 3 more".
 *
 * @param {string[]} names
 */
function spokenList(names) {
  if (names.length <= 2) return names.join(' and ');
  return `${names[0]}, ${names[1]} and ${names.length === 3 ? names[2] : `${names.length - 2} more`}`;
}
/**
 * The category a pool's loss is pushed under when its owner can reconnect
 * it: one action, Reconnect, which opens the app into the reconnect with the
 * admin sign-in behind Face ID or the fingerprint. Both apps register it.
 */
const POOL_RECONNECT_CATEGORY = 'fleet.pool.reconnect';
/** A pool's own machine asking to join: the one button, Let it in, which opens Machines. */
const HOLDER_JOIN_CATEGORY = 'fleet.holder.join';

/**
 * How many removals are kept for boxes that have not yet confirmed them
 * (#removed): two hundred addresses at their widest is under 70KB, inside one
 * Durable Object value, and more people than that removed while one box was
 * away is said rather than kept (#pruneRemovals).
 */
const MAX_REMOVALS_KEPT = 200;
/** How long a box that did not confirm a forgetting waits before its reports ask it again (#askForget). */
const FORGET_RETRY_MS = 5 * 60_000;
/** The sign-ins a box is asked to forget for somebody it holds them for no longer (#handBack, #askBackOld). */
const HANDED_BACK_SIGN_INS = Object.freeze(['github', 'cloudflare', 'claude']);
/**
 * What a removal does to the sign-ins a box holds from the person's vault,
 * which no `unlink` reaches (#forgetOnBoxes). Said as the minter does it
 * and the box is asked to: the deleting is the box's, on its next ask.
 */
const VAULT_AFTER_REMOVAL =
  'The vault gives no box anything of theirs from now on, and a box deletes what it held from there on its next ask, within ten minutes, which a box does only if it is honest.';

/**
 * How often a box's sessions may buzz a phone (#mayPush).
 *
 * The same kind of news about one session once in thirty seconds: less than
 * the two of the watcher's twenty-second polls it takes to say it twice.
 *
 * Sixty pushes in any hour per person, with no rate inside the hour, so
 * however many of somebody's sessions finish in the same minute, they all
 * arrive. Sixty is one a minute for an hour, which is more than a person
 * reads; the ring and the app's list still hold every one past it. And it is
 * a share of the relay's 600 an hour (relay.js LIMITS.push) that a fleet with
 * a few admin phones, each sent every unattributed event, can afford to give
 * any one member without that member's boxes being able to spend everybody
 * else's.
 */
const HOST_PUSH_QUIET_MS = 30_000;
const HOST_PUSHES_EACH = 60;
const HOST_PUSH_WINDOW_MS = 60 * 60_000;
/**
 * How many people's spent allowances are kept across a rebuild, and how many
 * pool losses (serialisePushLimits): 64 people at a full hour each and 64 of
 * the longest owner-and-address keys restore admits are 105 KB, inside the
 * 128 KiB a Durable Object value holds (test/do-key-bounds.test.js measures
 * it).
 */
const MAX_PUSH_LIMIT_ROWS = 64;
/**
 * How many Xen Orchestras' watchdog answers are kept (serialiseXoWatchdogs):
 * one row per person and address, 64 of the widest key restore admits with
 * a word, a time and a box's name beside it is under 40 KB, and a fleet
 * with more Xen Orchestras than that loses the oldest answer, which is the
 * push saying what it said before anything was learned.
 */
const MAX_XO_WATCHDOGS = 64;
/**
 * What a job can say about Fleetwright's reconnect watchdog on a Xen
 * Orchestra (xo-setup.js, status): `loaded`, setup listed it loaded or loaded
 * it; `absent`, the plugins were listed and it was not among them; `added`,
 * the watchdog job put it on the disk and did not see it load. Nothing else
 * is believed, and a job that could not tell says nothing (C-5).
 */
const XO_WATCHDOG_STATES = Object.freeze(['loaded', 'absent', 'added']);
/** @typedef {'loaded'|'absent'|'added'} XoWatchdogState */

/**
 * A start as it is kept while its machine comes up (HELD_START_KEYS).
 * @typedef {{ title?: string, brief?: string, mode?: string, task?: string, checkpointBranch?: string, checkpointEvery?: number, checkpointPublic?: string }} HeldStart
 */

/** Events worth waking somebody for. The rest are for the log. */
const NOTIFIABLE = new Set([
  // A SESSION WHOSE CHECKPOINTS STOPPED BEING PUSHED (protocol 35). Its
  // person was told their work is being saved to a branch, and it is not. A
  // box says it when it begins, once, not on every pass that fails.
  'session.checkpoint-failed',
  // A MESSAGE THAT WAS NEVER TYPED (protocol 34). A queue that forgets
  // without saying so is a queue that lies: the person was told `queued`,
  // and this is the only other thing they will ever hear of that message.
  // Queued and delivered do not buzz: whoever sent it has the reply.
  'session.message-dropped',
  'session.awaiting-input',
  'session.ended',
  'session.error',
  'session.rc-online',
  // Gated further in #onHostEvent: only a job handed over, or a temporary
  // machine, is worth a buzz for coming back to its prompt.
  'session.ready',
  // A BOX THAT CANNOT START SESSIONS, and its recovery. This list was sessions
  // only, so the one fact that stops the whole fleet working reached a journal
  // and nothing else — deb132 spent thirty hours signed out, warning hourly,
  // while the phone said nothing.
  'host.degraded',
  'host.recovered',
  // BOTH ENDS OF THE AUTO-RESTART. A fleet that quietly restarts things is
  // one nobody can debug — the session's own conversation history will not
  // explain a gap it did not cause — and giving up has to be louder than
  // trying, because that is the point at which a person is needed and nothing
  // further is going to happen without them.
  'session.restarted',
  'session.stuck',
  // ONE OF A MEMBER'S ENGINES STOPPED AND THE NEXT TOOK OVER (docs/engines.md).
  // Said, for the reason a restart is: a session that quietly changes what
  // is running it is one nobody can explain afterwards.
  'session.engine',
  // A SESSION REFUSED A SITE ITS LIST DOES NOT HOLD (protocol 31): the
  // moment a person can do something about it from the phone. A box says it
  // once an hour a session at most, and counts the rest (`more`).
  'session.egress-blocked',
]);

// The prefix both apps register their answer categories under, declared in
// push.js beside the rule that keeps it off a phone with no key.
export { PROMPT_CATEGORY };

/**
 * The titles of a job's notifications, by state. The phones draw the same
 * words for the same state (XOSetupWords and XOPolicy.statusLine on iOS,
 * XoSetupNotice on Android), so the banner and the screen say one thing.
 *
 * A policy job's end is not a hypervisor added, which is what the first
 * version said for both, because policy jobs did not report at all.
 */
const SETUP_TITLES = Object.freeze({ running: 'Adding a hypervisor', done: 'Hypervisor added', failed: 'Hypervisor setup stopped', cancelled: 'Hypervisor setup cancelled' });
const POLICY_TITLES = Object.freeze({ running: 'Changing what the fleet may use', done: 'What the fleet may use is changed', failed: 'The change stopped', cancelled: 'The change was cancelled' });
/**
 * An install's: a pool with no Xen Orchestra, which the job installs and then
 * adds. Its end is both, so "done" says both rather than only the second.
 */
const DEPLOY_TITLES = Object.freeze({ running: 'Installing Xen Orchestra', done: 'Xen Orchestra installed and added', failed: 'Installing Xen Orchestra stopped', cancelled: 'Installing Xen Orchestra cancelled' });
/**
 * A reconnect's: Xen Orchestra's servers reconnected for a pool the fleet's
 * token stopped seeing. What the person wants back is the pools, so the end
 * says whether they came back rather than what was done to the servers.
 */
/**
 * Why a lasting machine was not made from an image whose machines cannot be
 * shown to run microVMs (#lasting): in the phones' words for the same fact
 * (LastingWords), with what to do where there is something.
 *
 * @param {string} kind @param {{ nested?: string|null, nestedWhy?: string|null, nestedNode?: string|null }} image
 */
export function nestedRefusal(kind, image) {
  if (image.nestedWhy === 'node_off') {
    return `${image.nestedNode || 'Its node'} had nested virtualization off when this cluster was last set up, so a machine there couldn\u2019t run microVMs. Nothing was made.`;
  }
  if (image.nestedWhy === 'not_checked') {
    return 'This cluster was set up before Fleetwright checked for nested virtualization. Set it up again from its page, then ask again. Nothing was made.';
  }
  if (image.nestedWhy === 'no_hvm') {
    return 'A host in this pool has no hardware virtualization, so a machine there couldn\u2019t run microVMs. Nothing was made.';
  }
  return `The machine managing this ${kind === 'proxmox' ? 'cluster' : 'pool'} could not tell whether that image\u2019s machines can have nested virtualization, so nothing was made.`;
}

/**
 * WHERE A LASTING MACHINE WAS MADE (`lasting: { kind, address }` on its
 * snapshot row), from its enrolment and never from anything it says: the
 * join token it spent was minted with it (#lasting). Shown to the person
 * whose machine it is, which is whose hypervisor it is on, and to the fleet's
 * admin; nobody else is shown an address on somebody's network.
 *
 * @param {any} enrolled  its hosts.js row @param {{ email?: string|null, admin?: boolean }|null} requester
 */
function lastingOn(enrolled, requester) {
  const on = enrolled?.madeOn;
  if (!on || typeof on !== 'object' || (on.kind !== 'proxmox' && on.kind !== 'xo') || typeof on.address !== 'string') return {};
  const mine = typeof requester?.email === 'string' && requester.email && emailOf(enrolled.enrolledBy) === requester.email.toLowerCase();
  return !requester || requester.admin || mine ? { lasting: { kind: on.kind, address: on.address } } : {};
}

/**
 * WHERE A MACHINE FROM AN IMAGE GOES, in a word, as both phones say it under
 * New session › Where (Fleet.swift and Fleet.kt, VMImage.label). Asked, of a
 * list of images that each ended "on fleetwright": "Is it on proxmox or on
 * xcp where is it going to go?" A Proxmox VE cluster's pool is always
 * `fleetwright`, so the pool's name did not say. The kind does, and alone:
 * "on Proxmox or on XCP is enough; if we need sub pickers from there we can
 * do it". A kind not given is Xen Orchestra, as everything was before
 * Proxmox VE.
 *
 * @param {string|null|undefined} kind @param {string|null} [provider]
 */
export function imageWhere(kind, provider = null) {
  // A BOX OF THE PERSON'S OWN IS NAMED, by its own name, which is where the
  // machine is (docs/api-engines.md). Every one this coordinator lists says
  // its name (xoFor, placeOwn); the words for one that did not are the
  // phones' own for that case, and are held equal to them
  // (test/api-engines-in-apps.test.js), so they change with the phones.
  if (kind === 'sandbox') return provider || 'a sandbox provider';
  return kind === 'proxmox' ? 'Proxmox' : 'XCP-ng';
}

/**
 * WHICH KIND OF PLACE an entry in a box's report is, in the box's own word
 * and one of three: a Proxmox VE cluster, a place that is not a hypervisor
 * (`sandbox`, which this coordinator believes only as a box of the person's
 * own, placeOwn and xoFor), or Xen Orchestra, which is what an entry that
 * says nothing is, as every entry was before the other two.
 *
 * @param {any} e
 * @returns {'xo'|'proxmox'|'sandbox'}
 */
export function placeKind(e) {
  return e?.kind === 'proxmox' ? 'proxmox' : e?.kind === 'sandbox' ? 'sandbox' : 'xo';
}

/**
 * Which box a `sandbox` entry is on, as that box names itself, bounded.
 * Null for a hypervisor's entry and for one that did not say.
 *
 * @param {any} e
 * @returns {string|null}
 */
export function placeProvider(e) {
  return placeKind(e) === 'sandbox' && typeof e?.provider === 'string' && e.provider.trim() ? e.provider.trim().slice(0, 24) : null;
}

/**
 * Whether a sandbox entry is a box of the person's own
 * (src/fleet/host/own-pools.js; docs/api-engines.md, "A machine on a box of
 * your own"). Only `true` is true, and an entry that is not one is not
 * listed at all (xoFor): what a box from before this release reported under
 * `sandbox` without it was a machine rented at a sandbox provider, which
 * this release does not make.
 *
 * @param {any} e
 * @returns {boolean}
 */
export function placeOwn(e) {
  return placeKind(e) === 'sandbox' && e?.own === true;
}

const PVE_TITLES = Object.freeze({ running: 'Setting up Proxmox VE', done: 'Proxmox VE set up', failed: 'Proxmox VE was not set up', cancelled: 'Setting up Proxmox VE cancelled' });
const WATCHDOG_TITLES = Object.freeze({ running: 'Adding the reconnect watchdog', done: 'Watchdog added', failed: 'The watchdog was not added', cancelled: 'Adding the watchdog cancelled' });
const RECONNECT_TITLES = Object.freeze({ running: 'Reconnecting Xen Orchestra\u2019s servers', done: 'Pools back', failed: 'The pools did not come back', cancelled: 'Reconnecting cancelled' });

/**
 * Where an onboarding job has got to, as a host may report it.
 *
 * @typedef {object} SetupProgress
 * @property {number} step   index into XOSETUP_STEPS of the step now running, or the count when finished
 * @property {number} of     how many steps there are
 * @property {string} phase  the step's key, or `done`
 * @property {'running'|'done'|'failed'|'cancelled'} state
 * @property {'setup'|'policy'|'deploy'|'watchdog'|'pve'|'reconnect'} purpose  adding a pool, changing what the fleet may use on one,
 *   installing Xen Orchestra on a pool that has none and then adding it, or reconnecting Xen Orchestra's
 *   servers for a pool it stopped showing
 * @property {number|null} fill  how far the step now running has got, in thousandths, when the host can
 *   tell (the edge router's download and disk), or null
 * @property {'edge'|'image'|'holder'|null} build  what the step is building, from a fixed list, or null
 * @property {number|null} stage  which part of that build is running, from 1, or null
 * @property {number|null} stages  how many parts it has, or null
 * @property {string|null} doing  what the part's bytes are doing, from XOBUILD_DOING, or null while none move
 * @property {number|null} done   megabytes moved so far, or null with `doing`
 * @property {number|null} total  megabytes in all, or null with `doing`
 * @property {string} text   one sentence for the person, never shown on a Live Activity
 * @property {number} at
 */

/**
 * A build VM's report token as storage gave it back, or null for a row that
 * is not one: the hash, when it stops, and how many reports it has carried.
 *
 * @param {any} r
 * @returns {{ hash: string, expiresAt: number, reports: number }|null}
 */
function narrowReporter(r) {
  if (!r || typeof r !== 'object' || typeof r.hash !== 'string' || !/^[0-9a-f]{64}$/.test(r.hash)) return null;
  if (!Number.isFinite(r.expiresAt) || !Number.isInteger(r.reports) || r.reports < 0) return null;
  return { hash: r.hash, expiresAt: Number(r.expiresAt), reports: r.reports };
}

/**
 * A host's progress report, narrowed to its known shape or refused.
 * NARROWED, NOT FORWARDED, for the reason promptForPush gives: what a host
 * sends crosses into a payload the coordinator signs its name to.
 *
 * @param {any} msg
 * @returns {SetupProgress|null}
 */
export function narrowProgress(msg) {
  const of = Number(msg?.of);
  const step = Number(msg?.step);
  if (!Number.isInteger(of) || of < 1 || of > 32 || !Number.isInteger(step) || step < 0 || step > of) return null;
  const state = String(msg?.state || '');
  if (!['running', 'done', 'failed', 'cancelled'].includes(state)) return null;
  // A POLICY JOB REPORTS TOO, once it is building something that takes
  // minutes (the edge router's download), and its last two steps are its own.
  // A host that predates `purpose` sends none, and only adds pools.
  // AN INSTALL REPORTS from its first step, and its steps are its own and
  // then onboarding's, so a deploy phase from a host that did not say it is
  // one is refused like any phase onboarding does not have.
  // A RECONNECT the same way: its steps are its own after onboarding's
  // first two, and a host that says it is one is held to them.
  // ADDING THE WATCHDOG the same way again: its steps are its own.
  // SETTING UP PROXMOX VE too, with its own steps (PVESETUP_STEPS).
  const purpose = ['policy', 'deploy', 'watchdog', 'pve', 'reconnect'].includes(msg?.purpose) ? msg.purpose : 'setup';
  const phase = String(msg?.phase || '');
  const steps = { policy: XOPOLICY_STEPS, deploy: XODEPLOY_STEPS, watchdog: XOWATCHDOG_STEPS, pve: PVESETUP_STEPS, reconnect: XORECONNECT_STEPS, setup: XOSETUP_STEPS }[/** @type {SetupProgress['purpose']} */ (purpose)];
  if (!steps.includes(phase) && phase !== 'done') return null;
  return {
    step,
    of,
    phase,
    state: /** @type {SetupProgress['state']} */ (state),
    purpose: /** @type {SetupProgress['purpose']} */ (purpose),
    // THE WHOLE SENTENCE, within reason. A job's end says what stopped it,
    // what it left behind and what to do next, and the box writes that as
    // one sentence of a few hundred characters; at 200 the phone got "…so"
    // and the person got nothing to act on. 700 is room for the longest end
    // a box writes (600, its own cap) and fits a sealed push with room
    // (push-encryption.test.js).
    text: msg?.text ? String(msg.text).replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, SETUP_TEXT_MAX) : '',
    // HOW FAR INTO THE STEP, in thousandths, for a step that is bytes
    // moving and can say so: the edge router's build is most of a policy
    // job, and "step 5 of 5" alone held the bar at four fifths for minutes.
    // A number and nothing else, so a Lock Screen can draw it.
    fill: Number.isInteger(msg?.fill) && msg.fill >= 0 && msg.fill <= 1000 ? msg.fill : null,
    // WHAT IS BEING BUILT AND WHICH PART OF IT, so a Lock Screen can say
    // "Building the machine image, part 2 of 4" rather than a bare
    // percentage. Asked for: "Why no actual updates in the live activity?"
    // A key from a fixed list and two small numbers, the only kinds of
    // thing a Live Activity may carry (push.js, ActivityUpdate).
    build: ['edge', 'image', 'holder'].includes(msg?.build) ? msg.build : null,
    ...stageOf(msg),
    // WHAT THE BYTES ARE DOING, and how many of how many, in megabytes:
    // the sentence beside them names the release and the storage and never
    // reaches a Lock Screen, so this is what one says instead. A key from
    // the fixed list and two counts, held to each other and to a terabyte.
    ...doingOf(msg),
    at: Date.now(),
  };
}

/** @param {any} msg @returns {{ doing: string|null, done: number|null, total: number|null }} */
function doingOf(msg) {
  const done = Number(msg?.done);
  const total = Number(msg?.total);
  return XOBUILD_DOING.includes(msg?.doing) && Number.isInteger(done) && Number.isInteger(total) && total >= 1 && total <= 1_000_000 && done >= 0 && done <= total
    ? { doing: msg.doing, done, total }
    : { doing: null, done: null, total: null };
}

/** @param {any} msg @returns {{ stage: number|null, stages: number|null }} */
function stageOf(msg) {
  const stage = Number(msg?.stage);
  const stages = Number(msg?.stages);
  return Number.isInteger(stage) && Number.isInteger(stages) && stages >= 1 && stages <= 8 && stage >= 1 && stage <= stages
    ? { stage, stages }
    : { stage: null, stages: null };
}

/**
 * How long a Live Activity waits between updates that only move the bar.
 * Apple budgets an app's high-priority activity updates and throttles it
 * past the budget, which is what froze the Lock Screen at 5%: a disk upload
 * reported every 5% of every part, each at priority 10. So news (a step, a
 * part, an end) goes at once at priority 10, and the bar moving goes at
 * priority 5, which Apple delivers as it can, at most this often.
 */
export const ACTIVITY_FILL_EVERY_MS = 30_000;

/**
 * A probe answer, narrowed to the fields a probe has.
 *
 * @param {any} p
 */
export function narrowProbe(p) {
  if (!p || typeof p !== 'object') return { reachable: false, xo: null, tls: false, cert: null, certificate: null, version: null };
  const cert = typeof p.cert === 'string' && CERT_PIN_RE.test(p.cert) ? p.cert : null;
  return {
    reachable: p.reachable === true,
    // null is cannot-tell: a host that reached something it could not identify
    // has not said it is not Xen Orchestra.
    xo: p.xo === true ? true : p.xo === false ? false : null,
    tls: p.tls === true,
    cert,
    certificate: cert ? narrowCertificate(p.certificate) : null,
    version: typeof p.version === 'string' ? p.version.slice(0, 40) : null,
    // WHETHER PROXMOX VE ANSWERED on its API port, so the phone tells the
    // kind without asking. Only when the box said: an older one did not look.
    ...(typeof p.pve === 'boolean' ? { pve: p.pve } : {}),
    // WHETHER IT LOOKED AT ALL: a box that knows the Proxmox VE look always
    // answers with the field, null for nothing there; one from before it
    // leaves it out. Without this the phone said the fleet's machines found
    // no Proxmox VE when the only machine had never looked.
    pveLooked: 'pve' in p && (p.pve === null || typeof p.pve === 'boolean'),
    // ONLY WHEN THE HOST ANSWERED THE SSH QUESTION. A host too old to know
    // it probed for Xen Orchestra instead and said nothing about SSH, and an
    // `ssh` entry built here for it would be a claim nobody made.
    ...(p.ssh && typeof p.ssh === 'object' ? { ssh: narrowSsh(p.ssh) } : {}),
  };
}

/**
 * Hex as unpadded base64, OpenSSH's form for a digest. btoa rather than
 * Buffer, because this runs in the Worker too.
 *
 * @param {string} hex
 */
function hexToBase64(hex) {
  return btoa(String.fromCharCode(...(hex.match(/../g) ?? []).map((h) => parseInt(h, 16)))).replace(/=+$/, '');
}

/** The host key types a pool master may answer with, as OpenSSH names them. */
export const SSH_KEY_TYPES = Object.freeze(['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'ssh-rsa']);
/** What installing Xen Orchestra needs on the machine, by the names a probe may report missing. */
export const DEPLOY_TOOLS = Object.freeze(['bash', 'ssh', 'ssh-keyscan', 'python3', 'getopt', 'sed', 'mktemp']);

/**
 * What a machine found over SSH at the pool master's address, narrowed to a
 * key and a yes or no. Each key carries its fingerprint twice: as OpenSSH
 * prints it, for the person to compare with the pool master's console, and
 * as hex, the `pin` a `deploy` is begun with.
 *
 * `reachable` and `deploy` keep null as cannot tell: a machine without
 * `ssh-keyscan` has not found the address unreachable, and one that could
 * not look for its tools has not said it lacks them. Keys are each a type
 * from the list and a fingerprint of the one shape, and nothing else the pool
 * master sent travels.
 *
 * @param {any} s
 */
export function narrowSsh(s) {
  const keys = Array.isArray(s?.keys)
    ? s.keys
        .filter(
          (/** @type {any} */ k) =>
            k &&
            SSH_KEY_TYPES.includes(k.type) &&
            typeof k.fingerprint === 'string' &&
            SSH_HOST_KEY_RE.test(k.fingerprint) &&
            typeof k.sha256 === 'string' &&
            CERT_PIN_RE.test(k.sha256) &&
            // The two must be the same digest, or the person would compare
            // one key and the machine be pinned to another.
            hexToBase64(k.sha256) === k.fingerprint.slice('SHA256:'.length),
        )
        .slice(0, SSH_KEY_TYPES.length)
        .map((/** @type {any} */ k) => ({ type: String(k.type), fingerprint: String(k.fingerprint), sha256: String(k.sha256) }))
    : [];
  return {
    reachable: s?.reachable === true ? true : s?.reachable === false ? false : null,
    keys,
    deploy: s?.deploy === true ? true : s?.deploy === false ? false : null,
    missing: Array.isArray(s?.missing) ? DEPLOY_TOOLS.filter((t) => s.missing.includes(t)) : [],
    // WHY IT WAS NOT REACHED, in the box's words, for the row beside that
    // machine on the phone: ssh-keyscan's own ("Connection refused") or how
    // long it listened. Only beside a no, one line of printable text, cut to
    // a line's length: the box's words, carried and not believed. Asked for,
    // after "Couldn't reach 192.168.1.128 over SSH" from machines that
    // reached the same address over HTTPS, with nothing to say which half
    // failed or why.
    ...(s?.reachable === false && typeof s?.said === 'string' && sshSaid(s.said) ? { said: sshSaid(s.said) } : {}),
  };
}

/** A box's reason, as one short printable line, or empty. @param {string} said */
function sshSaid(said) {
  return said.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
}

/** What can be wrong with a certificate, as a probe names it. */
export const CERT_PROBLEMS = Object.freeze(['self-signed', 'untrusted-issuer', 'expired', 'not-yet-valid', 'name-mismatch']);

/**
 * What a certificate says about itself and whether it checks out, narrowed to
 * what the phone shows before the person accepts it.
 *
 * `trusted` is true only when the host said so AND named no problem: a
 * certificate the phone is told is fine is never asked about, so the doubtful
 * case has to land on the side that asks. Absent or malformed is null, which
 * the apps treat the same way.
 *
 * @param {any} c
 */
export function narrowCertificate(c) {
  if (!c || typeof c !== 'object') return null;
  /** @param {unknown} v @param {number} max */
  const text = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, max) : null);
  /** @param {unknown} v */
  const when = (v) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : null);
  const problems = Array.isArray(c.problems) ? CERT_PROBLEMS.filter((k) => c.problems.includes(k)) : [];
  return {
    trusted: c.trusted === true && problems.length === 0,
    problems,
    subject: text(c.subject, 200),
    issuer: text(c.issuer, 200),
    notBefore: when(c.notBefore),
    notAfter: when(c.notAfter),
    names: Array.isArray(c.names) ? c.names.filter((/** @type {unknown} */ n) => typeof n === 'string').slice(0, 20).map((/** @type {string} */ n) => n.slice(0, 255)) : [],
  };
}

/**
 * The answerable part of a host's prompt, narrowed to what a notification may
 * carry, or null if there is nothing to answer.
 *
 * NARROWED RATHER THAN FORWARDED, and the reason is which way the trust runs.
 * A host is a machine somebody else enrolled; everything it sends crosses into
 * a payload the coordinator signs its own name to and pushes at a phone. The
 * fields below are the whole of what an answer needs — which question, what
 * kind, and which digit each button types — so anything else the host put on
 * `prompt` stops here rather than being passed along because it happened to be
 * in the object.
 *
 * The shapes are checked, not assumed. `id` is what promptId() produces, the
 * slots are what prompt.js declares, and an index outside 1-9 is not a thing
 * the answer verb accepts (see src/fleet/protocol/intents.js). A host that
 * sends something else gets a notification with no actions on it, which is the
 * behaviour every host had before this existed.
 *
 * @param {any} prompt
 * @returns {{ id: string, kind: string, answers: string, category: string }|null}
 */
export function promptForPush(prompt) {
  if (!prompt || typeof prompt !== 'object') return null;
  const id = String(prompt.id ?? '');
  const kind = String(prompt.kind ?? '');
  if (!/^[0-9a-f]{8}$/.test(id) || !/^[a-z]{1,16}$/.test(kind)) return null;

  const actions = Array.isArray(prompt.actions) ? prompt.actions : [];
  /** @type {string[]} */
  const answers = [];
  for (const action of actions) {
    const slot = String(action?.slot ?? '');
    const index = Number(action?.index);
    if (!/^[a-z]$/.test(slot) || !Number.isInteger(index) || index < 1 || index > 9) continue;
    if (answers.some((a) => a.startsWith(`${slot}:`))) continue;
    answers.push(`${slot}:${index}`);
  }
  // ONE BUTTON IS NOT A DECISION — the same bar answerActions() applies on the
  // host, restated here because this side cannot assume that ran.
  if (answers.length < 2) return null;

  // A STRING, because FCM data values are. Two pairs, so the comma form costs
  // seven bytes against a JSON array's twenty-five, on a payload capped at 4 KB
  // that is mostly ciphertext once a device registers a key.
  //
  // THE CATEGORY IS IN THE CLEAR AS WELL AS IN THE ENVELOPE. iOS reads it to
  // decide which buttons to draw, which happens before the app is consulted
  // and therefore before anything could be decrypted — so on a device that
  // has registered a push key this is the one field Apple or Google can read.
  // A device with none is not sent it at all (clearCategory in push.js).
  //
  // It names the KIND of question and never the question: "a session on this
  // fleet is at a permission prompt". That is strictly less than the same
  // request already discloses — `apns-collapse-id` has carried the session NAME
  // in the clear since notifications learned to replace each other — and it is
  // the price of the buttons existing at all.
  return { id, kind, answers: answers.join(','), category: `${PROMPT_CATEGORY}.${kind}` };
}

/** @param {Record<string, any>} event */
export function describeEvent(event) {
  switch (event.event) {
    case 'session.awaiting-input':
      return event.text || 'is waiting for you';
    case 'session.ended':
      return 'finished';
    case 'session.error':
      return event.text || 'hit an error';
    case 'session.rc-online':
      return 'is ready to drive';
    case 'session.ready':
      return event.text || 'is back at its prompt';
    case 'session.restarted':
      return event.text || 'was restarted after going idle';
    case 'session.stuck':
      return event.text || 'keeps going idle and a restart is not fixing it';
    case 'host.degraded':
      return event.text || 'cannot start sessions';
    case 'host.recovered':
      return event.text || 'is reporting normally again';
    case 'session.egress-blocked':
      return event.text === EGRESS_LAN_BLOCKED_SAYS ? EGRESS_LAN_BLOCKED_SAYS : EGRESS_BLOCKED_SAYS;
    case 'session.checkpoint-failed':
      // The coordinator's own sentence (checkpointEventText), never a box's.
      return event.text || 'is not pushing its checkpoints';
    case 'session.message-dropped':
    case 'session.message-queued':
    case 'session.message-delivered':
      // The coordinator's own sentence (messageEventText), never a box's.
      return event.text || 'was sent a message';
    default:
      return event.event;
  }
}

/**
 * What the feed and a phone say of a session whose checkpoints are not being
 * pushed (protocol 35), after its name: the fleet's own words for one of the
 * codes a box may give (CHECKPOINT_WHY), or null for anything else.
 *
 * @param {any} msg
 * @returns {string|null}
 */
export function checkpointEventText(msg) {
  const why = typeof msg?.why === 'string' && Object.hasOwn(CHECKPOINT_WHY, msg.why) ? CHECKPOINT_WHY[/** @type {keyof typeof CHECKPOINT_WHY} */ (msg.why)] : null;
  if (!why) return null;
  return `is not pushing its checkpoints: ${why.says}. Its page in the app says what the machine found.`;
}

/** What a box may report about a message sent to one of its sessions (protocol 34). */
export const MESSAGE_EVENTS = Object.freeze(['session.message-queued', 'session.message-delivered', 'session.message-dropped']);

/**
 * What a box may say of a session the registry no longer lists on it, to an
 * MCP task following that session or a message to it (#onMcpTaskEvent):
 * its end, and a message's end. Not a question, which is somebody's words,
 * and not "back at its prompt", which a session that is not there is not.
 */
const MCP_TASK_ENDS = Object.freeze(['session.ended', 'session.error', 'session.message-delivered', 'session.message-dropped']);

/**
 * Why a waiting message was never typed, as a box may say it, and what the
 * feed says for each. One word of these and nothing else is believed.
 *
 * `handed-on`: it waited for a session that was then handed to its member's
 * next engine, which would have read it as something other than the words
 * that were sent (a `!` run by Claude Code's shell, a line break ending a
 * line reader's message), so the box would not type it (core/messages.js,
 * drain).
 *
 * `not-cleared` is the one where words may be left behind: they went in,
 * never showed in the prompt, so Enter was withheld, and taking them back
 * out could not be confirmed. Said as not sent, and with what to do, rather
 * than as never typed (messageEventText).
 */
export const MESSAGE_DROPPED_WHY = Object.freeze({
  stopped: 'the session was stopped first',
  ended: 'the session ended first',
  restart: 'its machine\u2019s session manager restarted, and a waiting message is kept in memory only',
  expired: 'it waited a day without the session coming back to its prompt',
  'not-sent': 'a question came up as it went in, or its words never showed in the prompt, so Enter was not pressed',
  'handed-on': 'the session was handed to another of its engines, which would not have read it as the words that were sent',
  'not-cleared': 'its words never showed in the prompt, so Enter was not pressed, and they could not be cleared from it afterwards',
});

/**
 * Who a box says sent a message, held to an address's shape and nothing
 * looser: `fleet:` or not, one `@`, no space, quote, bracket or control
 * character, 254 at most. `emailOf` takes anything with an `@` in it, which
 * is right for comparing two values the coordinator already holds and wrong
 * for a string a box chose that is about to be written into a sentence.
 *
 * @param {unknown} v
 * @returns {string|null}
 */
export function senderAddress(v) {
  if (typeof v !== 'string' || v.length > 260) return null;
  const s = v.replace(/^fleet:/, '').toLowerCase();
  return /^[a-z0-9._%+-]{1,64}@[a-z0-9](?:[a-z0-9.-]{0,188}[a-z0-9])?$/.test(s) ? s : null;
}

/** "412 bytes", "1 byte": a message's size, the one thing about its words that is ever written down. */
function messageBytes(/** @type {unknown} */ text) {
  const n = typeof text === 'number' ? text : new TextEncoder().encode(String(text ?? '')).length;
  return `${n} ${n === 1 ? 'byte' : 'bytes'}`;
}

/** How long a message waited, in the largest unit that says it: "40 seconds", "3 minutes", "2 hours". */
function waitedFor(/** @type {number} */ ms) {
  const s = Math.round(ms / 1000);
  if (s < 90) return `${s} ${s === 1 ? 'second' : 'seconds'}`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} minutes`;
  const h = Math.round(m / 60);
  return `${h} ${h === 1 ? 'hour' : 'hours'}`;
}

/**
 * The feed's sentence for a box's report about a message (protocol 34), or
 * null when the report is not one: written here from the fields below, each
 * held to its shape, so the only words a box contributes are a number, an
 * address and a word from a list this file holds.
 *
 *   by           who sent it, as the box recorded it: an address or nothing
 *   bytes        how long the message was
 *   position     its place in line when it was queued (1 is next)
 *   waitedMs     how long it waited before it was typed
 *   interrupted  Esc was pressed first
 *   confirmed    `hook` or `screen` when the session took it, `none` when
 *                the keys went in and nothing has confirmed it
 *   why          for a drop, one of MESSAGE_DROPPED_WHY
 *
 * @param {string} kind @param {any} msg
 * @returns {string|null}
 */
export function messageEventText(kind, msg) {
  const bytes = Number(msg?.bytes);
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > 8000) return null;
  // An address or nobody: a sender that is not one is not repeated.
  const by = senderAddress(msg?.by);
  const from = `A message of ${messageBytes(bytes)} from ${by ?? 'somebody this machine could not name'}`;
  if (kind === 'session.message-queued') {
    const position = Number(msg?.position);
    if (!Number.isSafeInteger(position) || position < 1 || position > 64) return null;
    return `${from} is waiting to be typed, ${position === 1 ? 'next in line' : `number ${position} in line`}.`;
  }
  if (kind === 'session.message-delivered') {
    const waited = Number(msg?.waitedMs);
    const after = Number.isSafeInteger(waited) && waited >= 1000 && waited <= 2 * 86_400_000 ? ` after waiting ${waitedFor(waited)}` : '';
    const esc = msg?.interrupted === true ? ', with an interrupt first' : '';
    if (msg?.confirmed === 'hook' || msg?.confirmed === 'screen') return `${from} was typed at its prompt${after}${esc}, and the session took it.`;
    if (msg?.confirmed === 'none') return `${from} was typed at its prompt${after}${esc}. Nothing has confirmed that the session took it.`;
    return null;
  }
  if (kind === 'session.message-dropped') {
    const why = typeof msg?.why === 'string' && Object.hasOwn(MESSAGE_DROPPED_WHY, msg.why) ? MESSAGE_DROPPED_WHY[/** @type {keyof typeof MESSAGE_DROPPED_WHY} */ (msg.why)] : null;
    if (!why) return null;
    if (msg.why === 'not-cleared') return `${from} was not sent: ${why}. They may still be there, where Enter would send them: look at the session before pressing it.`;
    return `${from} was never typed: ${why}. It is not typed late; send it again if it is still wanted.`;
  }
  return null;
}

/**
 * What the feed, and a phone with no push key, say of a session refused a
 * site its list does not hold (N4): that it was, and never which.
 */
export const EGRESS_BLOCKED_SAYS = 'was refused a site that is not on the list of sites it may reach';

/**
 * What a phone with a push key is told, under the seal (N2, N3): the site,
 * and how many others it was refused in the same hour.
 *
 * @param {string} site @param {number} more
 */
export function egressBlockedBody(site, more) {
  if (more > 0) return `was refused ${site} and ${more === 1 ? '1 more site' : `${more} more sites`} not on the list of sites it may reach`;
  return `was refused ${site}, which is not on the list of sites it may reach`;
}

/**
 * The same, for a site refused because its name led to the machine's own
 * network (protocol 33), which it is not let reach unless whoever runs it
 * says so: the list allows it, so its words are never the list's.
 */
export const EGRESS_LAN_BLOCKED_SAYS = 'was refused a site on this machine\u2019s own network, which its sessions may not reach';

/**
 * And under the seal, the site, and how many others it was refused in the
 * same hour, for whatever reason.
 *
 * @param {string} site @param {number} more
 */
export function egressLanBlockedBody(site, more) {
  const said = `was refused ${site}, which is on this machine\u2019s own network, and its sessions may not reach it`;
  return more > 0 ? `${said}; and ${more === 1 ? '1 more site' : `${more} more sites`}` : said;
}

/**
 * The status and the sentence for a device removal, shared by both
 * coordinators so they refuse in the same words. Here rather than in server.js
 * because the Worker imports this file and must never import node:http.
 *
 * @param {{ ok: boolean, error?: { code: string } }} r
 */
export function deviceStatus(r) {
  if (r.ok) return 200;
  return r.error?.code === 'not_yours' ? 403 : 404;
}

/** @param {{ ok: boolean, error?: { code: string } }} r */
export function deviceText(r) {
  if (r.ok) return 'This device will not be notified again.';
  return r.error?.code === 'not_yours'
    ? 'That device is somebody else\u2019s. Removing other people\u2019s devices needs an admin credential on this fleet.'
    : 'That device was not registered.';
}

/**
 * What a start that heads a tree, or is held for a machine, is told when it
 * carries no grant for the tree's sessions (C8).
 */
const SPAWN_NEEDS_GRANT = 'A session may start others only under the grant a phone signs with its start, and this start carried none for it.';

/**
 * Does this start carry, in the same request, a grant its own person signed
 * for the sessions of this tree (C8)? Its signature is the box's to check;
 * this is that the request is not naming a tree it has no grant for.
 *
 * @param {any} spec @param {string} tree
 */
function carriesSpawnGrant(spec, tree) {
  const person = actorEmail(spec.actor);
  if (!person) return false;
  const list = spec.delegation == null ? [] : Array.isArray(spec.delegation) ? spec.delegation.slice(0, 2) : [spec.delegation];
  return list.some((/** @type {unknown} */ d) => {
    const grant = delegationShape(d)?.grant;
    return grant?.spawn?.tree === tree && actorEmail(grant.actor) === person;
  });
}

/**
 * Whose a session in a tree is: the person the fleet believes started it.
 * Its creator, as the registry believed the box (hosts.js believedCreator);
 * for a session run as a member, whose creator is the member's own account,
 * the person who asked for it, which a box may say only where it may speak
 * for that member's account at all. Null for nobody's.
 *
 * @param {any} s  a session record, or a registry claim
 */
function treeOwner(s) {
  const by = emailOf(s?.createdBy);
  if (by && typeof s?.member === 'string' && by === `${s.member}@${MEMBER_ACCOUNT_DOMAIN}`) return emailOf(s.startedBy);
  return by;
}

/**
 * Where a session in a tree stands, for the asking session's list and the
 * wait built on it. The record's status says `running` the whole time a
 * session is up, so a child that had finished its turn and sat at its prompt
 * read as working, and a wait on it ran out the clock.
 *
 * SO IT IS SAID AS THE REST OF THE FLEET SAYS IT, from the same report:
 *   awaiting  blocked on a person (`awaitingSince`, as fleet_await reads it)
 *   ready     back at its own prompt after working: its hooks' phase is
 *             `ready` and it has spent time working in this run (`phases`,
 *             src/core/activity.js), which is what fleet_await's backAtPrompt
 *             asks of a status reply, read from the health a box reports
 *   otherwise the record's status, `running` among them. Cannot tell (no
 *   phases from an older image) stays `running`: never `ready` on a guess.
 *
 * @param {any} s  a session record from a box's report
 */
function treeState(s) {
  const status = String(s?.status ?? 'unknown');
  if (status !== 'running') return status;
  const since = s?.awaitingSince;
  if (Number.isSafeInteger(since) && since > 0) return 'awaiting';
  const p = s?.phases;
  if (p && typeof p === 'object' && p.current === 'ready' && Number.isFinite(p.workingMs) && p.workingMs > 0) return 'ready';
  return status;
}

/**
 * A machine too old for a tree (C6).
 *
 * @param {any} host
 * @returns {{ ok: false, error: { code: string }, text: string }}
 */
function spawnTooOld(host) {
  const speaks = Number(host?.health?.protocol);
  return {
    ok: false,
    error: { code: 'host_outdated' },
    text:
      `${host?.hostId} is too old for its sessions to start others \u2014 it speaks protocol ` +
      `${Number.isInteger(speaks) ? speaks : 'an older version'}, and this needs ${SPAWN_PROTOCOL}. Update it, or pick another machine.`,
  };
}

/**
 * A grant's day spent (C4).
 *
 * @param {number} n
 */
function spawnDailyCap(n) {
  return `This session’s grant has started ${n} sessions today, which is its limit, so nothing was started. It may start more after midnight UTC.`;
}

/**
 * What a request is answered with when the one grant that covers it names
 * members, or was made for this fleet, and its box is from before grants
 * could (CoordinatorCore#send). The way on is the box's, not the person's:
 * what they allowed is right.
 *
 * @param {string} hostId @param {number} speaks  NaN from a box that has not said
 * @param {{ actor?: string, verb?: string }} intent
 * @param {'members'|'fleet'|'untold'|'other'} [why]  what the box cannot read: the grant's members (22),
 *   or its fleet (27); or, at 27, why it cannot check this one's yet (#readsFleet)
 */
function grantUnreadable(hostId, speaks, intent, why = 'members') {
  if (why === 'untold') {
    return {
      ok: false,
      error: { code: 'host_not_ready' },
      text: `${hostId} has just connected and has not yet been told which fleet it is in, so it cannot check what ${intent?.actor || 'you'} allowed for this ${intent?.verb ?? 'request'} here. Ask again in a moment. Nothing was sent.`,
    };
  }
  if (why === 'other') {
    return {
      ok: false,
      error: { code: 'fleet_mismatch' },
      text: `${PINNED_ELSEWHERE(hostId)} Until then it cannot check what ${intent?.actor || 'you'} allowed for this ${intent?.verb ?? 'request'} here. Nothing was sent.`,
    };
  }
  const needs = why === 'fleet'
    ? `a delegation made for this fleet needs ${FLEET_PROTOCOL}`
    : `a delegation that names members needs ${DELEGATION_MEMBERS_PROTOCOL}`;
  return {
    ok: false,
    error: { code: 'host_outdated' },
    text:
      `${hostId} is too old to read what ${intent?.actor || 'you'} allowed for this ${intent?.verb ?? 'request'}: it speaks protocol ` +
      `${Number.isInteger(speaks) ? speaks : 'an older version'}, and ${needs}. ` +
      `It would answer that the delegation is badly signed, which it is not. Update ${hostId}, from its page in the app or with fleetwright-sidecar update on it, ` +
      `or use a machine that is up to date. Nothing was sent.`,
  };
}

/**
 * Which of grantUnreadable's reasons a box that cannot check this fleet's
 * grants is (CoordinatorCore#readsFleet): one below 27 is too old, which
 * is said as before.
 *
 * @param {{ ok: false, why: 'old'|'untold'|'other' } | { ok: true }} reads
 * @returns {'fleet'|'untold'|'other'}
 */
function fleetWhy(reads) {
  return reads.ok || reads.why === 'old' ? 'fleet' : reads.why;
}

/**
 * Whether a box's own report says it is pinned to a fleet (`fleet.id` in its
 * health, protocol 27), whichever fleet that is. CoordinatorCore#spawnable.
 *
 * @param {any} host
 */
function pinnedToAFleet(host) {
  const id = host?.health?.fleet?.id;
  return typeof id === 'string' && id !== '';
}

/** The sentence for a box pinned to another fleet, and what changes it. @param {string} hostId */
const PINNED_ELSEWHERE = (hostId) =>
  `${hostId} says it belongs to another fleet, and only whoever runs it can change that, by changing the fleet it is pinned to on the box.`;

/**
 * A refusal from, or about, a box pinned to another fleet, with that said
 * after whatever it said: signing again or allowing again will not change
 * which fleet a box is in (CoordinatorCore#send). Anything else as it was.
 *
 * @param {any} reply @param {string|null} hostId  null when the box is not pinned elsewhere
 */
function saysPinnedElsewhere(reply, hostId) {
  if (!hostId || !reply || typeof reply !== 'object' || reply.ok !== false) return reply;
  const text = typeof reply.text === 'string' && reply.text ? `${reply.text} ` : '';
  return { ...reply, text: `${text}${PINNED_ELSEWHERE(hostId)} Until then it cannot check what is signed for this fleet.` };
}

/**
 * Said when a box takes only signed requests and this one would reach it
 * unsigned (CoordinatorCore#send). Two different afternoons, so two sentences:
 * a person signed it and something here changed it on the way, which signing
 * again from the same place will not fix; or nothing signed it, which is the
 * app before its key is listed, the MCP tools, the browser page, or the
 * fleet's own work, each with its own way out (remedyFor).
 *
 * @param {string} hostId @param {boolean} wasSigned @param {{ actor?: string, verb?: string }} [intent]
 * @param {boolean} [fromApp]  the request came from one of the phones
 */
function signatureRequired(hostId, wasSigned, intent, fromApp = false) {
  return {
    ok: false,
    error: { code: 'signature_required' },
    // THE RESULT, AND WHAT TO DO (docs/design-system.md, "Words"). The first
    // has no action a person can take, so it names none: its mechanism (a
    // value tidied on the way, or a setting this machine is too old for left
    // out) is this comment's, not the sentence's.
    text: wasSigned
      ? `${hostId} takes only requests a person signed, and this one was changed on its way there, so your signature no longer holds and nothing was sent.`
      : `${hostId} takes only requests a person signed, and nothing ${intent?.actor || 'anybody'} signed covers this ${intent?.verb ?? 'request'}. ` +
        `${remedyFor(intent?.verb ?? '', fromApp)} Nothing was sent.`,
  };
}

/**
 * What to do about either refusal, as steps: the screen and the buttons, named
 * as both phones name them (DelegationsView.swift, YouScreen.kt). Whoever reads
 * it is usually an MCP client's person, told by an agent, with no app open.
 */
const DELEGATION_REMEDY =
  'To fix it, open the Fleetwright app on your phone, go to You \u2192 Delegations, and under An MCP client tap Allow for a day or Allow for a week. ' +
  'Then ask again. A request you make in the app is signed as you send it; this lets the fleet send one for you.';

/**
 * The same, for a request that came from one of the phones, which no
 * delegation would have helped: the phone signs once its key is listed, and
 * lists it itself when it signs in to GitHub, and again when a person taps
 * List this phone's key beside that sign-in (the phones' DeviceSigning). Both
 * are under You › GitHub. This said "under Runners", a heading neither phone
 * has any more, and "Sign in there if you have not", which a person already
 * signed in could do nothing with. The fact in the phone's own words for it,
 * so the two agree (test/helpers/key-listing-words.js).
 */
const APP_REMEDY =
  'Your phone signs what it sends once its key is listed. Signing in to GitHub under You › GitHub lists it, and if your phone is signed in already, ' +
  'List this phone’s key there asks again and says why when it cannot. Then ask again.';

/**
 * What to do about a refusal, by where the request came from and what it
 * asked. A holder's journal had an Apply update from the iPhone refused a
 * quarter of a second before the phone's key was listed, and the refusal sent
 * its person to delegate to an MCP client: neither where the request came
 * from nor a thing that covers `update`, which the phones leave out of that
 * delegation on purpose, with `exchange` (MCP_UNDELEGATED_VERBS). So a
 * phone's request says how a phone comes to sign; an MCP client's request for
 * one of those two says where to do it instead; everything else says where
 * to allow the delegation.
 *
 * @param {string} verb @param {boolean} fromApp
 */
function remedyFor(verb, fromApp) {
  if (fromApp) return APP_REMEDY;
  if (verb === 'update') {
    return 'An MCP client is never delegated update, which restarts a machine somebody may be working on. ' +
      'Apply it from the Fleetwright app, on the machine\u2019s page, or run fleetwright-sidecar update on the box.';
  }
  if (MCP_UNDELEGATED_VERBS.includes(verb)) return `An MCP client is never delegated ${verb}. Do it from the Fleetwright app.`;
  // A MESSAGE (v34) goes under a grant of its own, behind its own switch
  // (MCP_OWN_GRANT_VERBS): the standing delegation for an MCP client does
  // not carry it, so the steps for that one would be allowed and refused
  // again. Named as both phones name it (test/helpers/send-words.js).
  if (MCP_OWN_GRANT_VERBS.includes(verb)) {
    return 'Allow it in the Fleetwright app, under You \u2192 Delegations: turn on Send messages to my sessions under An MCP client. ' +
      'It is its own switch, off until you turn it on, and the delegation for an MCP client does not cover it. Then ask again.';
  }
  // SIGNING AN ENGINE IN is withheld from an MCP server by default
  // (src/mcp/tools.js DEFAULT_DENY), and the delegation a phone makes for an
  // MCP client is the verbs that server offers by default, so it does not
  // carry this one: sent to allow that delegation, a person would allow it
  // and be refused again. Where it is done is the app. This goes when the
  // phones' delegation carries the verb.
  if (verb === 'enginesignin') {
    return 'The delegation a phone makes for an MCP client does not carry signing an engine in. ' +
      'Do it from the Fleetwright app, on the member\u2019s Credentials, with Sign in on a machine.';
  }
  return DELEGATION_REMEDY;
}

/**
 * A box's refusal of a request that reached it with neither a signature nor a
 * delegation, with what would have carried it (CoordinatorCore#send). Any other
 * reply, as it came.
 *
 * @param {any} reply @param {string} verb @param {boolean} fromApp
 */
function withRemedy(reply, verb, fromApp) {
  if (reply?.ok !== false || reply.error?.code !== 'signature_required' || typeof reply.text !== 'string') return reply;
  return { ...reply, text: `${reply.text} ${remedyFor(verb, fromApp)}` };
}
