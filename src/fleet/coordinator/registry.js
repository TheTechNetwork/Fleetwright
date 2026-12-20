
// The coordinator's view of the fleet.
//
// THE RULE THIS FILE EXISTS TO ENFORCE (design.md §3):
//
//   The coordinator's registry is a CACHE WITH PROVENANCE, never the authority.
//   Each host stays the sole authority on its own tmux.
//
// fleetwright's whole simplification was collapsing a two-plane design — a queue
// plus a heartbeat protocol plus a stale-row reaper — into one process that
// asks tmux directly, every time. Multi-host reintroduces that split
// unavoidably. What is avoidable is *believing* the cache: the moment this
// registry is treated as truth, we have rebuilt the exact failure already paid
// for, where the control plane says a session is running and the box disagrees.
//
// So every fact here carries when it was learned and from whom, and anything we
// have not been told recently is `unknown` WITH A REASON — never `healthy` by
// omission, and never a benign-looking zero. A scheduler that sees `free: 0`
// quietly skips a host; one that sees `free: null, state: 'unknown'` can say
// why it skipped it.

import { PROTOCOL_VERSION, PROTOCOL_MIN } from '../protocol/intents.js';
import { HOLDER_ID_RE } from '../protocol/holder-join.js';
import { ENGINE_IDS, API_PROVIDER_IDS, decodeEngines } from '../protocol/engines.js';
import { SPAWN_PROTOCOL, SPAWN_MAX_DEPTH, TREE_ID_RE, TREE_PARENT_RE } from '../protocol/spawn.js';
import { CHECKPOINT_PROTOCOL, checkpointSession, checkpointHost } from '../protocol/checkpoint.js';
import { EGRESS_FACTS, EGRESS_SOURCES, EGRESS_WHY, EGRESS_SESSION_FACTS, EGRESS_SEEN_PROTOCOL, EGRESS_ALLOW_PROTOCOL, EGRESS_LAN_PROTOCOL, seenShape, allowedShape, lanShape } from '../protocol/egress.js';
import { believedCreator } from './hosts.js';
import { KVM_STATES, KVM_WHY } from '../protocol/lasting.js';
import { LABEL_RE, oneLine } from '../../core/text.js';

/**
 * THE ONE WORD BESIDE EACH REASON. A host's `reason` is a sentence, written
 * for a terminal and for the machine's page; a row on a phone has room for
 * one to three words, and for a while both phones drew the sentence into the
 * row (docs/reviews/copy-2026-11-06.md, finding 162). So every branch that
 * sets `reason` sets one of these beside it, and the phones map the code to
 * the row's word and keep the sentence under a disclosure. The list is
 * fixed here and the phones' tables are held to it
 * (test/reasons-in-apps.test.js); a code added here needs a word there.
 *
 *   ok               reporting normally
 *   no_login         nobody's vault gives this host a Claude login
 *   runner_no_login  a runner with neither its owner's login nor an API key
 *   pool_no_login    a machine from a pool that was handed no login
 *   login_expired    the credential a session would get has expired
 *   hub_unreachable  the box's session manager is not answering
 *   protocol_behind  speaks a protocol below the fleet floor
 *   protocol_ahead   speaks a protocol above the fleet's newest
 *   fetching_login   a new runner, not told yet what it runs on
 *   never_reported   connected and never sent health
 *   silent           its last health report is stale
 *   dropped          its connection closed and it has not dialled back
 *   connecting       connected, no health report yet
 */
export const REASON_CODES = /** @type {const} */ ([
  'ok', 'no_login', 'runner_no_login', 'pool_no_login', 'login_expired', 'hub_unreachable',
  'protocol_behind', 'protocol_ahead', 'fetching_login', 'never_reported', 'silent', 'dropped', 'connecting',
]);
/** @typedef {typeof REASON_CODES[number]} ReasonCode */

/**
 * A POOL'S OWN MACHINE RUNS NO SESSIONS. It is made to stay up and hold the
 * pool's token for the fleet (docs/hypervisors.md, "A machine of its own"),
 * on 2 vCPUs and 4 GiB, and nobody links a Claude account to it. It is never
 * degraded for having none, never chosen for new work, and refused by name;
 * asked for: "Should the pool's own machine ever run sessions? No".
 *
 * Known by its name, which only the coordinator gives (`holder-` and six hex,
 * core.js #onHolderPin): a box that called itself that would only lose the
 * sessions it could have run.
 *
 * @param {string} hostId
 */
export function runsNoSessions(hostId) {
  return HOLDER_ID_RE.test(String(hostId || ''));
}

/**
 * The degraded line of a machine from a pool that was handed no Claude login
 * (HostEntry.madeOnPool, vmLogin). It asked once, when it joined, and the
 * boxes' answer is kept on the entry; said here, cut to a line as every word
 * a box chose is (text.js oneLine), with the one remedy that is true of it:
 * a new machine asks again. The runner's sentence named a repository and
 * Actions secrets this machine does not have.
 *
 * THE RESULT, THEN THE ONE ACTION, in the person's nouns (docs/design-system.md,
 * "Words"): a machine manages a pool, it does not hold it, and the sentence
 * says what is so and what to do, not that it asks once, which is the
 * mechanism and belongs in the comment above.
 *
 * @param {HostEntry} host
 */
export function poolMachineReason(host) {
  const why = host.vmLogin?.why ? oneLine(host.vmLogin.why, 240) : '';
  return (
    (why
      ? `this machine was handed no Claude login when it joined: ${why}. `
      : 'this machine was handed no Claude login when it joined, so no session started here can do anything. ') +
    'Keep your Claude login under You › Credentials, approve a machine of yours that manages this pool for it, and start a new machine.'
  );
}

/**
 * @typedef {object} HostHealth
 * @property {string} hostId
 * @property {number} protocol
 * @property {number} [protocolMin]  the oldest protocol this host still reads;
 *   absent from a host built before version negotiation, read as equal to
 *   `protocol` (exact match, as before). See PROTOCOL_MIN in intents.js.
 * @property {string[]} labels
 * @property {number|null} maxSessions
 * @property {number|null} running
 * @property {number|null} free
 * @property {string|null} [capacityBound]  what stops the box taking another session, when
 *   free is 0: 'memory', 'load' or 'ceiling' (core/capacity.js). A code, never the
 *   box's sentence: the coordinator says it from the numbers in this frame
 * @property {string[]|null} resumable
 * @property {Array<{name: string, status: string, createdBy?: string|null, cwd?: string|null, startedAt?: number|null, account?: string|null}>|null} [sessions]
 * @property {{ email: string|null, plan: string|null, org: string|null }|null} [account]
 * @property {{ head: string|null, branch: string|null }|null} [version]
 * @property {number[]} loadavg
 * @property {boolean|null} loggedIn  the box's OWN Claude login. Kept for
 *   display — it is what `claude auth status` says on that machine — and no
 *   longer used to judge health: a box has no Claude account of its own.
 * @property {number|null} [claudeAccounts]  how many people's Claude logins the host holds: from their vaults, or linked on it for its own command line
 * @property {'owner'|'key'|'none'|null} [runnerAuth]  on a runner, what a session
 *   with no linked account runs on: the owner's kept Claude login, the runner
 *   repository's API key, or nothing. Null off a runner and from older hosts.
 *   here. Zero is the fault; null is an older host and is not.
 * @property {{reachable: boolean, reason?: string}} [hub]
 * @property {Array<{ address: string, owner: string, reachable: boolean|null, pools?: Array<{ id: string, name: string }>, images?: Array<{ id: string, name: string, pool?: string|null, poolName?: string|null }>, networks?: Array<{ id: string, name: string, pool?: string|null }>, machines?: Array<Record<string, any>>, edges?: Record<string, any> }>} [xo]
 *   the hypervisors this box holds a token for, from its people's vaults, and
 *   the machine images each pool has (src/fleet/host/xo-pools.js). Absent
 *   from a box that holds none, and from an older one.
 * @property {Array<{name: string, title?: string|null, createdBy?: string|null, deletedAt?: number|null, expiresAt?: number|null}>} [bin]
 * @property {{ state: 'fresh'|'expired'|'unknown', expiresAt: number|null, refreshable: boolean, account: string|null, plan: string|null, summary: string }|null} [credential]
 * @property {boolean|null} [sandboxed]  whether this box runs its sessions in
 *   the sandbox. Absent from an older box, which has not said; only `true`
 *   lets a member's session onto a box they do not administer (hosts.js
 *   runsSessionsFor).
 * @property {string|null} [sandboxedWhy]  beside `sandboxed: false`, why: `off`,
 *   `unsafe_args`, `userns_root`, `userns_docker`, `userns_host` or `platform`
 *   (an operating system with no sandbox, which nothing set opens) (http.js
 *   #hostFacts). It changes only what a refusal says (scheduler.js
 *   NOT_CONTAINED), never whether a member's session goes there. Absent from
 *   an older box, which is read as `off`.
 * @property {string[]} [sandboxedAlso]  the other reasons beside the first, in
 *   the box's order, because no one fix opens a box that has two (a root-run
 *   box with its sandbox off). Absent from a box that gives only the first.
 *   Both are held to a short code here (attributed), and an entry that is
 *   not one reads as a reason this fleet does not know.
 * @property {boolean} [startsSessions]  protocol 26: whether a session here
 *   may start sessions of its own, which only one in a container with its
 *   hook socket can (treeFacts). Absent is cannot tell.
 * @property {string|null} [spawnEngines]  protocol 26: what this machine's
 *   admins set for sessions started by sessions, `""` for not set here, null
 *   for cannot tell (treeFacts)
 * @property {string|null} [egress]  what this machine's sessions start with
 *   on the internet: `allowlist`, `observe`, `open` or `none` (no container),
 *   or null, which is Unknown (egressFacts). Absent from an older box.
 * @property {string|null} [egressSource]  where that came from: `env`,
 *   `admins` or `default`
 * @property {string|null} [egressWhy]  beside `open` that nobody chose, why:
 *   `docker`, `args` or `machines`
 * @property {import('../protocol/egress.js').AllowedReport|null} [egressAllowed]
 *   protocol 31: the sites allowed from a phone here, for everybody and for
 *   each person, held to allowedShape; null where it cannot be read. Absent
 *   from a box under 31, and never stored (egressFacts).
 * @property {boolean|null} [egressLan]  protocol 33: whether this machine's
 *   sessions may reach its own network ("Sessions may reach this network"),
 *   null where it cannot say. Absent from a box under 33 (egressFacts).
 * @property {import('../protocol/egress.js').SeenReport|null} [egressSeen]
 *   protocol 30: the sites this machine's sessions reached, per person, held
 *   to seenShape; null where it cannot be read. Absent from a box under 30,
 *   and never stored (egressFacts).
 * @property {Platform} [platform]  what the machine under the box is and what
 *   it can do from the fleet: its operating system and service manager,
 *   whether it restarts itself to apply an update and puts back one that
 *   does not start, and whether it has a sandbox, system upgrades and a
 *   reboot (platformShape). ABSENT IS CANNOT TELL, never "available": an
 *   older box sends none, and nothing here fills one in (C-5).
 * @property {{ pinned: string[]|null, stranded?: string, left?: string, problem?: string }} [admins]
 *   the admins this box pins itself for reboot, upgrade, update, its channel
 *   and sandbox image, and restoring somebody else's work
 *   (src/fleet/host/pinned-admins.js). Empty is nobody pinned, which is the
 *   coordinator's word as before; null is a record the box cannot read.
 *   `stranded` is why it takes those from nobody, a code and never shown as
 *   sent: the sentence is the coordinator's (intents.js PIN_SENTENCES). Absent from a box that cannot pin, which is also how a
 *   phone knows not to offer `pinadmin` there. Never sent to a person as it
 *   is: core.js adminsSeenBy.
 */

/**
 * @typedef {object} Platform
 * @property {'linux'|'darwin'} [os]
 * @property {'systemd'|'launchd'|'none'} [service]
 * @property {boolean} [selfRestart]  the hub restarts itself to apply an update
 * @property {boolean} [autoRevert]  the update watchdog is installed and puts back a release that does not start
 * @property {'available'|'unavailable'} [sandbox]
 * @property {'available'|'unavailable'} [systemUpgrades]
 * @property {'available'|'unavailable'} [reboot]
 * @property {'available'|'unavailable'} [kvm]  v32: whether it can run microVMs, as it measured from inside
 * @property {'platform'|'no_cpu'|'no_module'|'no_access'|'no_vm'} [kvmWhy]  and why not
 */

/**
 * @typedef {object} HostEntry
 * @property {string} hostId
 * @property {'healthy'|'degraded'|'unknown'|'offline'} state
 * @property {string} reason            why it is in that state, always populated
 * @property {ReasonCode} reasonCode    the same, as one word from REASON_CODES,
 *   set beside `reason` in every branch that sets it. The phones draw a row's
 *   word from it and keep the sentence for the page (docs/design-system.md,
 *   "Words"); a terminal prints the sentence. Additive: an old phone ignores
 *   it, and a phone sent a code it does not know shows the sentence.
 * @property {HostHealth|null} health   last report, or null if we never got one
 * @property {number|null} healthAt     when that report arrived
 * @property {{ sessions: any[], at: number|null }|null} [lastSessions]  the sessions the last report
 *   that could list them listed, and when — kept while the box's session manager is not answering,
 *   so a busy box's sessions are still found where they are (findSessions)
 * @property {number} connectedAt
 * @property {boolean} connected
 * @property {boolean} [ephemeral]  expected to vanish
 * @property {string|null} [owner]   whose runner this is, for an ephemeral host
 * @property {string|null} [actsFor] the one person this host may act for, or
 *   null for an operator's box, which may act for anyone (hosts.js actsFor)
 * @property {boolean} [madeOnPool]  a temporary machine from its owner's own
 *   hypervisor (core.js enrolVm), which is not a GitHub runner: no repository,
 *   no Actions secrets, and its Claude login comes from a box of theirs
 * @property {{ at: number, box?: string, why?: string }|null} [vmLogin]  what
 *   the boxes answered when such a machine asked for its owner's login (core.js
 *   #vmClaude): who handed it, or why none did. It asks once, so this is what
 *   the degraded line says of it
 */

/**
 * A health report with every session's and bin entry's creator replaced by
 * whom the fleet believes (hosts.js believedCreator). Copied rather than
 * edited in place, because the frame is the caller's. Exported for the one
 * copy of a box's health that reaches a person without being stored first,
 * the `health` verb's reply (core.js dispatch).
 *
 * AND ITS LABELS HELD TO THE HUB'S RULE (text.js LABEL_RE), here because this
 * is the one door both copies come through. A label set from an app is held
 * to it on the box (labels.js); a frame was not, so a box reported any
 * strings it liked, any length, newlines included, and fleet_health printed
 * them to an admin's agent as the box's tags (eighth audit). A label that is
 * not one is dropped rather than repaired, as labels.js drops one, and no
 * more than LABELS_MAX are kept: `tag` can match nothing else.
 *
 * AND WHY A BOX DOES NOT CONTAIN A SESSION HELD TO ITS SHAPE: a code, or a
 * list of codes, because the phones decode `sandboxedWhy` as a string and
 * `sandboxedAlso` as an array of them, strictly on iOS, and a box that sent
 * a number there would blank the whole health report on every phone. An
 * entry that is not a code is not dropped, which would leave a shorter list
 * read as complete and a refusal naming too few fixes (scheduler.js
 * NOT_CONTAINED): it becomes NOT_A_REASON, which nothing knows, and the
 * refusal says only "not contained".
 *
 * AND WHAT THE MACHINE UNDER IT IS (`platform`), for the same reason: each
 * field the box sent as one of its words, the rest left out (platformShape).
 * And which engines it runs, can run and turned off (engineFacts).
 *
 * AND, FROM A BOX THAT SPEAKS 26, WHETHER ITS SESSIONS MAY START OTHERS
 * (`startsSessions`), WHAT ITS ADMINS SET FOR THEM (`spawnEngines`) AND WHERE
 * EACH SESSION IS IN ITS TREE (treeFacts). Placement of a child reads all
 * three, so each is the box's word in its shape or cannot tell.
 *
 * AND WHAT ITS SESSIONS CAN REACH ON THE INTERNET, the machine's and each
 * session's (egressFacts, egressSession), because both phones decode them
 * strictly and say a different sentence for each word.
 *
 * @param {{ actsFor?: string|null }} host
 * @param {HostHealth} health
 * @returns {HostHealth}
 */
export function attributed(host, health) {
  if (!health || typeof health !== 'object') return health;
  /** @param {any} list */
  const each = (list) =>
    Array.isArray(list)
      ? list.map((s) => (s && typeof s === 'object' && 'createdBy' in s ? { ...s, createdBy: believedCreator(host, s.createdBy) } : s))
      : list;
  /** @param {unknown} list */
  const labels = (list) =>
    Array.isArray(list) ? list.filter((l) => typeof l === 'string' && LABEL_RE.test(l)).slice(0, LABELS_MAX) : [];
  const held = {
    ...health,
    ...('sessions' in health ? { sessions: each(health.sessions) } : {}),
    ...('bin' in health ? { bin: each(health.bin) } : {}),
    ...('labels' in health ? { labels: labels(health.labels) } : {}),
    ...('setLabels' in health ? { setLabels: labels(/** @type {any} */ (health).setLabels) } : {}),
    ...('sandboxedWhy' in health ? { sandboxedWhy: health.sandboxedWhy == null ? null : reason(health.sandboxedWhy) } : {}),
    ...('capacityBound' in health ? { capacityBound: health.capacityBound == null ? null : reason(health.capacityBound) } : {}),
    ...('sandboxedAlso' in health ? { sandboxedAlso: reasons(health.sandboxedAlso) } : {}),
    ...('browse' in health ? { browse: browseShape(/** @type {any} */ (health).browse) } : {}),
    ...engineFacts(/** @type {Record<string, unknown>} */ (health)),
    ...treeFacts(/** @type {Record<string, unknown>} */ (health)),
    ...egressFacts(/** @type {Record<string, unknown>} */ (health)),
    ...checkpointFacts(/** @type {Record<string, unknown>} */ (health)),
  };
  // A SESSION'S PLACE IN A TREE, from a box that speaks 26 and from no other:
  // an older box has no tree, and one that says it has is not believed.
  if (Array.isArray(held.sessions) && held.sessions.some((/** @type {any} */ s) => s && typeof s === 'object' && ('tree' in s || 'treeDepth' in s || 'treeParent' in s || Number(health.protocol) >= SPAWN_PROTOCOL))) {
    const speaks = Number(health.protocol) >= SPAWN_PROTOCOL;
    held.sessions = held.sessions.map((/** @type {any} */ s) => {
      if (!s || typeof s !== 'object') return s;
      if (speaks) return { ...s, ...sessionTree(s) };
      const { tree, treeDepth, treeParent, ...rest } = s;
      return rest;
    });
  }
  // WHAT EACH SESSION'S CHECKPOINTS ARE DOING (protocol 35), from a box that
  // speaks 35 and from no other, each field held to its shape
  // (checkpointSession): a branch that is one, a repository that reads as
  // one, a reason from the fixed list, a sentence of one bounded line. A
  // phone draws these; a value that is not one is null, which is drawn as
  // nothing known and never as a state (C-5). From an older box they are
  // removed: it has no checkpoints, whatever its frame carries.
  if (Array.isArray(held.sessions) && held.sessions.some((/** @type {any} */ s) => s && typeof s === 'object' && Object.keys(s).some((k) => k.startsWith('checkpoint')))) {
    const speaks = Number(health.protocol) >= CHECKPOINT_PROTOCOL;
    held.sessions = held.sessions.map((/** @type {any} */ s) => {
      if (!s || typeof s !== 'object') return s;
      const rest = Object.fromEntries(Object.entries(s).filter(([k]) => !k.startsWith('checkpoint')));
      return speaks ? { ...rest, ...(checkpointSession(s) ?? {}) } : rest;
    });
  }
  // WHAT EACH SESSION STARTED WITH ON THE INTERNET, from any box that says,
  // held to its words as the machine's is (egressSession).
  if (Array.isArray(held.sessions)) {
    held.sessions = held.sessions.map((/** @type {any} */ s) => (s && typeof s === 'object' && 'egress' in s ? { ...s, ...egressSession(s) } : s));
  }
  for (const [field, value] of Object.entries(held)) {
    if (value === undefined) delete /** @type {Record<string, unknown>} */ (held)[field];
  }
  if ('platform' in held) {
    const platform = platformShape(held.platform);
    if (platform) held.platform = platform;
    else delete held.platform;
  }
  return held;
}

/**
 * What a box says it runs (docs/engines.md, "What a machine reports"), each
 * list held to the names this fleet knows, because the phones decode them,
 * draw a row for each and send a start from them. A name nobody knows is
 * dropped from its list, and the list is kept in the box's order.
 *
 * NULL IS CANNOT TELL AND STAYS NULL (C-5): `engines` from a box that could
 * not work out what it runs, and `enginesImage` from one on a custom image,
 * whose engines are its operator's word and not an image's. A field that is
 * neither a list nor null is left out, as an older box leaves it out, and
 * absent is cannot tell as well. Nothing is added: the box's word or nothing.
 *
 * `engines`, `enginesImage` and `enginesOff` are engines' ids;
 * `apiProviders` and `apiProvidersOff` are API providers' (engines.js).
 *
 * @param {Record<string, unknown>} health
 */
function engineFacts(health) {
  /** @type {Record<string, string[]|null|undefined>} */
  const out = {};
  for (const [field, known] of /** @type {Array<[string, readonly string[]]>} */ ([
    ['engines', ENGINE_IDS], ['enginesImage', ENGINE_IDS], ['enginesOff', ENGINE_IDS],
    ['apiProviders', API_PROVIDER_IDS], ['apiProvidersOff', API_PROVIDER_IDS],
  ])) {
    if (!(field in health)) continue;
    const said = health[field];
    out[field] = said === null ? null : Array.isArray(said) ? [...new Set(said.filter((v) => typeof v === 'string' && known.includes(v)))] : undefined;
  }
  return out;
}

/**
 * What a box says about sessions starting sessions (protocol 26,
 * docs/session-trees.md), held to its shape, and ONLY FROM A BOX THAT SPEAKS
 * 26: an older one has said nothing, whatever its frame carries.
 *
 *   startsSessions  true or false; anything else is cannot tell, left out
 *   spawnEngines    `""` (its admins left it to the fleet), an engines line
 *                   that reads as one, or null. A line that does not read is
 *                   null: cannot tell is never "not set" (C-5), because a
 *                   child is never placed where this is null (spawn.js).
 *
 * @param {Record<string, unknown>} health
 */
function treeFacts(health) {
  /** @type {Record<string, unknown>} */
  const out = {};
  const speaks = Number(health.protocol) >= SPAWN_PROTOCOL;
  if ('startsSessions' in health) out.startsSessions = speaks && typeof health.startsSessions === 'boolean' ? health.startsSessions : undefined;
  if ('spawnEngines' in health) {
    const said = health.spawnEngines;
    out.spawnEngines = !speaks ? undefined : said === '' ? '' : typeof said === 'string' && decodeEngines(said).ok ? said : null;
  }
  return out;
}

/**
 * Whether a box takes checkpoints (protocol 35, docs/checkpoints.md), held to
 * its shape and ONLY FROM A BOX THAT SPEAKS 35: `checkpoints` true or false,
 * and for false a reason from the fixed list. Anything else is left out,
 * which is cannot tell, and a start with a checkpoint is never sent to a box
 * that has not said yes (core.js #cannotCarry).
 *
 * @param {Record<string, unknown>} health
 */
function checkpointFacts(health) {
  /** @type {Record<string, unknown>} */
  const out = {};
  if (!('checkpoints' in health) && !('checkpointsWhy' in health)) return out;
  const said = Number(health.protocol) >= CHECKPOINT_PROTOCOL ? checkpointHost(health) : { checkpoints: null, checkpointsWhy: null };
  out.checkpoints = said.checkpoints === null ? undefined : said.checkpoints;
  out.checkpointsWhy = said.checkpointsWhy === null ? undefined : said.checkpointsWhy;
  return out;
}

/**
 * One session's place in its tree, as a box that speaks 26 reports it: its
 * tree, how deep it is, and the session that started it, each in its shape
 * or null. The coordinator decides who may act in a tree from these, so a
 * value that is not one is nothing, never a guess.
 *
 * @param {Record<string, unknown>} s
 */
function sessionTree(s) {
  const depth = s.treeDepth;
  return {
    tree: typeof s.tree === 'string' && TREE_ID_RE.test(s.tree) ? s.tree : null,
    treeDepth: Number.isSafeInteger(depth) && /** @type {number} */ (depth) >= 1 && /** @type {number} */ (depth) <= SPAWN_MAX_DEPTH ? depth : null,
    treeParent: typeof s.treeParent === 'string' && TREE_PARENT_RE.test(s.treeParent) ? s.treeParent : null,
  };
}

/**
 * What a box says its sessions can reach on the internet (protocol/egress.js),
 * each field held to its words: one that is not, a number, `"list"`, an
 * object, becomes null, which the phones say as Unknown. Never repaired to a
 * word, because the nearest word to a value this fleet cannot read is not
 * "open" or "limited" but cannot tell (C-5). Absent stays absent here, and
 * the snapshot says it as null (core.js withEgressFacts).
 *
 * NOT PROTOCOL-GATED, unlike treeFacts: these change no verb and place no
 * session. Each is a box's word about itself, and a box that says it has
 * said it, whatever protocol it speaks.
 *
 * @param {Record<string, unknown>} health
 */
function egressFacts(health) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [field, words] of /** @type {Array<[string, readonly string[]]>} */ ([
    ['egress', EGRESS_FACTS], ['egressSource', EGRESS_SOURCES], ['egressWhy', EGRESS_WHY],
  ])) {
    if (field in health) out[field] = egressWord(words, health[field]);
  }
  // WHICH SITES ITS SESSIONS REACHED (protocol 30), and ONLY FROM A BOX THAT
  // SPEAKS 30, unlike the words above: hostnames are what a person's sessions
  // asked for, so this coordinator shows them only as egressSeenBy lets it
  // (core.js), and a box that says it speaks less has made no such promise
  // about what it sends. Held to its shape (seenShape), null where it cannot
  // be read. KEPT IN MEMORY ONLY, as all of health is: nothing in the
  // registry is written to storage, and an event never carries it.
  if ('egressSeen' in health) {
    out.egressSeen = Number(health.protocol) >= EGRESS_SEEN_PROTOCOL ? seenShape(health.egressSeen) : undefined;
  }
  // AND WHAT IS ALLOWED FROM A PHONE (protocol 31), on the same terms: only
  // from a box that speaks 31, held to allowedShape, in memory only.
  if ('egressAllowed' in health) {
    out.egressAllowed = Number(health.protocol) >= EGRESS_ALLOW_PROTOCOL ? allowedShape(health.egressAllowed) : undefined;
  }
  // AND WHETHER ITS SESSIONS MAY REACH ITS OWN NETWORK (protocol 33): true,
  // false, or null for cannot tell, and only from a box that speaks 33. One
  // from before never refused that network, and a phone that read a switch
  // from it would show one the box cannot turn.
  if ('egressLan' in health) {
    out.egressLan = Number(health.protocol) >= EGRESS_LAN_PROTOCOL ? lanShape(health.egressLan) : undefined;
  }
  return out;
}

/**
 * What one session started with on the internet, as its box reports it, in
 * its words or null. A session that does not say is left as it is: the
 * snapshot says that as null, and a reply that does not say must not blank
 * what the last frame said (noteSessions).
 *
 * @param {Record<string, unknown>} s
 */
function egressSession(s) {
  return { egress: egressWord(EGRESS_SESSION_FACTS, s.egress) };
}

/**
 * `said` when it is one of `words`, else null.
 *
 * @param {readonly string[]} words @param {unknown} said
 */
function egressWord(words, said) {
  return typeof said === 'string' && words.includes(said) ? said : null;
}

/**
 * The words each field of a box's `platform` may take, and nothing else.
 * One table, so a value the hosts add is added here once.
 */
const PLATFORM_WORDS = /** @type {const} */ ({
  os: ['linux', 'darwin'],
  service: ['systemd', 'launchd', 'none'],
  sandbox: ['available', 'unavailable'],
  systemUpgrades: ['available', 'unavailable'],
  reboot: ['available', 'unavailable'],
  // WHETHER IT CAN RUN MICROVMS (v32), as the box measured from inside
  // (src/core/kvm.js), and why not.
  kvm: KVM_STATES,
  kvmWhy: KVM_WHY,
});

/** The fields of `platform` that are yes or no. */
const PLATFORM_FLAGS = /** @type {const} */ (['selfRestart', 'autoRevert']);

/**
 * What a box says about the machine under it (health `platform`), held to its
 * shape, because both phones decode it, strictly on iOS, and a field of
 * another type there would blank the whole health report on every phone, as
 * `sandboxedWhy` would (attributed).
 *
 * A FIELD THAT IS NOT ONE IS LEFT OUT, never replaced: absent is cannot tell,
 * and a `reboot` this fleet cannot read is not "available" (C-5). A block
 * with no field left, or that is not an object at all, is left out whole, as
 * an older box's is. Nothing is added: the box's word or nothing.
 *
 * @param {unknown} p
 * @returns {Platform|null}
 */
function platformShape(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const o = /** @type {Record<string, unknown>} */ (p);
  /** @type {Record<string, string|boolean>} */
  const out = {};
  for (const [field, words] of Object.entries(PLATFORM_WORDS)) {
    const said = o[field];
    if (typeof said === 'string' && /** @type {readonly string[]} */ (words).includes(said)) out[field] = said;
  }
  for (const field of PLATFORM_FLAGS) if (typeof o[field] === 'boolean') out[field] = /** @type {boolean} */ (o[field]);
  return Object.keys(out).length ? /** @type {Platform} */ (out) : null;
}

/**
 * What a box says it opens for a phone's web view (docs/browse.md), held to
 * its shape: `sessions` and `web` as booleans, `hosts` as at most
 * BROWSE_HOSTS_MAX short entries in the box's own grammar
 * (src/fleet/host/browse.js parseBrowseHosts). Both phones decode it
 * strictly, and a box that sent anything else there would blank its whole
 * health report on every phone, so anything else becomes null, which reads
 * as a box that opens nothing.
 *
 * @param {unknown} b
 * @returns {{ sessions: boolean, web: boolean, hosts: string[] }|null}
 */
export function browseShape(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  const o = /** @type {any} */ (b);
  const hosts = Array.isArray(o.hosts) ? o.hosts.filter((/** @type {unknown} */ h) => typeof h === 'string' && BROWSE_ENTRY_RE.test(h)).slice(0, BROWSE_HOSTS_MAX) : [];
  return { sessions: o.sessions === true, web: o.web === true, hosts };
}

/** One listed entry as a box writes it: a name, an address or a range, and a port. */
const BROWSE_ENTRY_RE = /^[A-Za-z0-9.:\[\]/-]{1,120}$/;
/** More entries than a box's env file holds. */
const BROWSE_HOSTS_MAX = 32;

/** What a reason a box gives looks like: a short code (sidecar.js factsFrom). */
const REASON_RE = /^[a-z_]{1,32}$/;

/** More reasons than a box has (http.js uncontained gives five at most). */
const REASONS_MAX = 8;

/** The code a reason that is not one becomes: one nothing reads as a fix. */
const NOT_A_REASON = 'unreadable';

/** @param {unknown} c */
const reason = (c) => (typeof c === 'string' && REASON_RE.test(c) ? c : NOT_A_REASON);

/** @param {unknown} list */
function reasons(list) {
  if (!Array.isArray(list)) return list == null ? [] : [NOT_A_REASON];
  if (list.length > REASONS_MAX) return [NOT_A_REASON];
  return [...new Set(list.map(reason))];
}

/**
 * How many labels a box's report may carry: what may be set from an app
 * (labels.js, 64) and as many again for the machine's own facts and
 * FLEETWRIGHT_LABELS, which no box comes near.
 */
const LABELS_MAX = 128;

/** How stale a health report may be before the host becomes `unknown`. */
export const HEALTH_STALE_MS = 45_000;

/**
 * How long a temporary host that dropped its socket is still remembered.
 *
 * The same ten minutes core.js retireStranded gives it to dial back: while
 * its key would still be accepted, the fleet should be able to say "it
 * dropped, and may return" about it and its sessions, rather than "not a host
 * this fleet knows" — which is what it said about a macOS runner that was
 * mid-build, starved, and back two minutes later.
 */
export const DROPPED_TTL_MS = 10 * 60_000;

export class HostRegistry {
  /** @param {{ now?: () => number }} [opts] */
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    /** @type {Map<string, HostEntry & { send: (msg: object) => void }>} */
    this.hosts = new Map();
    /**
     * Temporary hosts that dropped their socket without saying goodbye, with
     * what was known of them, for DROPPED_TTL_MS. Not in `list()`: a screen
     * must not show a runner that is not there. Scanned by findSessions, so a
     * session on one is "on a box that dropped" and not unknown.
     * @type {Map<string, { host: HostEntry & { send: (msg: object) => void }, at: number, reason: string }>}
     */
    this.dropped = new Map();
    /** Round-robin cursor, used only to break ties between equally free hosts. */
    this.cursor = 0;
  }

  /**
   * A host has dialled in.
   * @param {string} hostId
   * @param {(msg: object) => void} send
   * @param {{ ephemeral?: boolean, owner?: string|null, actsFor?: string|null, madeOnPool?: boolean }} [opts]
   */
  connect(hostId, send, { ephemeral = false, owner = null, actsFor = undefined, madeOnPool = false } = {}) {
    // A temporary host dialling back after a drop picks up what it had: its
    // health and its last session list, so a resume lands where it did.
    const existing = this.hosts.get(hostId) ?? this.dropped.get(hostId)?.host;
    this.dropped.delete(hostId);
    const person = actsFor === undefined ? existing?.actsFor ?? null : actsFor;
    // A reconnect from a host we already have replaces the old socket. The box
    // is the authority on itself, so the newest connection from it wins.
    this.hosts.set(hostId, {
      hostId,
      state: 'unknown',
      reason: existing ? 'reconnected, no health report yet' : 'connected, no health report yet',
      reasonCode: 'connecting',
      // The last report is kept until the next one, ATTRIBUTED AGAIN under who
      // this connection may act for: a name re-keyed by a member with a pin
      // bound to it comes back acting for that member, and until its first
      // frame the old report would still have filed the operator box's
      // sessions under their creators, on a machine that member now controls.
      health: existing?.health ? attributed({ actsFor: person }, existing.health) : null,
      healthAt: existing?.healthAt ?? null,
      // Attributed again for the same reason as the report above it.
      lastSessions: existing?.lastSessions
        ? { at: existing.lastSessions.at, sessions: /** @type {any[]} */ (attributed({ actsFor: person }, /** @type {any} */ ({ sessions: existing.lastSessions.sessions })).sessions) }
        : null,
      connectedAt: this.now(),
      connected: true,
      // Sticky across reconnects: a runner that drops and comes back is still
      // a runner, and the enrolment is the authority on this rather than
      // whatever the last connect happened to pass.
      ephemeral: ephemeral || existing?.ephemeral || false,
      // Whose runner this is. Only an ephemeral host has one — see hosts.js.
      owner: owner ?? existing?.owner ?? null,
      // From its owner's pool, sticky the same way: the enrolment said so.
      madeOnPool: madeOnPool || existing?.madeOnPool || false,
      // What its login ask was answered, kept across a reconnect: it asked
      // once, and the degraded line below is read long after.
      vmLogin: existing?.vmLogin ?? null,
      // Who it may act for, from the enrolment on every connect. Null is an
      // answer here (an operator's box), so only an absent value keeps the
      // last one.
      actsFor: person,
      send,
    });
  }

  /**
   * Who a host may act for, decided again while it stays connected (core.js
   * #retier), and its last report attributed again under that, as a
   * reconnect's is. Changing only the field left a removed admin's box
   * holding a report that filed members' sessions under them until its next
   * frame, so for those seconds their pinned verbs still reached a machine
   * that no longer acted for them.
   *
   * @param {string} hostId @param {string|null} person
   */
  actFor(hostId, person) {
    const host = this.hosts.get(hostId);
    if (!host) return;
    host.actsFor = person;
    if (host.health) host.health = attributed(host, host.health);
  }

  /**
   * A host that is no longer in the fleet, as opposed to one that dropped.
   *
   * `disconnect` keeps the entry as `offline` because a real box may come back.
   * A REVOKED box may not — its key is refused at the door — so keeping it
   * meant the app listed a host somebody had just removed as "offline" until
   * the coordinator restarted, which reads exactly like the removal not taking.
   * C-5: a screen may not report a state the system knows to be false.
   *
   * @param {string} hostId
   */
  remove(hostId) {
    const had = this.hosts.delete(hostId);
    return this.dropped.delete(hostId) || had;
  }

  /**
   * A temporary host that dropped its socket within DROPPED_TTL_MS and has
   * not dialled back, or null. For the refusals that would otherwise say the
   * host is unknown.
   * @param {string} hostId
   * @returns {{ at: number, reason: string, ageMs: number }|null}
   */
  recentlyDropped(hostId) {
    this.sweep();
    const d = this.dropped.get(hostId);
    return d ? { at: d.at, reason: d.reason, ageMs: this.now() - d.at } : null;
  }

  /**
   * What a dropped temporary host's entry says for itself when it is found
   * holding a session: a sentence that says it may come back, with the age
   * current as of now rather than as of the drop.
   * @param {{ at: number, reason: string }} d
   */
  #droppedReason(d) {
    return `dropped its connection ${Math.round((this.now() - d.at) / 1000)}s ago (${d.reason}) and has not dialled back. ` +
      'A temporary host keeps its key and usually returns; ask again in a minute.';
  }

  /** @param {string} hostId @param {string} reason */
  disconnect(hostId, reason = 'socket closed') {
    const host = this.hosts.get(hostId);
    if (!host) return;
    // Kept rather than deleted: a host that has dropped is a fact worth
    // reporting, and its last known sessions are still the best guess about
    // where a `resume` would have to land once it comes back.
    host.connected = false;
    host.state = 'offline';
    host.reason = reason;
    host.reasonCode = 'dropped';

    // AN EPHEMERAL HOST THAT DROPS LEAVES THE LIST, and keeps its key.
    //
    // The comment above is right for a real box: it may come back, and its
    // last known sessions are the best guess about where a resume would land.
    // A CI runner whose job ended will not, and keeping its row would fill
    // the registry with corpses, one per build, each a name the scheduler
    // still considers and a row in somebody's app. So the row goes now.
    //
    // THE KEY DOES NOT GO WITH IT. A dropped socket is not a finished job: a
    // runner whose connection blipped (a 1006 six minutes in) had its key
    // revoked here, and spent the rest of its hour refused as "that host has
    // been revoked" with nothing anybody could start on it. One that dials
    // back is let in on the key it enrolled with. One that closed saying it
    // was shutting down is retired at once by core.js hostDisconnected, and
    // one that just vanished by retireStranded, ten minutes after.
    if (host.ephemeral) {
      // REMEMBERED, NOT LISTED. For a while the fleet can still say where its
      // sessions were and that it may come back (recentlyDropped,
      // findSessions); a 1000 close is a goodbye, and core.js retires it at
      // once, which removes it from here too.
      this.dropped.set(hostId, { host, at: this.now(), reason });
      this.hosts.delete(hostId);
      return;
    }
    host.send = () => {
      throw new Error(`${hostId} is not connected`);
    };
  }

  /**
   * @param {string} hostId @param {HostHealth} health
   * @returns {{ from: string, to: string, reason: string, reasonCode: ReasonCode, fault: string }|null} the state
   *   TRANSITION, when there was one. Returned rather than logged because the
   *   transition is the notifiable thing and only the caller can notify — and
   *   because a state, reported every fifteen seconds, is not an event.
   */
  recordHealth(hostId, health) {
    const host = this.hosts.get(hostId);
    if (!host) return null;
    const before = host.state;
    const beforeReason = host.reason;
    /** @type {string|null} */
    let fault = null;
    // WHOSE EACH SESSION IS, decided here and once (hosts.js believedCreator).
    // Kept as reported, a box a member enrolled could name another member as
    // the creator of its sessions and its bin, and every reader below believed
    // it: their listing, their pinned verbs and their stop on a real session
    // of the same name elsewhere.
    // A BUSY BOX IS NOT AN EMPTY ONE. A sidecar whose session manager did not
    // answer in time sends `sessions: null` — cannot tell — and storing that
    // as the box's list made every session on it unfindable: a macOS runner
    // building and booting a simulator at a load of 167 was answered "No host
    // reports a session named …" about a session that was running there the
    // whole time. What the last report that COULD list them said is kept
    // beside the frame, never in it: the frame still says cannot tell, so no
    // screen shows the old list as now, and only placement reads this
    // (findSessions), with its age, so a claim too old to act on is refused
    // as the box being busy rather than the session being gone.
    if (Array.isArray(health.sessions)) {
      host.lastSessions = null;
    } else if (Array.isArray(host.health?.sessions)) {
      // Merged by name over what was already kept, so a session noted from a
      // start reply between two silent frames does not erase the others.
      const kept = new Map((host.lastSessions?.sessions ?? []).map((/** @type {any} */ k) => [k?.name, k]));
      for (const k of host.health.sessions) kept.set(k?.name, k);
      host.lastSessions = { sessions: [...kept.values()], at: host.lastSessions?.at ?? host.healthAt };
    }
    host.health = attributed(host, health);
    host.healthAt = this.now();
    // A host whose own fleetwright is unreachable is NOT healthy, even though its
    // socket is fine. It cannot start anything, and saying "healthy" because we
    // can reach the sidecar is exactly the benign-looking lie §3 warns about.
    // FIRST, BECAUSE IT IS THE ONLY FAULT THAT MAKES THE OTHERS UNSAYABLE.
    //
    // A host on a different protocol version refuses EVERY intent —
    // `validateIntent` compares `env.v` for exact equality before it looks at
    // anything else. So the remedies the rungs below name ("link an account
    // from the app", "sign in again") are themselves undeliverable, and putting
    // this lower would offer somebody a fix that cannot arrive.
    //
    // Until now nothing said so at all: health is not version-gated, so a
    // drifted box reported `healthy`, the scheduler sent it work, and every
    // command came back refused. Finding C5 — "nothing said so until the tester
    // tripped over it".
    //
    // A MISSING PROTOCOL IS NOT A MISMATCHED ONE. A host too old to send the
    // field at all reads as null here, and degrading on that would take out
    // exactly the boxes least able to recover — so the guard is an integer
    // check, not a truthiness one.
    // A RANGE, NOT A POINT — a host is degraded on version only when its range
    // and the fleet's do not OVERLAP. A host reports `protocol` (its max) and,
    // since version negotiation, `protocolMin` (its floor); a host from before
    // that sends only `protocol`, read as a range of one (exact match, as
    // before). If the two ranges touch anywhere, `buildIntent` speaks this box
    // the highest version both understand for EVERY command and omits any param
    // newer than it, so the box keeps working and simply lacks the newest
    // capability until it updates — that is not degraded. See
    // docs/protocol-negotiation.md and PROTOCOL_MIN.
    //
    // A MISSING PROTOCOL IS NOT A MISMATCHED ONE. A host too old to send the
    // field at all reads as null here, and degrading on that would take out
    // exactly the boxes least able to recover — so the guard is an integer
    // check, not a truthiness one.
    const hostMax = Number.isInteger(health.protocol) ? Number(health.protocol) : null;
    // A host from before negotiation sends only `protocol`, read as a range of
    // one; so hostMin is a number whenever hostMax is.
    const hostMin = hostMax === null ? null : Number.isInteger(health.protocolMin) ? Number(health.protocolMin) : hostMax;
    if (hostMax !== null && hostMin !== null && (hostMin > PROTOCOL_VERSION || hostMax < PROTOCOL_MIN)) {
      host.state = 'degraded';
      // BEHIND AND AHEAD ARE NOT THE SAME FAULT. Behind now means below the
      // fleet's FLOOR (PROTOCOL_MIN), not merely below its max — a box within
      // the range is negotiated with, not degraded. Below the floor the rescue
      // `update` still reaches it (the coordinator speaks the box's own version
      // for that one command; see RESCUE_VERB), so the repair arrives. Finding
      // D2 — "a drifted host cannot be fixed from the product" — is this line.
      //
      // Ahead is the ordinary upgrade window rather than a broken box: the
      // documented order is hosts first, then the coordinator, so this is what
      // half a deploy looks like and the remedy is to finish it. Sending
      // somebody to the machine with the installer would have them re-install
      // the half that is already correct.
      const fleet = PROTOCOL_MIN === PROTOCOL_VERSION ? `${PROTOCOL_VERSION}` : `${PROTOCOL_MIN}..${PROTOCOL_VERSION}`;
      host.reason =
        hostMax < PROTOCOL_MIN
          ? `speaks protocol up to ${hostMax} and this fleet speaks ${fleet}, so this box is below the ` +
            'fleet floor and every command sent here is refused before it is read — except Apply update, ' +
            "which the fleet says in this box's own version so a drifted machine can still be repaired from " +
            'here. Try that first. If it comes back on the same version, this box is pinned to a channel with ' +
            'no newer release and it needs the installer re-run on the machine.'
          : `speaks protocol from ${hostMin} and this fleet speaks ${fleet}, so this box is AHEAD of the ` +
            'whole fleet range. That is what half a deploy looks like — hosts upgrade first and the ' +
            'coordinator follows. The fleet cannot fix this one from inside itself: it is waiting for its ' +
            'own coordinator to be deployed.';
      // THE INTEGERS ARE THE BOX'S, so they are not the fault. Left to fall back
      // on the sentence, the fault carried whatever number the box sent, and a
      // box sending a new one in every frame made every frame a new fault: 200
      // frames from a member's box were 200 pushes to the admin's phone (sixth
      // Workers audit), as the hub reason had been before. The fault is the
      // sentence up to the first word the box chose, as the hub's is, because
      // #onHostState finds an announcement in the ring by `startsWith` and a
      // fault that is not the reason's own opening would be re-announced by
      // every deploy.
      fault = hostMax < PROTOCOL_MIN ? 'speaks protocol up to' : 'speaks protocol from';
      host.reasonCode = hostMax < PROTOCOL_MIN ? 'protocol_behind' : 'protocol_ahead';
    } else if (health.hub && health.hub.reachable === false) {
      host.state = 'degraded';
      host.reasonCode = 'hub_unreachable';
      // The one reason in this file the box writes itself, so it is cut to a
      // line here: it is shown on every phone and was taken whole, any length
      // and any characters, into the record #onHostState writes (third
      // Workers audit). An error message fits in 200 with room to spare.
      //
      // ONE LINE BY THE SAME RULE AS EVERY OTHER WORD A BOX SENDS (text.js
      // oneLine). This took out the C0 controls and kept U+2028, U+2029 and
      // the bidirectional overrides, which break or reorder a line as surely
      // as a newline, in a push and in fleet_events (eighth audit).
      const said = oneLine(health.hub.reason ?? '', 200);
      host.reason = `session manager unreachable: ${said || 'no reason given'}`;
      fault = 'session manager unreachable';
    } else if (host.ephemeral && health.claudeAccounts === 0 && health.runnerAuth == null) {
      // A RUNNER THAT HAS NOT BEEN TOLD YET IS NOT ONE WITH NOTHING TO RUN ON.
      // For its first seconds it has not heard back from the minter about its
      // owner's Claude login, so it reports `runnerAuth: null`: cannot tell.
      // This fell through to the rule below, marked the runner degraded with
      // the permanent box's sentence ("link one from the app, or on the box
      // with fleetwright login"), notified the person who had just started it,
      // and then went healthy seconds later when the answer arrived. Unknown
      // says nothing and notifies nobody (core.js #onHostState), and a
      // runner the minter has no login for still reports `none` and is
      // degraded with the runner's own remedy.
      host.state = 'unknown';
      host.reason = 'a new runner, still fetching the Claude login its sessions will run on';
      host.reasonCode = 'fetching_login';
    } else if (health.claudeAccounts === 0 && health.runnerAuth !== 'owner' && health.runnerAuth !== 'key' && !runsNoSessions(hostId)) {
      // NOBODY CAN START A SESSION HERE, which is a different question from the
      // one this used to ask. It read `loggedIn === false` — the box's own
      // Claude login — and that rule outlived its model: since
      // docs/one-account-per-person.md a machine HAS no Claude account, so
      // every host reports `loggedIn: false` and every host was permanently
      // degraded, permanently unschedulable, and re-announced on every
      // coordinator deploy. A stale rule producing a stream of notifications
      // about a fault that no longer exists.
      //
      // What matters now is whether anybody's account is on the box. None is a
      // real fault with a real remedy; whose is missing is a per-session
      // question and is answered there, by name.
      host.state = 'degraded';
      // THE REMEDY IN THE SAME SENTENCE. This said only what was wrong, and a
      // beta tester's first run ended here: the refusal names no next step,
      // and linking from a shell is documented nowhere they would look.
      //
      // A refusal that names a reason is this protocol's central promise; a
      // reason without a remedy is half of it.
      //
      // A RUNNER IS ASKED A DIFFERENT QUESTION. Nobody links an account on a
      // GitHub job that lives for an hour: a session there runs on its owner's
      // kept Claude login or on the runner repository's API key, and the hub
      // says which (runnerAuth). Counting only linked accounts marked every
      // runner degraded, refused the session it was started for, and told the
      // person to log in on a box they cannot reach.
      //
      // AND A MACHINE FROM A POOL A THIRD. It joins as a temporary host the
      // way a runner does, so it was given the runner's sentence: a
      // repository it does not have, Actions secrets it cannot be given, and
      // "keep your Claude login" to a person whose vault held one. Its login
      // comes from a box of its owner's once it joins (core.js #vmClaude),
      // and what those boxes answered is what is wrong with it.
      host.reasonCode = health.runnerAuth === 'none' ? (host.madeOnPool ? 'pool_no_login' : 'runner_no_login') : 'no_login';
      host.reason = health.runnerAuth === 'none'
        ? host.madeOnPool
          ? poolMachineReason(host)
          : 'this runner has no Claude login for whoever started it and its repository has no ANTHROPIC_API_KEY, ' +
            'so no session started here can do anything. Keep your Claude login for your runners under You › ' +
            'Credentials in the app, or add ANTHROPIC_API_KEY to the runner repository’s Actions secrets'
        : 'nobody’s vault gives this host a Claude login, so no session started here can do anything. ' +
        // TELEGRAM WAS ARCHIVED AND THIS SENTENCE DID NOT NOTICE, and then
        // neither did linking: a person's login is kept in their vault and a
        // host has it once they approve that host (docs/vault.md), so the
        // remedy is those two steps and not a sign-in on the box.
        // SAID AS A PHONE SHOWS IT: this is the line under the machine's name.
        'Keep your Claude login under You › Credentials in the app, and approve this machine from its page.';
    } else if (health.credential?.state === 'expired' && health.credential.refreshable === false) {
      // A DIFFERENT FAILURE FROM `loggedIn === false`, and the one that was
      // invisible. `loggedIn` reports on the box's own home directory; this
      // reports on the credential file a session gets a copy of. A box can be
      // logged in and still hand every new session a dead token, which is
      // what "deb13-staging wouldn't work until I clicked sign in again"
      // was — and nothing here could say so, so the scheduler kept sending
      // work to it.
      //
      // NARROW ON PURPOSE: only when the token has expired AND there is no
      // refresh token to renew it with. An expired-but-refreshable token is
      // the ordinary state of a box nobody has used for an hour, and the CLI
      // inside the session renews it. Degrading on that would take a healthy
      // fleet offline every night, and a warning that fires on the ordinary
      // case is a warning people learn to ignore.
      host.state = 'degraded';
      host.reason = 'the credential a session would be given has expired on this host';
      host.reasonCode = 'login_expired';
    } else {
      host.state = 'healthy';
      host.reason = 'reporting normally';
      host.reasonCode = 'ok';
    }
    // THE TRANSITION, NOT THE STATE. A host reports health every fifteen
    // seconds; a box that has been degraded since yesterday must produce one
    // notification, not five thousand. Same discipline as the session watcher,
    // and for the same reason — a phone that cries wolf gets its notifications
    // turned off, which costs you the one that mattered.
    //
    // The reason is part of the identity: a host that goes from "not logged in"
    // to "credential expired" changed in a way worth saying, even though both
    // are `degraded`.
    //
    // `fault` is the same without the box's own words, which is what
    // #onHostState keys its quiet hour on (core.js).
    if (host.state === before && host.reason === beforeReason) return null;
    return { from: before, to: host.state, reason: host.reason, reasonCode: host.reasonCode, fault: fault ?? host.reason };
  }

  /**
   * Age out anything we have not heard from. Call before every read, so a
   * caller can never see a stale entry that still claims to be healthy.
   */
  sweep() {
    const now = this.now();
    for (const [id, d] of this.dropped) if (now - d.at > DROPPED_TTL_MS) this.dropped.delete(id);
    for (const host of this.hosts.values()) {
      if (!host.connected) continue;
      if (host.healthAt === null) {
        if (now - host.connectedAt > HEALTH_STALE_MS) {
          host.state = 'unknown';
          host.reason = `connected ${Math.round((now - host.connectedAt) / 1000)}s ago and has never reported health`;
          host.reasonCode = 'never_reported';
        }
        continue;
      }
      const age = now - host.healthAt;
      if (age > HEALTH_STALE_MS) {
        host.state = 'unknown';
        host.reason = `last health report was ${Math.round(age / 1000)}s ago`;
        host.reasonCode = 'silent';
      }
    }
  }

  /** @returns {HostEntry[]} */
  list() {
    this.sweep();
    // Not `actsFor` either: it is for placement, and a screen that wants who
    // enrolled a box reads the enrolled list, which says so in its own words.
    // Nor `lastSessions`: it is the list a busy box last gave, for placement
    // alone, and a screen showing it would show an old list as the box's now.
    return [...this.hosts.values()].map(({ send, actsFor, lastSessions, ...entry }) => entry);
  }

  /** @param {string} hostId */
  get(hostId) {
    this.sweep();
    return this.hosts.get(hostId) || null;
  }

  /**
   * Hosts that could accept NEW WORK right now.
   *
   * Healthy, because placing a session on a box whose fleetwright is unreachable
   * or whose claude is logged out is placing it nowhere.
   */
  schedulable() {
    this.sweep();
    return [...this.hosts.values()].filter((h) => h.connected && h.state === 'healthy' && h.health && !runsNoSessions(h.hostId));
  }

  /**
   * Hosts worth ASKING A QUESTION of. A strictly wider set, and the difference
   * matters more than it looks.
   *
   * `list` used to fan out over schedulable(), which meant a box whose claude
   * was merely logged out — degraded, not gone, still holding every one of its
   * running sessions — dropped out of the answer entirely. Not greyed out, not
   * flagged: absent. The phone showed a shorter list and said nothing, and the
   * sessions it stopped showing were exactly the ones on the box that needed
   * attention.
   *
   * Schedulability is a question about writes. A read should reach anything
   * that is on the end of a socket.
   */
  reachable() {
    this.sweep();
    return [...this.hosts.values()].filter((h) => h.connected);
  }

  /**
   * Which host holds a session of this name, as far as we last heard.
   *
   * Deliberately returns the ENTRY rather than a boolean, so a caller can see
   * how stale the claim is and refuse to act on it if it is too old. `resume`
   * is pinned — claude-<name> is a host-local volume, so it must land on the
   * box holding it — and pinning to a guess is worse than refusing.
   *
   * @param {string} name
   * @returns {{ host: HostEntry, status: string, ageMs: number }|null}
   */
  findSession(name) {
    const all = this.findSessions(name);
    return all.length ? all[0] : null;
  }

  /**
   * Fold sessions from a reply into what this host is known to hold.
   *
   * A health frame is the normal source and stays authoritative — this only
   * fills the gap between a host confirming it started something and the frame
   * that says so arriving. Merged by name rather than replacing the list: a
   * single `start` reply describes one session, and treating it as the whole
   * truth would erase every other session on that box until the next frame.
   *
   * @param {string} hostId
   * @param {Array<any>} sessions
   */
  noteSessions(hostId, sessions) {
    const host = this.hosts.get(hostId);
    if (!host?.health || !Array.isArray(sessions)) return;
    const known = Array.isArray(host.health.sessions) ? [...host.health.sessions] : [];
    for (const s of sessions) {
      if (!s || typeof s.name !== 'string') continue;
      const at = known.findIndex((k) => k?.name === s.name);
      // A reply is the box's word as much as a health frame is, so its
      // creator is believed by the same rule (believedCreator).
      const row = {
        name: s.name, status: String(s.status || 'running'), createdBy: believedCreator(host, s.createdBy),
        // And its place in a tree, from a box that speaks 26, held as a
        // health frame's is (attributed): a child a session just asked for
        // can be read and stopped by it before the next frame arrives. With
        // the member it runs as and who asked for it, which a health frame
        // carries too: a member's session in a tree is its asker's, and
        // until the next frame it was nobody's (core.js, treeOwner).
        ...(Number(host.health.protocol) >= SPAWN_PROTOCOL ? sessionTree(s) : {}),
        ...(Number(host.health.protocol) >= SPAWN_PROTOCOL && typeof s.member === 'string'
          ? { member: s.member, startedBy: typeof s.startedBy === 'string' ? s.startedBy : null } : {}),
        // And what it started with on the internet, when the reply says, so
        // a session just started does not read Unknown until the next frame.
        ...('egress' in s ? egressSession(s) : {}),
      };
      if (at >= 0) known[at] = { ...known[at], ...row };
      else known.push(row);
    }
    host.health.sessions = known;
  }

  /**
   * EVERY host claiming a session of this name.
   *
   * findSession returned the first match in Map order, and this codebase says
   * elsewhere — in dispatch(), in as many words — that two hosts can hold
   * sessions with the same name. So `stop bigjob` picked whichever box the
   * iterator happened to reach first and killed it, silently, with no
   * indication that a choice had been made at all.
   *
   * The scheduler refuses on more than one rather than guessing. A stop that
   * lands on the wrong box is not recoverable by retrying.
   *
   * @param {string} name
   * @returns {Array<{ host: HostEntry & { send: (msg: object) => void }, status: string, createdBy?: string|null, ageMs: number, busy?: boolean }>}
   */
  findSessions(name) {
    this.sweep();
    const out = [];
    // A dropped temporary host still holds its claims, as an offline box with
    // a reason that says it dropped and may return — so a stop or an await on
    // its session is told that, and not that no host reports the session.
    const dropped = [...this.dropped.values()].map((d) => ({ ...d.host, connected: false, state: /** @type {const} */ ('offline'), reason: this.#droppedReason(d), reasonCode: /** @type {const} */ ('dropped') }));
    for (const host of [...this.hosts.values(), ...dropped]) {
      // The live list, or — while the box's session manager is not answering
      // — the last one it gave, aged from when it gave it (recordHealth).
      const live = Array.isArray(host.health?.sessions);
      const sessions = live ? host.health?.sessions : host.lastSessions?.sessions;
      const asOf = live ? host.healthAt : (host.lastSessions?.at ?? null);
      const found = sessions?.find((/** @type {any} */ s) => s?.name === name);
      if (found) {
        out.push({
          host,
          status: found.status,
          // For ownership checks. Older sidecars report no createdBy; null
          // means "unattributed", which the scheduler treats as fleet-owned.
          createdBy: found.createdBy ?? null,
          // And, for a session started as a member, which member and who
          // asked: its creator is the member's account, and these are who
          // else may act on it (scheduler.js, mayActOn).
          ...(typeof found.member === 'string' ? { member: found.member, startedBy: typeof found.startedBy === 'string' ? found.startedBy : null } : {}),
          // And its place in a tree (attributed held it to its shape), for
          // which session may read or stop which (core.js, a session's ask).
          ...(typeof found.tree === 'string' ? { tree: found.tree, treeDepth: found.treeDepth ?? null, treeParent: found.treeParent ?? null } : {}),
          ageMs: asOf === null ? Infinity : this.now() - asOf,
          ...(live ? {} : { busy: true }),
        });
        continue;
      }
      // THE BIN COUNTS AS A CLAIM. `restore` is pinned for the same reason
      // `resume` is, and harder: the conversation and the workspace are
      // host-local volumes, so the only box that can bring a session back is
      // the one still holding them. Without this the coordinator would refuse
      // every restore with unknown_session — the session is real, it is just
      // not in the live list any more.
      //
      // createdBy travels, so the ownership check one layer up works on a
      // forgotten session exactly as it does on a live one: a member must not
      // restore somebody else's work.
      const binned = host.health?.bin?.find((/** @type {any} */ b) => b.name === name);
      if (binned) {
        out.push({
          host,
          status: 'binned',
          createdBy: binned.createdBy ?? null,
          ageMs: host.healthAt === null ? Infinity : this.now() - host.healthAt,
        });
        continue;
      }
      // Older sidecars report only the resumable names.
      if (host.health?.resumable?.includes(name)) {
        out.push({ host, status: 'stopped', ageMs: host.healthAt === null ? Infinity : this.now() - host.healthAt });
      }
    }
    return out;
  }

  /** Next tie-break index, for the scheduler. */
  nextCursor() {
    return this.cursor++;
  }
}
