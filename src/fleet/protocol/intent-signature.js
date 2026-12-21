// What a person's device signs when it asks a box for something, and the check
// a box makes of it. docs/signed-intents.md.
//
// WHY A BOX NEEDS THIS AT ALL. The actor on an intent is a string the
// coordinator writes, and the coordinator is the party this system is built to
// distrust (docs/trust.md, "coordinator → host: trusted absolutely"). A box
// that checks a signature made on the person's own device, against a key it
// learned from the minter rather than from the coordinator, obeys that person
// and not whoever relayed the request.
//
// WHAT IS SIGNED is everything the person decides: the verb, the parameters
// they gave, the box it is for, the person asking, the idempotency key and the
// time. NOT the parameters the protocol marks `setBy: 'fleet'` (a start's
// `archive` and `boxSecrets`, a provision's `ticket` and `repo`): the
// coordinator writes those after the person asked, from what it knows about
// them, and replaces anything a caller sent. They stay the coordinator's
// word, as membership and admin do (docs/signed-intents.md), and leaving them
// out is what lets a signature made on the phone still hold at the box. Signing the box stops a signature for one
// box running on another; signing the actor stops one person's signature being
// filed under another's name; the id and the time are what the box's replay
// cache and its clock check already hold (sidecar.js, REPLAY_TTL_MS).
//
// ONE FUNCTION FOR THE BYTES, here, so a phone, the console, a test and the
// box can never disagree about them: signingInput('intent', …) in the form
// every other signature in the fleet takes (src/fleet/crypto.js).
//
// AND THE FLEET, WHERE THE DEVICE KNOWS IT (protocol 27). One coordinator may
// hold several fleets, and two of them may each have a box called `pi`: the
// box's name told them apart only inside one fleet. A device that knows the
// id of the fleet it signed in to (GET /api/me, `fleet`) signs it too, and a
// checker that knows its own tries that first and the bytes without it
// second, and says which held: `v2` or `v1`. Without a fleet the bytes are
// exactly what they were, so every signature made before 27 still holds
// (test/fixtures/parity/intent-signing-fleet.json pins both). A checker that
// knows no fleet tries v1 alone: it cannot say a signature made for a fleet
// was made for it, and C-5 is that it does not guess.
//
// ENFORCED ONLY WHERE A BOX ASKS FOR IT. checkIntentSignature says what it
// found and the sidecar counts it everywhere; a box run with
// FLEETWRIGHT_REQUIRE_SIGNED=1 also refuses an intent `needsSignature` names
// that is not signed by a key the minter lists (phase 3).

import { signingInput, verify } from '../crypto.js';
import { VERBS, SIG_RE, KID_RE, FLEET_ID_RE } from './intents.js';
import { MEMBER_ID_RE } from './members.js';
import { spawnShape, insideGrant, SPAWN_VERBS, SPAWN_GRANT_MAX_MS } from './spawn.js';
import { decodeEngines } from './engines.js';

export { SIG_RE, KID_RE, FLEET_ID_RE };

/** Verbs a box answers whoever asks, because what they say a box reports by itself. */
export const UNSIGNED_VERBS = Object.freeze(['list', 'status', 'health', 'updates', 'profiles']);

/**
 * What the coordinator sends with nobody asking at that moment, and a box that
 * enforces still takes unsigned (docs/signed-intents.md, "What the coordinator
 * still says alone"). `forgetperson` can only take away, which a coordinator
 * that stopped relaying could do anyway; a box checks `vmlogin` against the
 * machines it made itself, and the minter checks GitHub's own job token behind
 * `mint`. `forgetfleet` (protocol 29) is not like those: a box that takes it
 * stops working with its fleet, dialling once a day until its fleet speaks
 * again, which a coordinator could otherwise do to any box on its own word.
 * So it carries the minter's signed word that it was asked to forget the
 * fleet (forget-fleet.js), and a box that pins its admins (or has a pin file
 * it cannot read, which counts as pinning), enforces signatures, or keeps
 * its minter's key takes it only with that (sidecar.js #forgetFleet); a box
 * that guards none of those takes it as it takes anything. Nothing else the coordinator says alone is on this list: each of
 * those waits for the delegations and signed sign-ins phase 3 describes, and
 * an enforcing box refuses it until then.
 */
export const COORDINATOR_UNSIGNED_VERBS = Object.freeze(['forgetperson', 'vmlogin', 'mint', 'forgetfleet']);
// NOT `relocate` (protocol 28), though the coordinator writes its one
// parameter: the minter signs where a box moves to (relocate.js), and an
// admin's phone signs that it asked, with `move` left out of the bytes as
// every `setBy: 'fleet'` parameter is. A box that enforces takes it signed,
// as it takes `update`, and one that pins its admins takes it from them alone.

/**
 * The verbs an MCP client offers that the phones leave out of the delegation
 * they sign for one, on purpose (Fleet.swift `mcpVerbs`, Fleet.kt
 * `MCP_DELEGATED_VERBS`, held to this list by test/delegations-apps.test.js):
 * `update` restarts a box somebody may be working on, and `exchange` finishes
 * a sign-in an MCP client never starts. A refusal that sent an MCP client to
 * make a delegation for one of these would send it nowhere (core.js,
 * remedyFor).
 */
export const MCP_UNDELEGATED_VERBS = Object.freeze(['exchange', 'update']);

/**
 * The verbs an MCP client offers that the phones leave out of the standing
 * delegation they sign for one, and offer under a grant OF THEIR OWN, behind
 * a switch of its own that is off until the person turns it on: `send`
 * (protocol 34), which types words into a running session as its person's.
 *
 * Two reasons it is not simply added to the standing grant. A box refuses a
 * whole grant that names a verb it does not know (grantShape, below): a
 * phone that made its MCP grant again with `send` in it would have every
 * verb an MCP client sends refused as badly signed on every enforcing box
 * still under 34. And a verb added to that grant is a permission nobody
 * chose (test/delegations-apps.test.js says so in its own words): an agent
 * that can steer a long-lived session with words is a different thing to
 * allow than one that can start and stop its own. A grant of
 * `{ verbs: ['send'], hosts: ['*'], members }` travels only with a `send`,
 * which only reaches boxes on 34.
 */
export const MCP_OWN_GRANT_VERBS = Object.freeze(['send']);

/**
 * The verbs no delegation may carry, whoever made it: a grant that names one
 * is not a grant (grantShape), so no phone makes one, the coordinator keeps
 * none, and a box refuses whatever arrives under it.
 *
 * `pinadmin` changes who a box takes its reboots and updates from,
 * `egressallow` (protocol 31) widens what a sandboxed session may reach,
 * which is what a prompt injection would ask for first, and `egresslan`
 * (protocol 33) lets every session on a box reach that box's own network.
 * A delegation is the coordinator holding a standing permission to send a
 * verb in somebody's name; none of these is one to hold. Each is taken
 * with the asking person's own signature for that one request
 * (pinned-admins.js decidePin, sidecar.js #egressAllow), and the box says so
 * when one comes any other way.
 *
 * `lasting` (protocol 32) makes a machine on somebody's own hypervisor that
 * spends its CPU, memory and disk until it is removed, or removes one with
 * its disk: a standing permission to do either is one nobody should hold
 * (sidecar.js #lastingSigned).
 */
export const NEVER_DELEGATED_VERBS = Object.freeze(['pinadmin', 'egressallow', 'lasting', 'egresslan']);

/**
 * Whether a box that enforces refuses this verb unless a person signed it.
 *
 * @param {string} verb
 */
export function needsSignature(verb) {
  return !UNSIGNED_VERBS.includes(verb) && !COORDINATOR_UNSIGNED_VERBS.includes(verb);
}

/**
 * Whether every box takes this request only signed or delegated, whatever
 * its mode: a start as a member or in a tree, and an engine sign-in
 * (docs/members.md, docs/session-trees.md, docs/engines.md). The box holds
 * each to what was signed. The coordinator asks so that it can say why
 * before it sends one a box would refuse, rather than strip what was signed
 * and have the box refuse it as unsigned.
 *
 * @param {{ verb: string, params?: Record<string, unknown> }} intent
 */
export function takenOnlySigned(intent) {
  const p = intent.params ?? {};
  if (intent.verb === 'enginesignin') return true;
  // Signed only, never delegated (NEVER_DELEGATED_VERBS): a box refuses it
  // unsigned whatever its mode.
  if (intent.verb === 'egressallow' || intent.verb === 'lasting') return true;
  // The machine's own network (v33), on the same terms.
  if (intent.verb === 'egresslan') return true;
  return intent.verb === 'start' && (p.member !== undefined || p.tree !== undefined || p.treeDepth !== undefined || p.treeParent !== undefined);
}

/**
 * The bytes a device signs for one intent to one box.
 *
 * `fleet`, WHEN GIVEN, IS IN THEM (v2): its key sorts between `actor` and
 * `host`. Absent, null or empty, the key is left out (signingInput drops what
 * is undefined), and the bytes are v1's to the byte.
 *
 * @param {{ actor?: string, id: string, issuedAt: number, params?: Record<string, unknown>, verb: string }} intent
 * @param {string} host  the box's id
 * @param {string|null} [fleet]  the id of the fleet the box is in, when the signer knows it
 */
export function intentSigningInput(intent, host, fleet) {
  return signingInput('intent', {
    actor: String(intent.actor ?? ''),
    fleet: fleet ? String(fleet) : undefined,
    host: String(host),
    id: intent.id,
    issuedAt: intent.issuedAt,
    params: Object.fromEntries(Object.entries(intent.params ?? {}).filter(([k]) => VERBS[intent.verb]?.params?.[k]?.setBy !== 'fleet')),
    verb: intent.verb,
  });
}

// A DELEGATION: what a person signs on their phone to let the coordinator
// send something in their name later, when they are not there to sign it
// (docs/signed-intents.md, "Delegations"). Keeping machines ready, finishing a
// sign-in the phone started, an MCP client acting for them, a start held until
// a runner joins: each is the coordinator asking a box with nobody holding the
// phone at that moment, and each is bounded by what the person signed.
//
// WHAT IT NAMES, all of it signed: the person (`actor`), the verbs, the boxes
// (`hosts`, or `['*']` for whichever box the fleet places it on), parameters the
// intent must carry exactly (`match`), and a window (`issuedAt` to `expires`).
// The box checks every one, against the same key list it checks a signature
// with, so a delegation is worth no more than the phone that made it.
//
// AND THE MEMBERS IT MAY START A SESSION AS (`members`, ids), signed with the
// rest. A session as a member runs on that member's sign-ins, and a delegation
// that named none used to carry a start as any member its signer could act
// for: a grant made to hold one start called "held" let the coordinator alone
// start a session as an agent with words of its own. So a start that names
// `member` is covered only by a delegation that names that member. ABSENT
// MEANS NONE, which is also what makes this safe to add: a delegation from a
// phone that has never heard of the field signs the bytes it always did, and
// starts as nobody's member.
//
// AND THE MEMBERS IT MAY SIGN AN ENGINE IN FOR, by the same list
// (`enginesignin`, docs/engines.md). That puts a sign-in where the member's
// sessions run on it, and its answer carries the code a person types, so a
// grant that names no member carries it for nobody.
//
// AND THE MEMBERS WHOSE SESSIONS IT MAY ACT ON, by the same list. A session
// started as a member runs on that member's sign-ins for as long as it runs,
// and the rule above was asked of a start and of nothing after it: a grant
// that named no member could not start a session as Debbie, and could write
// files into one that was running, answer its prompts, resume it and read
// it. So a verb that names a session (SESSION_VERBS) is covered, at a
// session its box's own hub records as a member's, only by a grant that
// names that member. Which sessions those are is the box's to know and
// nobody's to tell it, so that half is checked there (host/sidecar.js) and
// not in delegationGap, which a coordinator also asks.
//
// AND, FOR A SESSION THAT MAY START SESSIONS, WHICH ONES (`spawn`, protocol
// 26, spawn.js): the tree the person's session heads, how deep it may go, how
// many a day, in which mode and on which engines, signed with the rest. Such
// a grant covers a child start only in that tree, in that mode, no deeper and
// on nothing its engines line does not name, for seven days at most; and a grant WITHOUT it never covers a start the fleet made for a
// session's ask, whatever else it allows, so an MCP client's grant cannot be
// spent on a tree. Absent means none, as `members` does, so every grant made
// before it is the same bytes. Which of a tree's sessions a `peek` or `stop`
// may reach needs the box's own records, and is the box's check (sidecar.js),
// not delegationGap's.
//
// WHAT A COORDINATOR CAN STILL DO WITH ONE is exactly that, as many times as it
// likes inside the window: it is a standing permission, not a single request,
// and that is the whole reason a phone keeps them short and narrow. `id` is what
// the person revokes it by: the minter lists revoked ids beside the keys, and a
// box refuses a revoked one from the next list it takes.

/** The longest a delegation may run, whatever its maker asked for. */
export const DELEGATION_MAX_MS = 31 * 24 * 60 * 60_000;
/** How far ahead of a box's clock a delegation may say it was made. */
export const DELEGATION_SKEW_MS = 5 * 60_000;
/** Size bounds a box holds a delegation to before it checks anything. */
export const DELEGATION_LIMITS = Object.freeze({ verbs: 32, hosts: 32, match: 16, members: 64, value: 8192, bytes: 16 * 1024 });

const DELEGATION_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const DELEGATION_HOST_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * @typedef {object} Grant
 * @property {1} v
 * @property {string} id
 * @property {string} actor
 * @property {string[]} verbs
 * @property {string[]} hosts  box ids, or exactly ['*']
 * @property {Record<string, string|number>} match
 * @property {string[]} [members]  member ids a start under it may name; absent is none
 * @property {import('./spawn.js').Spawn} [spawn]  for a session that may start sessions: its tree and limits; absent is none
 * @property {string} [fleet]  the id of the fleet it was made in (protocol 27); absent is a grant made before a phone knew one
 * @property {number} issuedAt
 * @property {number} expires
 */

/**
 * The grant in a delegation, if it is in the shape one takes, else null.
 * Shape only: whether it holds is checkDelegation's to say.
 *
 * @param {unknown} raw
 * @returns {Grant|null}
 */
export function grantShape(raw) {
  const g = /** @type {any} */ (raw);
  if (!g || typeof g !== 'object' || Array.isArray(g) || g.v !== 1) return null;
  if (typeof g.id !== 'string' || !DELEGATION_ID_RE.test(g.id)) return null;
  if (!actorEmail(g.actor)) return null;
  const verbs = Array.isArray(g.verbs) ? g.verbs : null;
  if (!verbs || !verbs.length || verbs.length > DELEGATION_LIMITS.verbs) return null;
  if (verbs.some((/** @type {unknown} */ v) => typeof v !== 'string' || !Object.hasOwn(VERBS, v) || !needsSignature(/** @type {string} */ (v)))) return null;
  // A verb nothing may be delegated (NEVER_DELEGATED_VERBS): refused whole,
  // as a grant with any other verb it cannot carry is, rather than read as
  // the narrower grant nobody signed.
  if (verbs.some((/** @type {string} */ v) => NEVER_DELEGATED_VERBS.includes(v))) return null;
  const hosts = Array.isArray(g.hosts) ? g.hosts : null;
  if (!hosts || !hosts.length || hosts.length > DELEGATION_LIMITS.hosts) return null;
  if (!(hosts.length === 1 && hosts[0] === '*') && hosts.some((/** @type {unknown} */ h) => typeof h !== 'string' || !DELEGATION_HOST_RE.test(h))) return null;
  const match = g.match ?? {};
  if (!match || typeof match !== 'object' || Array.isArray(match) || Object.keys(match).length > DELEGATION_LIMITS.match) return null;
  for (const v of Object.values(match)) {
    if (typeof v === 'number' ? !Number.isFinite(v) : typeof v !== 'string' || v.length > DELEGATION_LIMITS.value) return null;
  }
  // `members`, when the grant carries it: ids, each once, in the order they
  // were signed, because the order is in the bytes. Anything else under that
  // name is not a delegation, where dropping it would leave a box checking a
  // signature over a grant that is not the one that arrived.
  const members = g.members;
  if (members !== undefined) {
    if (!Array.isArray(members) || members.length > DELEGATION_LIMITS.members) return null;
    if (members.some((/** @type {unknown} */ m) => typeof m !== 'string' || !MEMBER_ID_RE.test(m)) || new Set(members).size !== members.length) return null;
  }
  // `spawn`, when the grant carries it: in its one shape (spawnShape), and on
  // a grant that is nothing else. Its verbs are a child's, its box is
  // whichever the fleet places the child on, it signs no parameter (the tree
  // and the limits are what bind it), and it runs as one member or as the
  // person. A grant that says more is not one a phone makes, and is refused
  // whole rather than read as narrower than it was signed.
  const spawn = g.spawn === undefined ? undefined : spawnShape(g.spawn);
  if (spawn === null) return null;
  if (spawn) {
    if (verbs.some((/** @type {unknown} */ v) => !SPAWN_VERBS.includes(/** @type {string} */ (v)))) return null;
    if (!(hosts.length === 1 && hosts[0] === '*') || Object.keys(match).length) return null;
    if (members !== undefined && members.length > 1) return null;
  }
  // `fleet`, when the grant carries it (protocol 27): a fleet's id and
  // nothing else. Dropped, a box would check the signature over the bytes
  // without it and call a genuine grant forged; kept malformed, it would be
  // signed bytes no device makes. Refused whole either way.
  if (g.fleet !== undefined && (typeof g.fleet !== 'string' || !FLEET_ID_RE.test(g.fleet))) return null;
  if (!Number.isSafeInteger(g.issuedAt) || !Number.isSafeInteger(g.expires)) return null;
  if (g.expires <= g.issuedAt || g.expires - g.issuedAt > DELEGATION_MAX_MS) return null;
  return {
    v: 1, id: g.id, actor: String(g.actor), verbs: [...verbs], hosts: [...hosts],
    match: /** @type {Record<string, string|number>} */ ({ ...match }), ...(members !== undefined ? { members: [...members] } : {}),
    ...(spawn ? { spawn } : {}), ...(g.fleet !== undefined ? { fleet: g.fleet } : {}),
    issuedAt: g.issuedAt, expires: g.expires,
  };
}

/**
 * The delegation an envelope carries, whole and in shape, or null. The size is
 * held before anything else, because a box takes this from the coordinator.
 *
 * @param {unknown} raw
 * @returns {{ grant: Grant, sig: string, kid: string }|null}
 */
export function delegationShape(raw) {
  const d = /** @type {any} */ (raw);
  if (!d || typeof d !== 'object' || Array.isArray(d)) return null;
  let bytes = 0;
  try {
    bytes = JSON.stringify(d).length;
  } catch {
    return null;
  }
  if (bytes > DELEGATION_LIMITS.bytes) return null;
  if (typeof d.sig !== 'string' || !SIG_RE.test(d.sig) || typeof d.kid !== 'string' || !KID_RE.test(d.kid)) return null;
  const grant = grantShape(d.grant);
  return grant ? { grant, sig: d.sig, kid: d.kid } : null;
}

/**
 * The bytes a device signs for a delegation.
 *
 * `members` IS IN THEM ONLY WHEN THE GRANT CARRIES IT: the key is left out
 * altogether for a grant with none (signingInput drops what is undefined), so
 * a delegation made before the field existed is the same bytes it was and
 * still verifies. When it is there it is the array as the grant carries it,
 * in that order, and the key sorts between `match` and `v`. A phone that
 * names no member leaves the key out and does not send `[]`: an empty list is
 * signed as one, and a box from before the field would not check it.
 *
 * `spawn` THE SAME WAY (protocol 26): left out when absent, and when present
 * the object with its five keys sorted (`depth`, `engines`, `mode`, `perDay`, `tree`),
 * between `members` and `v`. A box from before it rebuilds the bytes without
 * it and finds the grant badly signed, which is why the coordinator never
 * sends one there (core.js, placement of a child).
 *
 * `fleet` THE SAME WAY (protocol 27): left out when absent, and when present
 * the fleet's id, between `expires` and `hosts`. Absent, the bytes are v1's.
 *
 * @param {Grant} grant
 */
export function delegationSigningInput(grant) {
  return signingInput('delegation', {
    actor: grant.actor, expires: grant.expires, fleet: grant.fleet || undefined, hosts: grant.hosts, id: grant.id,
    issuedAt: grant.issuedAt, match: grant.match, members: grant.members, spawn: grant.spawn, v: 1, verbs: grant.verbs,
  });
}

/** The verbs that act as a member, which a grant covers only by naming that member. */
const MEMBER_VERBS = Object.freeze(['start', 'enginesignin']);

/**
 * The verbs whose `name` is a session on the box they are sent to: what a
 * delegation carries at a member's session only when it names the member
 * (above). `status` names one too, and a box answers it to whoever asks
 * (UNSIGNED_VERBS). `start` names a session that does not exist yet, and
 * `vmctl` and `vmlogin` name a machine.
 */
export const SESSION_VERBS = Object.freeze([
  'resume', 'stop', 'answer', 'peek', 'logs', 'forget', 'restore', 'purge',
  'files', 'readfile', 'writefile', 'copyfile', 'deletefile',
  // Words typed into a member's session (protocol 34) are that member's
  // next instructions: under a grant only one that names the member.
  'send',
]);

/** The parameters of `start` that are a checkpoint setting (intents.js, v35). */
const CHECKPOINT_PARAMS = Object.freeze(['checkpointBranch', 'checkpointEvery', 'checkpointPublic']);

/**
 * Why a grant does not cover the member a start or an engine sign-in names,
 * or null when it does or when the intent names no member. Apart from
 * delegationGap so a box can tell this refusal from the others and say what
 * to do about it: the grant is made again on the phone, naming the member.
 *
 * @param {Grant} grant
 * @param {{ verb: string, params?: Record<string, unknown> }} intent
 * @returns {string|null}
 */
export function delegationMemberGap(grant, intent) {
  const member = MEMBER_VERBS.includes(intent.verb) ? intent.params?.member : undefined;
  if (member === undefined) return null;
  if ((grant.members ?? []).includes(String(member))) return null;
  return intent.verb === 'start' ? `it does not cover starting a session as ${String(member)}` : `it does not cover signing an engine in for ${String(member)}`;
}

/**
 * Why a grant does not cover this intent to this box at this time, or null when
 * it does. The coordinator asks this to choose which delegation to carry, and a
 * box asks it again before it takes one.
 *
 * @param {Grant} grant
 * @param {{ actor?: string, verb: string, params?: Record<string, unknown> }} intent
 * @param {string} host
 * @param {number} now
 * @returns {string|null}
 */
export function delegationGap(grant, intent, host, now) {
  if (actorEmail(intent.actor) !== actorEmail(grant.actor)) return `it was signed by ${grant.actor}, not ${intent.actor ?? 'nobody'}`;
  if (!grant.verbs.includes(intent.verb)) return `it does not cover ${intent.verb}`;
  const params = intent.params ?? {};
  // A SESSION'S GRANT, held to what it names (spawn.js). The words are the
  // box's to quote and the coordinator's to choose by, so they are exact.
  const spawn = grant.spawn;
  if (spawn) {
    if (grant.expires - grant.issuedAt > SPAWN_GRANT_MAX_MS) return 'a grant to start sessions lasts seven days at most';
    if (intent.verb === 'start') {
      if (params.tree !== spawn.tree) return 'it is for the sessions of another session';
      if (params.mode !== spawn.mode) return `it starts sessions in ${spawn.mode} mode only`;
      const depth = params.treeDepth;
      if (typeof depth !== 'number' || !Number.isSafeInteger(depth) || depth < 1 || depth > spawn.depth) return `it starts sessions at most ${spawn.depth} deep`;
      // ON NOTHING THE GRANT'S LINE DOES NOT NAME: the start's own engines,
      // or its member's as the fleet wrote them, or none, which is Claude
      // Code. Who wrote them is not signed; what they may be is.
      const line = typeof params.engines === 'string' ? params.engines : typeof params.memberEngines === 'string' ? params.memberEngines : null;
      const asked = line === null ? null : decodeEngines(line);
      if ((asked && !asked.ok) || !insideGrant(asked?.ok ? asked.engines : null, spawn.engines)) return 'it starts sessions only on the engines it was signed with';
    }
  } else if (intent.verb === 'start' && (params.treeDepth !== undefined || params.treeParent !== undefined)) {
    // AND NO OTHER GRANT COVERS A CHILD, however much it allows: an MCP
    // client's grant for any start would otherwise be spent on a tree.
    return 'it does not cover a session started by a session';
  }
  if (!(grant.hosts[0] === '*' || grant.hosts.includes(host))) return `it does not cover ${host}`;
  // A CHECKPOINT SETTING IS COVERED ONLY AS SIGNED (v35, docs/checkpoints.md).
  // `match` below says what a request must carry, and says nothing of what
  // else it may: a grant for one start, signed over its words, would hold
  // for the same start with a checkpoint added to it, and a checkpoint is
  // work pushed where its person did not ask, to a public repository if
  // `checkpointPublic` came with it. So: a session's grant covers none (its
  // person gave leave to start sessions, not to publish their work); a grant
  // that names what it is for covers one only when it names every checkpoint
  // parameter the request carries, which the loop below then holds to its
  // value; and a grant that names nothing (an MCP client's standing one) is
  // leave for any start, this among them.
  if (intent.verb === 'start') {
    const carried = CHECKPOINT_PARAMS.filter((k) => params[k] !== undefined);
    if (carried.length) {
      if (spawn) return 'it does not cover a checkpoint: a session cannot give one to a session it starts';
      if (Object.keys(grant.match).length && carried.some((k) => !Object.hasOwn(grant.match, k))) return 'it covers start only with the checkpoint setting as signed';
    }
  }
  for (const [k, v] of Object.entries(grant.match)) {
    if (!Object.hasOwn(params, k) || String(params[k]) !== String(v)) return `it covers ${intent.verb} only with ${k} as signed`;
  }
  if (now > grant.expires) return 'it has run out';
  if (grant.issuedAt - now > DELEGATION_SKEW_MS) return 'it says it was made in the future';
  // LAST, so a box that says "this grant names other members" is speaking of
  // a grant that holds in every other way.
  return delegationMemberGap(grant, intent);
}

/**
 * @typedef {'delegated'|'unknown-key'|'bad-signature'|'no-directory'|'not-covered'|'revoked'|'fleet-required'} DelegationVerdict
 */

/**
 * What a box finds when it checks a delegation an unsigned intent carries.
 *
 *   delegated     signed by a key the minter lists for the person, covering this intent, here, now
 *   not-covered   a real delegation that does not cover this intent (verb, box, parameters, member or time)
 *   revoked       its maker revoked it, and the minter's list says so
 *   unknown-key, bad-signature, no-directory  as checkIntentSignature
 *
 * THE FLEET IS THE CHECKER'S, NOT THE GRANT'S. The bytes are tried with
 * `fleet`, this box's own, in place of whatever the grant says (v2), then
 * with none (v1), so a grant made for another fleet holds as neither,
 * whatever it claims to be for. `held` says which held, on every verdict
 * after the signature was checked.
 *
 *   fleet-required  signed with a listed key, without the checker's fleet
 *                   in it (v1), where the checker will not take that (`why`):
 *                   `required`, a checker that takes v2 alone; or
 *                   `any-host`, a grant for every box (`hosts: ['*']`), which
 *                   names no box and no fleet, so it holds at a box of that
 *                   name in any fleet its maker belongs to. A checker with a
 *                   fleet of its own takes such a grant only when it says so
 *                   (`v1AnyHost`); one naming the box by name is still taken
 *                   as v1 unless the checker requires v2.
 *
 * @param {{ intent: { actor?: string, verb: string, params?: Record<string, unknown> }, delegation: unknown, host: string,
 *   directory: Map<string, DirectoryKey[]>|null, revoked?: Map<string, Set<string>>|null, now: number, fleet?: string|null,
 *   requireFleet?: boolean, v1AnyHost?: boolean }} args
 *   `requireFleet`, take v2 alone (with a fleet to check it by); `v1AnyHost`,
 *   take a v1 grant for every box although this checker has a fleet
 * @returns {Promise<{ verdict: DelegationVerdict, label?: string, gap?: string, id?: string, members?: string[], held?: 'v1'|'v2', why?: 'required'|'any-host' }>}
 *   `members`, on a `not-covered` whose only gap is the member a start names:
 *   the members the grant does name, which may be none
 */
export async function checkDelegation({ intent, delegation, host, directory, revoked = null, now, fleet = null, requireFleet = false, v1AnyHost = false }) {
  const d = delegationShape(delegation);
  if (!d) return { verdict: 'bad-signature' };
  if (!directory) return { verdict: 'no-directory', id: d.grant.id };
  const person = actorEmail(d.grant.actor);
  const listed = person ? (directory.get(person) ?? []).find((k) => k.kid === d.kid) : undefined;
  if (!listed) return { verdict: 'unknown-key', id: d.grant.id };
  const held = await whichHeld(listed.key, d.sig, (f) => delegationSigningInput({ ...d.grant, fleet: f ?? undefined }), fleet);
  if (!held) return { verdict: 'bad-signature', label: listed.label, id: d.grant.id };
  // A v1 GRANT, TO A CHECKER THAT HAS A FLEET: refused outright where it
  // asks for v2, and for every box where it does not say it takes those.
  if (held === 'v1' && hasFleet(fleet)) {
    if (requireFleet) return { verdict: 'fleet-required', why: 'required', label: listed.label, id: d.grant.id, held };
    if (d.grant.hosts.includes('*') && !v1AnyHost) return { verdict: 'fleet-required', why: 'any-host', label: listed.label, id: d.grant.id, held };
  }
  if (person && revoked?.get(person)?.has(d.grant.id)) return { verdict: 'revoked', label: listed.label, id: d.grant.id, held };
  const gap = delegationGap(d.grant, intent, host, now);
  if (!gap) return { verdict: 'delegated', label: listed.label, id: d.grant.id, held };
  const asMember = gap === delegationMemberGap(d.grant, intent);
  return { verdict: 'not-covered', label: listed.label, gap, id: d.grant.id, held, ...(asMember ? { members: [...(d.grant.members ?? [])] } : {}) };
}

/**
 * Which bytes a signature holds over: those made with the checker's own
 * fleet (`v2`), else those made with none (`v1`), else null. With no fleet
 * of its own a checker tries v1 alone.
 *
 * @param {{ kty: string, crv: string, x: string, y: string }} key
 * @param {string} sig
 * @param {(fleet: string|null) => string} bytes
 * @param {string|null} fleet
 * @returns {Promise<'v1'|'v2'|null>}
 */
async function whichHeld(key, sig, bytes, fleet) {
  if (hasFleet(fleet) && (await verify(key, sig, bytes(fleet)))) return 'v2';
  return (await verify(key, sig, bytes(null))) ? 'v1' : null;
}

/** Whether a checker has a fleet of its own to check by. @param {string|null|undefined} fleet */
function hasFleet(fleet) {
  return typeof fleet === 'string' && FLEET_ID_RE.test(fleet);
}

/**
 * A key's id, the same for the same key however it was exported.
 *
 * @param {{ kty: string, crv: string, x: string, y: string }} key
 */
export async function keyId(key) {
  const canonical = JSON.stringify({ crv: key.crv, kty: key.kty, x: key.x, y: key.y });
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical)));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * @typedef {object} DirectoryKey
 * @property {string} kid
 * @property {{ kty: string, crv: string, x: string, y: string }} key
 * @property {string} [label]
 */

/**
 * @typedef {'signed'|'unsigned'|'not-needed'|'unknown-key'|'bad-signature'|'no-directory'|'fleet-required'} Verdict
 */

/**
 * What a box finds when it checks one intent.
 *
 *   signed        made by a key the minter lists for the person named as actor
 *   not-needed    unsigned, and a verb a box answers whoever asks
 *   unsigned      no signature, on a verb that will need one
 *   unknown-key   signed, by a key the minter does not list for that person
 *   bad-signature signed by a listed key, over something other than this intent
 *   no-directory  signed, and this box has no key list from the minter to check it with
 *
 * `fleet` is the checker's own (a box's pinned fleet): v2 is tried with it,
 * then v1, and a `signed` verdict says which held (`held`). A signature made
 * for the same box name in another fleet holds as neither.
 *
 *   fleet-required  signed by a listed key over this intent with no fleet in
 *                   it (v1), to a checker that takes v2 alone (`requireFleet`,
 *                   with a fleet of its own to check by)
 *
 * @param {{ intent: { actor?: string, id: string, issuedAt: number, params?: Record<string, unknown>, verb: string }, sig?: string, kid?: string,
 *   host: string, directory: Map<string, DirectoryKey[]>|null, fleet?: string|null, requireFleet?: boolean }} args
 * @returns {Promise<{ verdict: Verdict, label?: string, held?: 'v1'|'v2' }>}
 */
export async function checkIntentSignature({ intent, sig, kid, host, directory, fleet = null, requireFleet = false }) {
  if (!sig || !kid) return { verdict: UNSIGNED_VERBS.includes(intent.verb) ? 'not-needed' : 'unsigned' };
  if (!SIG_RE.test(sig) || !KID_RE.test(kid)) return { verdict: 'bad-signature' };
  if (!directory) return { verdict: 'no-directory' };
  const person = actorEmail(intent.actor);
  const listed = person ? (directory.get(person) ?? []).find((k) => k.kid === kid) : undefined;
  if (!listed) return { verdict: 'unknown-key' };
  const held = await whichHeld(listed.key, sig, (f) => intentSigningInput(intent, host, f), fleet);
  if (held === 'v1' && requireFleet && hasFleet(fleet)) return { verdict: 'fleet-required', label: listed.label, held };
  return held ? { verdict: 'signed', label: listed.label, held } : { verdict: 'bad-signature', label: listed.label };
}

/**
 * The person an intent's actor names: the address as the intent carries it,
 * which the sidecar turns into `fleet:<address>` for the hub (sidecar.js), in
 * lower case as the box keeps people everywhere (src/core/accounts.js). Null
 * for an intent with nobody behind it.
 *
 * @param {unknown} actor
 */
export function actorEmail(actor) {
  const s = String(actor ?? '').trim().toLowerCase();
  return s.includes('@') ? s : null;
}

/**
 * The exact bytes a box signs when it answers an engine sign-in
 * (docs/engines.md, "The machine signs what it answers"), and so the bytes
 * a phone checks before it shows a code or an account.
 *
 * WHY IT IS SIGNED AT ALL. The answer reaches the phone through the
 * coordinator, which could put a code of its own in it: one from a sign-in
 * it began on a machine of its own, which the person would then approve
 * under their account. The box's key is the one a custodian approved for the
 * member's vault, and its hash reaches the phone in the vault's own sealed
 * answer, so a signature by it is something the coordinator cannot make.
 * Sealing the answer to the phone does not replace this: what it is sealed
 * to is a public key, which the coordinator has too.
 *
 *   id      the id of the request being answered, which the phone chose and
 *           signed. An older genuine answer is over another id, so it does
 *           not pass for this one.
 *   host    the whole SHA-256 of the box's key, hex (keyId, above): what the
 *           vault names a grant by (minter/vault.js, boxKeyHash).
 *   member, engine   the request's own.
 *   url, code        the engine's, while a code is out. Left out otherwise.
 *   at      when the box signed, epoch ms.
 *   signedIn         who is signed in there, `{ since, who }` or null, in an
 *           answer that is sealed. LEFT OUT of a clear one, whose bytes are
 *           what they were before answers were sealed. signingInput drops
 *           what is undefined and keeps a null.
 *   state, detail    where the sign-in stands, and for one that failed the
 *           engine's own sentence (else null), in an answer that is sealed.
 *   expiresAt        when the code runs out, epoch ms as a whole number, in a
 *           sealed answer while a code is out.
 *
 * WHY THE LAST THREE ARE SIGNED. They were only beside the seal, in the
 * clear, where the coordinator carries them, and a phone drew its sentence
 * from them: a second outside review answered a genuine sealed `signed_in`
 * with `state: "failed"` and a `detail` of its own that named a code. What
 * a person reads in the sheet is now the box's signed word or the phone's
 * own. The clear copies stay, for a caller that has no key to seal to.
 *
 * NO NEW VERSION, AND NONE NEEDED. A phone checks the signature over
 * everything it opens but the key and the signature (EngineSignIn.swift,
 * EngineSignIn.kt, `verified`), so a payload with three more keys verifies
 * on a phone built before them, which then ignores them. LEFT OUT of a
 * clear answer, as `signedIn` is, so its bytes are still what they were.
 * And nothing here is a boolean or a fraction: the phones' encoders write
 * whole numbers, strings and null as JSON.stringify does, and `detail` is
 * held to printable ASCII by whoever signs (sidecar.js, #signAnswer).
 *
 * @param {{ id: string, host: string, member: string, engine: string, url?: string, code?: string, at: number,
 *   signedIn?: { since: number, who: { email: string|null, plan: string|null }|null }|null,
 *   state?: string, detail?: string|null, expiresAt?: number }} answer
 */
export function signinAnswerInput({ id, host, member, engine, url, code, at, signedIn, state, detail, expiresAt }) {
  return signingInput('engine-signin-answer', { v: 1, id, host, member, engine, url, code, at, signedIn, state, detail, expiresAt });
}
