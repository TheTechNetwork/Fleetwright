// The intent protocol — the contract between the coordinator and a fleet host.
//
// §5's principle, and the reason this exists before anything that would use it:
// the coordinator sends INTENTS, never commands. Down the socket goes
//
//     {v: 1, kind: "intent", id: "…", verb: "resume", params: {name: "bigjob", choice: "summary"}}
//
// and never a shell string, never a command line, never a path.
//
// The failure this is designed against is not a bug in the coordinator — it is
// the coordinator being compromised outright (a bad deploy, a leaked API token,
// a dependency) while it is driving root-capable boxes. With a fixed verb set
// the blast radius is bounded BY THE VERB SET; with command strings it is every
// box in the fleet. It costs almost nothing now and cannot be retrofitted once
// something is passing strings, which is why it is the first thing built.
//
// WHAT THAT BOUND ACTUALLY IS, and it is not what this comment said for a year.
// It said "someone started and stopped some sessions", which was true of the
// original eight read-and-lifecycle verbs and stopped being true the moment v2
// added `link`, `unlink`, `connect` and `renew`. Those WRITE CREDENTIALS: a
// compromised coordinator can put a token it controls into somebody's row, and
// every session that person starts afterwards is seeded with it. That is
// exfiltration, not lifecycle, and `start`+`peek` never gave it — those read.
//
// The bound is real and worth having. It is "whatever the verb set permits",
// which is why docs/security.md §6.3 lists the five conditions a new verb must
// meet and requires this paragraph to be updated rather than repeated when one
// of them writes a credential. A fixed vocabulary whose bound nobody re-derives
// is a fixed vocabulary that quietly grows.
//
// WHERE THE AUTHORITY LIVES
//
// One module, two roles, and only one of them is in the trust path.
//
// The COORDINATOR imports it to build well-formed intents and catch its own
// mistakes before they reach the wire. That is a convenience, not a control — a
// compromised coordinator would simply not call it.
//
// The SIDECAR (`src/fleet/host/sidecar.js`) imports it to validate everything that
// arrives, and THAT is the control. It runs on the host, in a different process
// on a different machine from the coordinator, and it re-validates every field
// rather than trusting a flag or a signature over a payload it did not itself
// parse. Sharing a source file across that boundary is fine; sharing trust
// across it is not.
//
// Behind the sidecar there is a second allowlist — fleetwright's own command
// registry — but do not lean on it. `POST /api/command` runs whatever line it
// is handed, `/login` included, and the sidecar holds the token. The verb set
// below is what stands between a compromised coordinator and that endpoint.
//
// `v` is how the two ends stay in step: change the table, bump the version.
//
// See docs/intents.md for the wire format and the reasoning in full.

import { cleanText, messageProblem, TITLE_MAX, BRIEF_MAX, TASK_MAX, MESSAGE_MAX } from '../../core/text.js';
import { SEAL_KEY_RE } from '../seal.js';
import { delegationShape } from './intent-signature.js';
import { MEMBER_ID_RE, MAX_INSTRUCTIONS } from './members.js';
import { CHECKPOINT_BRANCH_RE, CHECKPOINT_BRANCH_MAX, CHECKPOINT_BRANCH_SHAPE, CHECKPOINT_MINUTES, CHECKPOINT_PROTOCOL } from './checkpoint.js';
import { TASK_ID_RE, TASK_BRANCH_RE, TASK_REPO_RE } from './tasks.js';
import { ENGINES_PARAM_RE, ENGINES_OFF_RE, PROVIDERS_OFF_RE } from './engines.js';
import { TREE_ID_RE, TREE_PARENT_RE, SPAWN_MAX_DEPTH } from './spawn.js';
import { ALLOW_KINDS, ALLOW_SCOPES, ALLOW_SITE_RE, LAN_SWITCH } from './egress.js';
import { LASTING_NAME_RE, LASTING_LIMITS } from './lasting.js';

/** A device's P-256 signature over an intent as WebCrypto makes one: r || s, 64 bytes, base64url (intent-signature.js). */
export const SIG_RE = /^[A-Za-z0-9_-]{86}$/;
/** The id of the key that made it: the whole SHA-256 of its canonical JWK, hex, as a box key's hash is. */
export const KID_RE = /^[0-9a-f]{64}$/;
/**
 * A fleet's id (protocol 27): twenty characters of [a-z0-9], made once by the
 * coordinator's directory and never the fleet's name, which can change. What a
 * device signs beside the box, and what a config frame tells a box it is in
 * (intent-signature.js, config-frame.js). The shape the directory makes them
 * in (coordinator/tenants.js, FLEET_ID), written again here rather than
 * imported so a box does not load the coordinator's code.
 */
export const FLEET_ID_RE = /^[a-z0-9]{20}$/;

/** A Xen Orchestra address: a DNS name, an IPv4 address or a bracketed IPv6
 * one, with an optional port. No scheme and no path, so it can only ever name
 * a machine, and a host builds the URL itself. */
export const XO_ADDRESS_RE =
  /^(?:(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)*[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?|\[[0-9A-Fa-f:.]{2,45}\])(?::[0-9]{1,5})?$/;

/** A setup job id: twelve lowercase hex digits, made by the host. */
export const XOSETUP_JOB_RE = /^[0-9a-f]{12}$/;

/**
 * A held-package plan's id: the first sixteen hex digits of the sha256 of the
 * plan written out one line per package (src/core/upgrades.js, heldPlanId,
 * and install/fleetwright-upgrade-held, which computes it again as root and
 * must agree byte for byte). Made by the host, shown with the plan, and sent
 * back to say "this one, as I was shown it".
 */
export const HELD_PLAN_RE = /^[0-9a-f]{16}$/;

/**
 * What a machine image's build VM may say it is doing, in the order it does
 * it (vm-image.js's install script). A word from this list and nothing else:
 * the VM is told a token, not trusted with a sentence, so the words a phone
 * shows for each step are the host's. `failed` alone carries `detail`, the
 * end of the install log, because that is the one thing nobody can read
 * anywhere else (the VM has no password to log in with).
 */
export const IMAGE_REPORT_STEPS = Object.freeze(['started', 'dns', 'packages', 'installer', 'image', 'cleaning', 'done', 'failed']);
/**
 * `image` alone carries numbers: `got`, the bytes the build VM has received
 * since the session image's pull began, and `of`, that image's size as its
 * registry gives it, when it could be asked. Whole bytes, at most this many,
 * so a count is a count and never a sentence. The pull is most of a build's
 * time, and a step with no number in it was a bar that moved by the clock.
 */
export const IMAGE_REPORT_BYTES_MAX = 64 * 1024 ** 3;
/** The token a build VM reports with: `fwi_`, the job it belongs to, and 24 random bytes. */
export const IMAGE_REPORT_TOKEN_RE = /^fwi_([0-9a-f]{12})_([0-9a-f]{48})$/;

/**
 * A Xen Orchestra object id, as `provision` names a machine image by: the
 * UUID XAPI gives every VM and template. Nothing looser, because the value is
 * looked up in a pool and a lookup that accepted anything would be a lookup a
 * caller could aim.
 */
export const XO_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * WHAT A POOL'S PAGE CAN ASK A BOX TO DO FOR IT (`xoact`), by Xen Orchestra
 * method, and the arguments each takes beside `id`, in the shapes the phones
 * send them (Manage.params, resizeParams and growParams in both apps). Each
 * one is something the page offers; nothing here makes, signs in, or reaches
 * outside the pool. A key not listed is refused, not passed through, because
 * an argument a method does not need is an argument somebody chose to send.
 *
 * @type {Readonly<Record<string, Readonly<Record<string, { type: 'boolean'|'name'|'count'|'bytes', required?: boolean }>>>>}
 */
export const XO_ACTION_ARGS = Object.freeze({
  'vm.start': {},
  'vm.resume': {},
  'vm.unpause': {},
  'vm.pause': {},
  'vm.suspend': {},
  'vm.stop': { force: { type: 'boolean' } },
  'vm.restart': { force: { type: 'boolean' } },
  'vm.snapshot': { name: { type: 'name', required: true } },
  'vm.clone': { name: { type: 'name', required: true }, full_copy: { type: 'boolean' } },
  'vm.delete': { deleteDisks: { type: 'boolean' } },
  'vm.set': { CPUs: { type: 'count' }, memory: { type: 'bytes' } },
  'disk.resize': { size: { type: 'bytes', required: true } },
  'vdi.set': { size: { type: 'bytes', required: true } },
  'host.setMaintenanceMode': { maintenance: { type: 'boolean', required: true } },
  'host.disable': {},
  'host.enable': {},
  'host.restart': {},
});
export const XO_ACTIONS = Object.freeze(Object.keys(XO_ACTION_ARGS));

/**
 * `xoact`'s `args`, read and held to its method's shape: a JSON object with a
 * Xen Orchestra id and only the keys that method takes. Checked by the
 * coordinator before it sends one and by the box again before it calls one,
 * so neither trusts the other with the shape.
 *
 * @param {string} method
 * @param {unknown} raw  the JSON text
 * @returns {{ ok: true, args: Record<string, string|number|boolean> } | { ok: false, error: string }}
 */
export function xoActionArgs(method, raw) {
  const shape = Object.hasOwn(XO_ACTION_ARGS, method) ? XO_ACTION_ARGS[/** @type {keyof typeof XO_ACTION_ARGS} */ (method)] : null;
  if (!shape) return { ok: false, error: `${method} is not something a pool\u2019s page does` };
  /** @type {any} */
  let a;
  try {
    a = JSON.parse(String(raw));
  } catch {
    return { ok: false, error: 'xoact.args is not JSON' };
  }
  if (!a || typeof a !== 'object' || Array.isArray(a)) return { ok: false, error: 'xoact.args must be a JSON object' };
  if (typeof a.id !== 'string' || !XO_UUID_RE.test(a.id)) return { ok: false, error: 'xoact.args.id is not a Xen Orchestra id' };
  /** @type {Record<string, string|number|boolean>} */
  const args = { id: a.id };
  for (const [k, v] of Object.entries(a)) {
    if (k === 'id') continue;
    const want = Object.hasOwn(shape, k) ? /** @type {Record<string, { type: string }>} */ (shape)[k] : null;
    if (!want) return { ok: false, error: `${method} takes no ${k}` };
    if (want.type === 'boolean' && typeof v !== 'boolean') return { ok: false, error: `xoact.args.${k} must be true or false` };
    if (want.type === 'name' && (typeof v !== 'string' || !v.trim() || v.length > 300 || /[\u0000-\u001f\u007f]/.test(v))) {
      return { ok: false, error: `xoact.args.${k} must be a name` };
    }
    if (want.type === 'count' && !(Number.isSafeInteger(v) && /** @type {number} */ (v) >= 1 && /** @type {number} */ (v) <= 64)) {
      return { ok: false, error: `xoact.args.${k} must be a whole number from 1 to 64` };
    }
    // UP TO 64 TiB: a disk on a Xen pool cannot be larger, and memory far
    // less, so anything above it is a number nobody meant.
    if (want.type === 'bytes' && !(Number.isSafeInteger(v) && /** @type {number} */ (v) > 0 && /** @type {number} */ (v) <= 2 ** 46)) {
      return { ok: false, error: `xoact.args.${k} must be a size in bytes` };
    }
    args[k] = /** @type {string|number|boolean} */ (v);
  }
  for (const [k, want] of Object.entries(shape)) {
    if (/** @type {{ required?: boolean }} */ (want).required && !(k in args)) return { ok: false, error: `${method} needs ${k}` };
  }
  if (method === 'vm.set' && !('CPUs' in args) && !('memory' in args)) return { ok: false, error: 'vm.set needs CPUs or memory' };
  return { ok: true, args };
}

/** A certificate fingerprint: SHA-256, lowercase hex. */
export const CERT_PIN_RE = /^[0-9a-f]{64}$/;

/**
 * An SSH host key's fingerprint, as OpenSSH prints it (`ssh-keygen -lf`,
 * `ssh-keyscan | ssh-keygen -lf -`): `SHA256:` and the digest in base64 with
 * its padding taken off. The form a person can read off the pool master's
 * own console and compare. The same digest travels as `pin` in hex, the
 * shape a certificate's does (CERT_PIN_RE), when an install is begun.
 */
export const SSH_HOST_KEY_RE = /^SHA256:[A-Za-z0-9+/]{43}$/;

/**
 * A relay through somebody's phone: twenty-four lowercase hex digits, made by
 * the coordinator when the phone opens it (coordinator/relays.js). Unguessable
 * so a relay cannot be named by anyone it was not handed to, and checked
 * against its owner and its phone besides, because unguessable is not owned.
 */
export const RELAY_ID_RE = /^[0-9a-f]{24}$/;

/**
 * What onboarding does, in order, by key. The host reports progress as an
 * index into this list and each app words each key itself, so a progress
 * update says nothing a lock screen should not show and every surface agrees
 * on how many steps there are. Append only: an app that has never heard of a
 * key shows the step number instead.
 */
export const XOSETUP_STEPS = Object.freeze([
  'connect', // reach Xen Orchestra and check its certificate against the pin
  'sign-in', // the admin sign-in, once
  'inventory', // pools, storage, networks, and anything tagged fleetwright already
  'user', // the limited `fleetwright` user
  'resource-set', // what it may use, and how much
  'token', // a token for that user, which is all the fleet keeps
  'updates', // turn on the installer's own update plugin, when it is installed
  'hand-off', // the token to the machine that will use it; the sign-in dropped
]);

/**
 * What a build in parts is doing with its bytes, by key, while a part that
 * moves bytes runs: the host reports one of these beside the part with the
 * megabytes done and in all, and each app words the key itself, so a Lock
 * Screen can say "Reading the blocks the configuration goes in: 192 of
 * 2238 MB" without the host's sentence, which may name the storage and the
 * release and is never pushed (push.js, ActivityUpdate). Append only: an
 * app that has never heard of a key still says the megabytes.
 */
export const XOBUILD_DOING = Object.freeze([
  'download', // the image, from where it is published
  'read', // the blocks the edge router's configuration goes in, out of the image
  'keep', // the image as published onto the pool's storage, kept for the next build
  'write', // the machine's own disk onto the pool's storage
]);

/**
 * What changing a pool's policy does, in order, by key: the same first three
 * as onboarding, then the person's choice and applying it. A policy job is
 * driven from a screen that is open, so it reports no progress events, and
 * these keys are for that screen. docs/hypervisors.md, "The policy".
 */
export const XOPOLICY_STEPS = Object.freeze([
  'connect',
  'sign-in',
  'inventory',
  'choose', // the pool's storage and networks, sealed to the phone, waiting on the person
  'apply', // what they chose, as the resource set and the egress network's tag
]);

/**
 * What installing Xen Orchestra on a pool that has none does, in order, by
 * key, and then onboarding's own steps against the Xen Orchestra it made: one
 * job from the root password to the limited user's token, so the phone can
 * close at the first step and collect the token at the end, as a setup's.
 * docs/hypervisors.md, "A pool without Xen Orchestra".
 *
 * The six in the middle are XenOrchestraInstallerUpdater's own, the stages
 * `xo-remote-deploy.sh` prints as `[n/6]`, in its order; the machine moves
 * through them as the script says them, never on a clock.
 */
export const XODEPLOY_STEPS = Object.freeze([
  'reach', // SSH to the pool master, held to the host key the person accepted; the root password used once and forgotten
  'installer', // the installer's own files, at the pinned commit, each checked against its SHA-256
  'network', // [1/6] the network its VM goes on: the pool master's management network
  'image', // [2/6] Debian's cloud image, checked against Debian's published checksum and cached on the storage
  'vm', // [3/6] the VM, made and started
  'boot', // [4/6] its first boot and cloud-init
  'packages', // [5/6] packages, node.js and yarn
  'build', // [6/6] building Xen Orchestra and starting it
  'admin', // the default admin password replaced with the person's, over the certificate this machine made for it
  ...XOSETUP_STEPS,
]);

/**
 * What reconnecting Xen Orchestra's servers does, in order, by key: a pool
 * the fleet's token no longer sees, brought back with the admin sign-in from
 * the phone, used once. The same first two as onboarding, then its own. The
 * machine reports from `servers` on; the first two are over before anything
 * is worth a Lock Screen. docs/hypervisors.md.
 *
 * Only servers that are not connected are touched, and a server a person
 * turned off is left off and named. Then, last, each storage connection
 * unplugged on a running host of a storage not in maintenance mode is
 * plugged in again, one at a time: asked for, "reconnect a host in a pool
 * plus reconnect a storage repo". Nothing is unplugged and no host is
 * enabled or disabled: the job changes nothing else.
 */
export const XORECONNECT_STEPS = Object.freeze([
  'connect',
  'sign-in',
  'servers', // what Xen Orchestra knows of each server, with the admin session
  'reconnect', // each server not connected, enabled or cycled, one at a time
  'wait', // until the servers touched are connected and their pools show again
  'storage', // each storage connection unplugged on a running host, plugged in again
]);

/**
 * What adding Fleetwright's reconnect watchdog to a Xen Orchestra that
 * predates it does, in order, by key. Xen Orchestra's API cannot install a
 * plugin, so it goes in through the pool master that runs Xen Orchestra's VM,
 * with the root password from the phone, used once: the VM is shut down,
 * its disk opened on the pool master, the watchdog put in with the same
 * script a person would run inside it (xo-plugin/add-reconnect-watchdog.sh),
 * and the VM started again. docs/hypervisors.md, "When Xen Orchestra loses a
 * pool".
 */
export const XOWATCHDOG_STEPS = Object.freeze([
  'reach', // SSH to the pool master, held to the host key the person accepted, as an install's
  'find', // Xen Orchestra's VM, by the address it answers on, and its disk
  'stop', // a clean shutdown; never forced
  'add', // its disk opened on the pool master, the watchdog put in, the disk closed again
  'start', // started again if it was running, and waited for until Xen Orchestra answers
]);

// SETTING UP PROXMOX VE THROUGH A MACHINE, for a phone that cannot reach the
// node (src/fleet/host/pve-setup.js). `node` is the machine's own: SSH to the
// node, held to the host key the person compared, and the script started.
// The rest are the script's own steps (install/fleetwright-pve-setup), which
// both phones already follow when they reach the node themselves; `line` ends
// with the line sealed back to the phone.
export const PVESETUP_STEPS = Object.freeze([
  'node',
  'pool',
  'user',
  'token',
  'fence',
  'networks',
  'image',
  'holder',
  'edge',
  'line',
]);

// v3, 2 Sep 2026: `start` gained `profile`, and `profiles` was added beside it.
//
// A VERSION BUMP IS A FLAG DAY, and this is the second one. Adding a VERB is
// free — an old host answers `unknown_verb` and the caller learns something
// true. Adding a PARAMETER is not: the version handshake has already agreed by
// the time the params are read, so an old host answers `bad_params` to a
// request the coordinator had every reason to think it understood. A beta
// tester met a host two releases behind that refused `fleet_files`, on this
// fleet, this week; that is what this costs when it goes wrong.
//
// So it is spent deliberately, on the highest-ranked finding in both beta
// reports: a session could not be given anything to do. `brief` was stored and
// never delivered, so the loop this project's own MCP instructions taught —
// start, await, read the log — produced an idle REPL, an empty log, and NO
// ERROR ANYWHERE, which is the worst shape a failure can have.
//
// The alternative was a second verb (`launch`) to dodge the number. It was
// rejected: `start` and `launch` would accumulate separate parameters forever,
// and the only thing the second one buys is not writing down that the protocol
// changed.
//
// Upgrade order is coordinator-last. A v3 host answers `unsupported_version` to
// a v2 coordinator and a v2 host answers it to a v3 one, so the fleet is
// visibly down either way rather than subtly wrong — hosts first, then the
// coordinator, and the window is loud.
//
// v4, 10 Sep 2026: `start` gained `secret`, the third bump and the first step
// of trust.md's custody work. A secret is named, never carried: the coordinator
// learns that `github-deploy` was requested and nothing more, the host resolves
// the name from its own store, and the session fetches the value at runtime
// over the credential broker.
//
// AND THE FIRST BUMP THAT RIDES VERSION NEGOTIATION, so the flag-day framing
// above is now history rather than this bump's cost. `secret` is marked
// `since: 4`, PROTOCOL_MIN stays 2, and the coordinator speaks each host its own
// version and omits `secret` from any host that predates v4 (see buildIntent and
// docs/protocol-negotiation.md). So an old host is not stranded — it runs
// `start` without the new capability and lights it up when it updates, no
// coordinated round, no loud window. The apps do not carry this number either.
//
// v6, 30 Sep 2026: runners come from the ASKING PERSON'S repository. `provision`
// gained `repo`, set by the coordinator from that person's own runner
// repository and never by the caller, and `runnerrepo` checks one before it is
// saved — public, reached by the Fleetwright GitHub App with Actions write, and
// carrying the runner workflows. An older host is not handed `repo` (it is
// `since: 6`), and the coordinator refuses rather than let one dispatch into the
// fleet's repository when the person named their own: dropping it silently would
// start a machine somewhere they did not choose. See docs/runner-central.md.
//
// v7, 4 Oct 2026: `start` can CARRY its first message. `task` is the words a
// session starts working on, sent by whoever starts it — an MCP caller asking
// a macOS runner to build and test an app, a phone sending a machine off with
// a job. Until now the coordinator could only NAME a profile, a file a person
// with a shell had put on the box, and a runner is minutes old and has none,
// so every session started there came up idle with nothing able to give it
// work. The owner decided the rule goes, on every host: docs/security.md
// states what that widens. An older host is refused rather than handed a
// start without its task (`since: 7`), because dropping it would start the
// idle session this exists to end and report that it worked.
//
// v8, 6 Oct 2026: a machine can come from the person's OWN HYPERVISOR. A
// `provision` for platform `vm` names a `template` (a Fleetwright machine
// image on a Xen Orchestra pool) and is sent to a permanent box that holds
// that pool's token from its people's vault, which clones the image, boots it
// with the dispatch ticket and a Claude login for its owner, and lets it enrol
// itself as a temporary host. An older host is never sent one: only a box
// that reports a pool (health `xo`) is a holder, and it speaks 8 to say so;
// the coordinator also refuses outright rather than have `template` dropped.
// See docs/hypervisors.md, "Machines from your pool".
//
// v9, 6 Oct 2026: a machine from your hypervisor can be WORKED, not only
// started. `vmctl` reboots, extends, resizes or removes one, asked of a box
// that holds its pool; and `provision` can put a new one on a network of the
// person's choosing (`network`) instead of behind the edge router. An older
// box is never sent either: only a box that reports a pool speaks 9, and the
// coordinator refuses rather than drop `network`, which would put the machine
// somewhere the person did not choose.
//
// v11, 7 Oct 2026: LINKED REPOSITORIES, three roles and one linking flow
// (#346). `linkrepo` checks a repository for a role — the private archive a
// session is pushed to before it goes, the public runner repository, or a
// repository of templates — with the asking person's own GitHub connection.
// A new verb, which costs nothing: an older host answers `unknown_verb`.
// `start` gained `archive`, the starter's own archive repository, set by the
// coordinator from their link and never by the caller, the way `provision`
// carries `repo`. A host from before it is not handed one (`since: 11`) and
// the session starts anyway, with the reply saying it will not be archived:
// dropping it loses a copy, not the session, which is the difference from
// `task`. See docs/linked-repos.md.
//
// v12, 7 Oct 2026: a pool NO MACHINE CAN REACH is reached through the phone
// that is adding it. `xoprobe` and `xosetup` gained `relay`: the id of a byte
// relay the person's phone holds open to the address on its own network, and
// the machine opens TLS over it itself, held to the pin, so the phone and the
// coordinator carry ciphertext (docs/hypervisors.md, "Through the phone").
// An older host is never handed one: dropped, the probe would answer for the
// machine's own network and `begin` would make a job that cannot connect, so
// the coordinator refuses instead, and places a relay only on a host that
// speaks 12.
//
// v13, 10 Oct 2026: A POOL'S PAGE FROM AWAY FROM HOME. The phone reads Xen
// Orchestra itself, on the pool's own network; on 5G it reaches nothing.
// `xolook` asks a box holding that pool's token to read what the page
// shows, sealed to a key the phone made for the one look, and `xoact` asks
// it to do one of the things the page offers. New verbs, so an older host
// answers `unknown_verb`; the coordinator sends them only to a box that
// speaks 13 and reported holding the pool. docs/manage.md, "From away".
//
// v14, 18 Oct 2026: A BOX'S OWN SECRETS ARE FOR THOSE WHO ADMINISTER IT.
// `start` and `resume` gained `boxSecrets`, set by the coordinator and never by
// the caller, the way `start.archive` is: `yes` when the person the session
// belongs to administers the box (hosts.js administers), so a `fleet-secret`
// request may be answered from the named secrets its operator placed there,
// and `no` otherwise, so it is answered from that person's own vault alone.
// The hub could not decide this: it sees an actor and no role, and only the
// coordinator knows who administers a box. Absent, from an older coordinator,
// is `no` for anybody the fleet started, and a person on the box itself keeps
// what they always had. A host from before it is not handed one (`since:
// 14`) and would serve its own secrets to any session granted the name, so
// the coordinator refuses a `secret` start for somebody who does not
// administer such a box rather than send it. docs/security.md, G12.
//
// v15, 24 Oct 2026: A WHOLE CLAUDE SIGN-IN FOR THE VAULT. `setuptoken` gained
// `kind`, and `login` makes the sign-in `claude auth login` makes in place of
// a setup-token: Remote Control needs it, and the vault keeps it and the
// minter alone renews it, so no box holds a refresh token of its own
// (src/fleet/minter/claude-login.js). A host from before it is not handed
// the parameter (`since: 15`) and makes a setup-token, which comes back as a
// token rather than a sign-in, and the phone says so.
//
// v16, 25 Oct 2026: A RUNNER ON THE IMAGE YOU CHOOSE. `provision` gained
// `image`, one of the GitHub images its platform's workflow lists
// (RUNNER_IMAGES), so a person can ask for a macOS runner with Xcode 27
// rather than whichever image the workflow was pinned to. Absent is the
// workflow's own default, which is the newest. An older host is never handed
// one: dropped, it would start a machine on an image the person did not
// choose, so the coordinator refuses rather than send it, as it does for
// `repo`. docs/runner-central.md, "Choosing the image".
//
// v17, 5 Nov 2026: A VM'S CONSOLE FROM AWAY. A phone that cannot reach a pool
// opens its console through a box holding that person's token for it: `tunnel`
// frames carry one TCP connection the box makes to the pool's address, and the
// phone opens TLS through it, held to the pool's pin, so the box and the
// coordinator carry ciphertext (src/fleet/coordinator/tunnels.js). Frames, not
// a verb, so an older box would drop them and the console would hang: the
// coordinator opens a tunnel only through a box that speaks 17.
//
// v18, 9 Nov 2026: A PAGE THROUGH A MACHINE. A phone's web view whose
// connections leave from one of the person's boxes: `browse` frames carry
// many TCP connections the box makes on one phone socket, to a session's own
// ports, to names the box's owner listed, or to the public web where the
// owner turned it on, and the box decides each one itself
// (src/fleet/host/browse.js). The health frame says what a box opens as
// `browse`. Frames, not a verb, so an older box would drop them and the page
// would hang: the coordinator opens one only through a box that speaks 18,
// and a box older than it sends no `browse`, so no phone offers one there.
// docs/browse.md.
//
// v19, 24 Nov 2026: A SESSION AS A MEMBER. `start` takes `member`: the session
// runs on that member's sign-ins and not the starter's, opens with that
// member's instructions, and records both who it ran as and who started it
// (docs/members.md). The box takes who may start as a member from the list the
// minter signs, and refuses a member start nobody on it signed or delegated.
// An older host is never handed one: `member` dropped, the session would run
// on the starter's own account and say it started, which is the one thing a
// member start must never do, so the coordinator refuses rather than send it.
//
// v20, 24 Nov 2026: A SESSION ON A TASK. `start` takes `taskId`, `taskBranch`
// and `taskRepo`: the session is one member's work on one task of the fleet's
// (docs/tasks.md). The box adds which task and branch this is to the first
// message, and where to write the result; keeps the task's id on the
// session's record; and, when the session comes back to its prompt, reads
// that result and sends it with `session.ready`. An older host is never
// handed one: it would run the session, never say which task it was for and
// never report a result, so the task's lock would end with nothing and the
// task would never come back. The coordinator refuses rather than send it.
//
// v21, 24 Nov 2026: A MEMBER'S ENGINES. `start` takes `memberEngines`: the
// member's engines in the order to try them, cut by the coordinator to the
// ones this box says it runs (docs/engines.md). The box starts the first,
// and at a limit hands the session to the next. An older host runs Claude
// Code and nothing else, so it is sent a member whose list is Claude Code
// alone with no model, exactly as before, and refused any other: dropped,
// the parameter would leave the session on Claude whatever the member says.
//
// v22, 25 Nov 2026: AN ENGINE IS SIGNED IN ON THE MACHINE IT RUNS ON.
// `enginesignin` asks one box to sign Codex or OpenCode in for one member:
// the engine's own device-code sign-in, in a short container with that
// member's engine home mounted, answered with the page to open and the code
// (docs/engines.md, "Signing in on the machine"). Before this a sign-in was
// a file a custodian pasted into the member's vault, which an outside review
// found could not work as built. A new verb, which an older host answers
// `unknown_verb` to; it carries a version all the same, as `xolook` does,
// because the number is how the coordinator knows a box has it, and refuses
// an older one by name, as a machine to update, before anything is sent.
// With it a box's health may say which members are signed in to which
// engine there (`engineSignins`), and a box says when an attempt ends
// (`engine.signin`); the coordinator reads both only from a box that
// speaks 22.
//
// AND WITH 22, A DELEGATION MAY NAME MEMBERS (`members` on a grant,
// intent-signature.js). It came in the same change and was not written down
// here, though it is a wire change like any other: the list is in the bytes
// a phone signs, so a box from before it rebuilds them without the list and
// finds the grant badly signed, for every verb. The coordinator carries a
// grant that names members only to a box that speaks 22, and where such a
// grant is the only one that covers a request an older box would want signed
// it refuses, by name, as a machine to update (core.js, `send`).
//
// v23, 29 Nov 2026: A RUNNER ENDED BEFORE ITS MINUTES RUN OUT. `endrunner`
// asks a permanent box holding the person's GitHub connection to cancel the
// Actions run a runner of theirs is, with that connection, the one that
// dispatched it: the job ending is the runner's disconnect, and the
// disconnect retires the host. Before this nothing could end one early, and a
// machine that turned out to be the wrong one was paid for until its timer
// ran out. Which run is the coordinator's to say, from the runner's
// enrolment (`repo` and `run`, set by the fleet), and only the runner's own
// owner may ask (docs/runner-central.md, "Ending a runner early"). A new verb,
// which an older host answers `unknown_verb` to; it carries a version all the
// same, as `enginesignin` does, so the coordinator refuses an older box by
// name, as a machine to update, before anything is sent.
//
// v24, 1 Dec 2026: HELD-BACK PACKAGES, UPGRADED ONCE A PERSON HAS SEEN WHAT
// THAT TAKES. `upgrade` takes `held`, the id of a plan the box itself
// computed and showed in `updates`: which packages `apt-get upgrade` keeps
// back, and exactly what upgrading them would install, upgrade and remove.
// rpi-7550's phone said "1 package can be upgraded" over a button that could
// never upgrade it, because apt keeps back a package whose new version needs
// another installed or removed, and the button runs the upgrade that keeps
// it back. The box upgrades them only while the plan is still the one the
// person was shown; an id that no longer matches is refused with the plan as
// it is now (docs/intents.md, "upgrade"). An older host is never handed one:
// `held` dropped, it would answer with what is waiting and do nothing, which
// reads as the upgrade having been asked for and quietly not happening, so
// the coordinator refuses rather than send it.
//
// v25, 3 Dec 2026: EVERY PERSON RUNS EVERY ENGINE, ON THEIR OWN SIGN-IN.
// Engines belonged to a member's record, and only whoever files members
// could give anybody Codex or OpenCode; the owner's word is that anybody may
// run any engine they bring a sign-in or a key for (docs/engines.md). Four
// changes, each additive. `start` takes `engines`: a person's own list, in
// the form a member's travels in, for a start that names no member, and
// SIGNED, because it says what the person's own sign-ins run; a start naming
// both is refused. `enginesignin` may leave `member` out, and then signs the
// engine in for whoever signed the request, in their own engine home and on
// their own vault. That is the one param whose `required` changed, and it
// changed toward accepting more: every envelope before 25 carried `member`,
// and it means what it meant. `sandbox.to` gains `engines` and
// `browser-engines`, the images with the engines in them (engines.js
// IMAGE_ENGINES): the image decides what a box can run. And `boxengines`
// reads, or for a box's own admins sets, which engines and API providers the
// box turns off, which narrows what its image carries. A host under 25 would
// drop `engines` and run Claude Code, refuse the new `to` values and an
// absent `member` as `bad_params`, and answer `unknown_verb` to the verb, so
// the coordinator refuses each by name, as a machine to update, before
// anything is sent. With 25 a box's health says what its image can run
// (`enginesImage`), what it turned off (`enginesOff`, `apiProvidersOff`), and
// a person's own sign-ins among `engineSignins`, under `person.` and their
// tag and never their address; the coordinator reads those only from a box
// that speaks 25, and shows a person's entry to that person alone.
//
// v26, 3 Dec 2026: A SESSION MAY START SESSIONS, IF ITS PERSON LET IT
// (docs/session-trees.md). `start` takes `tree`, signed: the id of the tree a
// phone starts a session at the head of, sent with the grant it signs for the
// sessions that one may start (`spawn` on a delegation, intent-signature.js).
// And two the fleet writes on a start it makes for a session's ask and
// removes from anything a caller sent: `treeDepth`, how far below the
// person's own session this one is, and `treeParent`, the session that asked
// for it. `boxengines` takes `spawnEngines`, what a machine's admins set for
// children that land on it, which wins there over the fleet's setting. And a
// box that speaks 26 may ask the fleet on a session's behalf, in a
// `sessionask` frame answered by `sessionanswer`, and says in its health
// whether its sessions can start others (`startsSessions`), what its admins
// set (`spawnEngines`), and each session's place in its tree. All additive.
// A host under 26 would drop `tree` and start a session that can
// start nothing, drop `spawnEngines` and answer ok having changed nothing,
// and rebuild a spawn grant without `spawn` and find it badly signed; so the
// coordinator starts no tree on one, places no child there, and refuses the
// setting by name, before anything is sent.
//
// v27, 10 Dec 2026: THE FLEET IN EVERY SIGNATURE (CONTRACT-T §15.10). One
// coordinator may hold several fleets, each with boxes of its own, and a box
// called `pi` may be in two of them: a signature made for `pi` in one fleet
// held at `pi` in the other, because nothing in the bytes said which. So a
// device that knows its fleet's id (`fleet` on GET /api/me) signs it too, in
// intents and in delegations (`fleet` on a grant), and says so beside the
// signature (`fleet` on POST /api/intent); without one the bytes are exactly
// what they were (intent-signature.js). A config frame tells a box the id of
// the fleet it is in (`fleet`, config-frame.js), so it can check against it.
// A box under 27 rebuilds a signature without the fleet and finds it badly
// signed, so the coordinator never sends it one made with the fleet, never
// carries it a grant that names one, and never tells it the id. No verb or
// parameter changes.
//
// v28, 12 Dec 2026: A FLEET MAY MOVE, AND ITS MACHINES WITH IT (CONTRACT-T §5,
// docs/tenancy.md). A fleet that was served at one address and is now served
// at another tells each box to follow with `relocate`, whose one parameter,
// `move`, the coordinator writes: the new address, signed by the minter's
// signing key, which every box already pins (relocate.js). A box checks that
// signature, the fleet, the window and both addresses, asks the new address
// for the same minter key, and goes; if it cannot connect there within ten
// minutes it comes back. A new verb with a required parameter, so a box under
// 28 is never sent it (buildIntent refuses) and the coordinator says, by
// name, what to change on the machine instead.
//
// v29, 12 Dec 2026: A FLEET MAY BE DELETED, AND ITS MACHINES TOLD (CONTRACT-T
// §6, docs/tenancy.md "When a fleet is deleted"). A fleet of its own on a
// coordinator that holds several is deleted seven days after its operator
// schedules it, unless an admin cancels. Before its object forgets everything,
// it sends `forgetfleet` to every machine still connected, naming the fleet's
// id in `fleet`. A box takes it only for the fleet it pinned, writes down that
// its fleet was deleted, and stops dialling more than once a day; its sessions
// and files stay. Sent by the coordinator and nobody else, like
// `forgetperson`. A new verb with a required parameter, so a box under 29 is
// never sent it (buildIntent refuses) and simply finds its fleet gone.
// Also at 29, and not a verb: the grant an admin signs to let the operator
// look at, or fix, this fleet for a while (operator-grant.js). The phone
// signs it and the coordinator keeps it; no box ever sees one.
//
// v30, 15 Dec 2026: WHICH SITES A MACHINE'S SESSIONS REACHED (docs/egress.md,
// "What is recorded"). A box whose sessions go through its proxy, limited
// (`allowlist`) or watched (`observe`, built at 30), writes down each site a
// person's sessions asked for, and reports it in health as `egressSeen`
// (egress.js seenShape). A hostname is metadata a session can leak a secret
// through, so the box sends it only to a coordinator that has shown it speaks
// 30, which shows each person their own sessions' sites and nobody else's
// but to whoever administers the box, keeps it in memory only, and leaves it
// out of the operator's view; and the coordinator keeps it only from a box
// that speaks 30. No verb or parameter changes.
//
// v31, 15 Dec 2026: A SITE ALLOWED FROM A PHONE (docs/egress.md, "Allowing a
// site from the phone"). `egressallow` puts one site on, or takes it off, the
// lists a box's proxies read: for the asking person's own sessions there
// (`scope: me`), or for everybody's (`machine`), over HTTPS or plain HTTP. It
// widens a sandbox, so a box takes it only signed by the person asking, on
// their phone, for that one request: never under a delegation, which no
// grant may name it in, and never on the coordinator's word, even where the
// box takes other work unsigned. The box applies it by having each affected
// proxy read its lists again, so running sessions reach the site within
// seconds and keep their tunnels. Health gains `egressAllowed`, what is
// allowed that way (egress.js allowedShape), shown as `egressSeen` is. A new
// verb with required parameters, so a box under 31 is never sent it
// (buildIntent refuses) and the coordinator says to update it.
//
// v32, 15 Dec 2026: A LASTING MACHINE (docs/hypervisors.md, "A lasting
// machine"). `lasting` makes a VM on the person's own Proxmox VE cluster or
// Xen Orchestra pool, with nested virtualization on, that joins the fleet as
// an ordinary box with a join token the coordinator mints for its name
// (`token`, written by the coordinator and never signed), and stays until it
// is removed; or removes one, with its disk. It spends the hypervisor owner's
// CPU, memory and disk for as long as it lives, so a box takes it only signed
// by that person, on their phone, for that one request: never under a
// delegation, never through MCP, never on the coordinator's word. Health
// gains `xo[].lasting` (the lasting machines a box saw), `xo[].diskResize`,
// and per image `nested`, `nestedWhy`, `nestedNode`, `nestedVendor` and
// `disk`; and `platform` gains `kvm` and `kvmWhy`, whether the box itself
// can run microVMs as it measured from inside (src/core/kvm.js). A new verb
// with required parameters, so a box under 32 is never sent it and the
// coordinator says to update it.
//
// v33, 15 Dec 2026: THE MACHINE'S OWN NETWORK, REFUSED UNLESS ITS ADMIN SAYS
// (docs/egress.md, "The machine's own network"). 32 is the lasting machine's
// (docs/hypervisors.md), a round of its own merged beside this one. A box on
// 33 refuses a proxied connection to an address on its own network (the
// private ranges, carrier-grade NAT, IPv6's unique local addresses) after
// the name is looked up, with the check that holds against DNS rebinding, so
// a site allowed from a phone whose name answers the person's router reaches
// nothing. `egresslan { to: on|off }` is the one switch a machine has for it,
// "Sessions may reach this network": taken only signed by whoever
// administers the box, on their phone for that one request, never under a
// delegation (NEVER_DELEGATED_VERBS) and never through MCP (APP_ONLY), and
// on a box that pins its admins only from one of them. Health gains
// `egressLan`, the switch (egress.js lanShape); a refusal for it says `lan`
// (SEEN_WHY), and `session.egress-blocked` gains `siteWhy: lan` beside the
// site. A new verb with a required parameter, so a box under 33 is never
// sent it (buildIntent refuses) and the coordinator says to update it.
//
// v34, 19 Dec 2026: A MESSAGE TYPED INTO A RUNNING SESSION (docs/task-at-start.md).
// From v3 this protocol carried no words into a session that was already
// running, and v7's `task` opened one door only, the first message. The
// owner asked for the second on this date: "Today there's no way to give a
// running session new instructions. fleet_start takes one task, and answer
// only picks a numbered option. Add a fleet_send verb (and matching MCP tool)
// that types a text message into a running session's prompt, as if a person
// typed it." `send { name, text, interrupt? }` is that verb. Its limits are
// what make it something other than the `reply { text }` this file refused
// (see `answer`): only the session's own person may send, or a connection
// they allowed to under a grant that carries `send` and nothing else
// (MCP_OWN_GRANT_VERBS), never an admin by role; the box checks whose the
// session is against its own record, whatever the coordinator said; the
// words are held to letters and line breaks here (`typed`, messageProblem)
// and to what the session's engine reads as words by the hub; and they are
// typed only at a resting prompt, never into a question or a permission
// dialog. A session that is working is not interrupted unless `interrupt`
// says so: the message waits in the hub's memory and is typed when the
// session next comes back to its prompt. A new verb with required
// parameters, so a box under 34 is never sent it (buildIntent refuses) and
// the coordinator says, by name, to update it. `answer` stays an ordinal.
//
// v35, 20 Dec 2026: CHECKPOINT COMMITS (docs/checkpoints.md). Asked for as:
// "Add an optional checkpoint setting on start (e.g. checkpoint: { every:
// 15m, branch: "cloud-work" }). The host commits any changes in the
// session's git workdir as a WIP commit and pushes that branch on that
// interval, separately from the archive snapshot. Never push to main or the
// default branch." `start` gains three parameters, all optional, all SIGNED
// (none is `setBy: 'fleet'`): `checkpointBranch`, which turns it on and is
// held to a name that is not `main`, `master`, `HEAD` or `gh-pages` by its
// pattern (checkpoint.js, CHECKPOINT_BRANCH_RE); `checkpointEvery`, whole
// minutes between 5 and 240, so there is one spelling to sign; and
// `checkpointPublic`, `yes` or `no`, the person's own leave for a public
// repository, without which a box refuses one when the push would be made.
// The repository's default branch is not a name a pattern can know: the box
// asks GitHub for it before every push and refuses it, and refuses a default
// it could not read. NEVER DROPPED: a box under 35 would be sent the start
// without them (buildIntent leaves out what is newer than the box), start
// the session, and never push, with the reply saying it started; and the
// bytes the person signed would no longer be the ones the box rebuilds. So
// the coordinator refuses such a start by name (#cannotCarry). Health gains
// `checkpoints` and `checkpointsWhy`, whether the box can take one at all
// (a Windows runner is given no repository tokens); a session's list entry
// gains what its checkpoints are doing (checkpoint.js, checkpointSession);
// and a box sends `session.checkpoint-failed { name, why }`, a code and
// never a sentence, when one stops being pushed.
//
// v36, 20 Dec 2026: WHICH MESSAGE IT WAS (docs/mcp.md, "MCP tasks"). Asked
// for as: "How to send a notification to the mcp caller when its requested
// action was completed?", with a queued `send` as the first example. The
// hub has always numbered each message (core/messages.js), and its three
// events were keyed by that number, but neither the reply to `send` nor the
// event the watcher forwards carried it, so nothing could tell a message
// that waited from any other message to the same session. From 36 both
// carry `messageId`: the hub's own id for the message, opaque, unique on
// that hub, and never its words. The coordinator believes it only from a box
// that speaks 36, held to the shape of an id (mcp-tasks.js MESSAGE_ID_RE),
// and an MCP client that declared MCP tasks is told when that message is
// typed or dropped. No parameter is added and none changes: a box under 36
// is sent exactly what it was, answers without an id, and its queued
// messages are answered as they always were, with no MCP task. Nothing to
// negotiate and nothing to refuse.
/** @type {number} */
export const PROTOCOL_VERSION = 36;

/** The first protocol whose boxes say which message a `send` reply and its events are about (`messageId`). */
export const MESSAGE_ID_PROTOCOL = 36;

/** The first protocol whose boxes take `send`, a message typed into a running session. */
export const SEND_PROTOCOL = 34;

/** The first protocol whose boxes check a signature or a grant made for their fleet, and are told it. */
export const FLEET_PROTOCOL = 27;

/** The first protocol whose boxes take `relocate`, a move to their fleet's new address (relocate.js). */
export const RELOCATE_PROTOCOL = 28;

/** The first protocol whose boxes take `forgetfleet`, told their fleet was deleted. */
export const FORGET_FLEET_PROTOCOL = 29;

/**
 * The GitHub images each runner platform may run on, newest first, and the
 * first is the default. The SAME LISTS as the `image` choice in each workflow
 * of Fleetwright-Runners-Template: the value becomes the job's `runs-on`, so
 * it is a list here, a choice there, and never an open string that could name
 * a self-hosted machine. The newest goes first when GitHub ships one.
 */
export const RUNNER_IMAGES = Object.freeze({
  // The -xlarge pair is the same image on GitHub's larger arm64 runner, 5
  // cores and 14 GB against 3 and 7, billed per minute: a standard runner
  // building once and booting a simulator reached a load of 633 and a
  // gigabyte of swap, and the fleet lost sight of it for six minutes.
  macos: Object.freeze(['xcode-27', 'xcode-27-xlarge', 'macos-26', 'macos-26-xlarge', 'macos-15']),
  linux: Object.freeze(['ubuntu-26.04', 'ubuntu-24.04']),
  android: Object.freeze(['ubuntu-26.04', 'ubuntu-24.04']),
  windows: Object.freeze(['windows-2025', 'windows-2022']),
});

/**
 * Whether an image is one of GitHub's larger runners, which are billed per
 * minute to the repository's owner on every plan, public repositories
 * included. GitHub names them by their suffix, and RUNNER_IMAGES lists only
 * those it names that way.
 *
 * @param {unknown} image
 */
export function isLargerRunnerImage(image) {
  return /-x?large$/.test(String(image ?? ''));
}

/**
 * Why `image` cannot go with `platform`, or null when it can (or is absent).
 * The protocol checks each value alone; this is the pair.
 *
 * @param {unknown} platform @param {unknown} image
 * @returns {string|null}
 */
export function runnerImageProblem(platform, image) {
  if (image === undefined || image === null || image === '') return null;
  const listed = Object.hasOwn(RUNNER_IMAGES, String(platform))
    ? RUNNER_IMAGES[/** @type {keyof typeof RUNNER_IMAGES} */ (String(platform))]
    : null;
  if (!listed) return `A ${String(platform).slice(0, 20)} machine has no image to choose.`;
  if (listed.includes(String(image))) return null;
  return `${String(image).slice(0, 40)} is not an image a ${platform} runner can use. It can use ${listed.join(', ')}; the first is the default.`;
}

/** For byte bounds: present in every runtime this module loads in, unlike Node's Buffer. */
const UTF8 = new TextEncoder();

/**
 * A byte bound as a refusal says it: "256KB" where it is a whole number of
 * them, and otherwise the bytes themselves, "8,000 bytes". It was always KB,
 * rounded, so a message one byte over its 8,000 was told it was larger than
 * "8KB", which is 8,192, and a 64-byte list larger than "0KB". Every bound
 * here is counted in UTF-8 bytes, and the phones say so in the same words
 * (SendWords: "more than 8,000 bytes").
 *
 * @param {number} max
 */
function bytesSaid(max) {
  if (max >= 1024 && max % 1024 === 0) return `${max / 1024}KB`;
  return `${String(max).replace(/\B(?=(\d{3})+(?!\d))/g, ',')} bytes`;
}

// THE FLOOR: the oldest protocol this host's code still reads correctly, and the
// change that stops a routine feature bump stranding a host. See
// docs/protocol-negotiation.md for the argument in full.
//
// `validateIntent` accepts any version in `[PROTOCOL_MIN, PROTOCOL_VERSION]`
// rather than the single point `PROTOCOL_VERSION`, because a version bump may
// only ADD a verb or a param and may never remove one or change what an existing
// one means (the append-only invariant, enforced by test/protocol-appendonly.test.js).
// So an envelope one or more versions old is a strict SUBSET of a current one,
// and reading it under this code is sound by construction — the coordinator
// speaks each host its own highest understood version (see buildIntent) and omits
// any param newer than it, so an old host keeps working and simply does not get
// the newest capability until it updates.
//
// WHY 2, NOT 3. This protocol has only ever ADDED: v2 added the credential verbs
// (`link`/`unlink`/`connect`/`renew`), v3 added `start.profile` and the
// `profiles` verb. So a v2 envelope is a strict SUBSET of a v3 one and reading it
// under this code is sound — the floor is honestly 2. Setting it there rather
// than at 3 is what makes negotiation LIVE rather than dormant: a v2 host is
// spoken v2 and keeps working today, instead of waiting for the next bump to
// benefit, and it is the difference between machinery that is exercised and
// machinery that is only asserted. (v1 is left below the floor: the v1→v2 change
// is further back than this paragraph will vouch for as purely additive, and a
// v1 box is the rescue `update`'s job.)
//
// Routine feature bumps raise PROTOCOL_VERSION and leave this alone — seamless.
// RAISING this (dropping support for an old version) is still a flag day for
// anything below it, but it is rare, deliberate, and done to delete
// compatibility code rather than to ship a feature; a box below the floor is
// exactly what the rescue `update` below still covers.
/** @type {number} */
export const PROTOCOL_MIN = 2;

// THE ONE ENVELOPE A DRIFTED BOX STILL ACCEPTS, and the reason it is exactly
// one.
//
// The version check above runs before the verb is read, so a host on the wrong
// number refuses everything — INCLUDING the command that would fix it. That is
// finding D2 (#323): the fault the fleet could explain and not repair, on a box
// that is otherwise up, connected, and reporting health. Somebody has to walk
// to the machine.
//
// The way out is not a second door into the protocol. It is noticing that for
// ONE verb the version field carries no information: `update` has taken exactly
// one parameter, `restart`, since it shipped, and its meaning — pull this box's
// code, optionally restart it — cannot change without ceasing to be the verb
// that repairs a box. An envelope whose shape is identical at every version has
// nothing to disagree about, so the number is not consulted.
//
// FROZEN, and this is the load-bearing half. `update` may gain a parameter
// later; a RESCUE `update` may not, because the whole guarantee is that an
// envelope built today is understood by a host built at any version. So the
// rescue path validates against this list and not against VERBS.update — a
// parameter added later is refused on this path, loudly, rather than silently
// meaning something else on a box five versions behind.
//
// What this does NOT do is make every fleet self-healing retroactively. A host
// running code from before this paragraph still checks the number, so the
// coordinator also speaks that host's version at it (see `buildIntent`); that
// half fixes the boxes already out there and this half fixes the next window,
// including the one the upgrade order above deliberately opens.
export const RESCUE_VERB = 'update';

/** The parameters a rescue `update` may carry. Frozen — see above. */
export const RESCUE_PARAMS = Object.freeze(['restart']);

/**
 * Is this envelope the frozen rescue shape, whatever version it claims?
 *
 * Deliberately strict about the params: a rescue envelope carrying anything
 * beyond `restart` is NOT the frozen shape, so it goes back through the
 * ordinary version check and is refused there. Being generous here would make
 * the freeze a comment rather than a rule.
 *
 * @param {Record<string, unknown>} env
 */
function isRescue(env) {
  if (env.verb !== RESCUE_VERB) return false;
  if (!Number.isInteger(env.v)) return false;
  const params = env.params === undefined ? {} : env.params;
  if (!params || typeof params !== 'object' || Array.isArray(params)) return false;
  return Object.keys(params).every((k) => RESCUE_PARAMS.includes(k));
}

/**
 * Session names, matching fleetwright's charset (`src/core/names.js`).
 *
 * The leading character MUST be alphanumeric, and that is load-bearing rather
 * than cosmetic. fleetwright's command parser treats any whitespace-separated
 * token beginning with `--` as a flag, so a session named `--dangerous` would
 * turn `/stop --dangerous` into a flag with no argument. Anchoring the first
 * character is what makes "a name can never become a flag" true by
 * construction instead of by careful quoting downstream.
 */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

// Text a PERSON wrote is cleaned by src/core/text.js, which fleetwright's HTTP
// API also uses. Two doors into the same storage validating separately is the
// shape of a bug this project has already paid for once.

/** Idempotency keys. Opaque to us — a uuid, a ULID, whatever the coordinator
 * mints — but bounded and charset-checked, because it is used as a map key and
 * echoed back in replies. */
const ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;

/** Actor ids. What the coordinator sends is the verified email address of the
 * credential that asked (worker.js, `client?.email`); the sidecar adds the
 * `fleet:` prefix only when it hands it to the hub. Older ids such as
 * "telegram:12345", from before the adapter was archived, still pass, because
 * records on real boxes carry them. The email is what makes `+`
 * load-bearing: plus-addressing is ordinary
 * (eli+fleet@thetech.network) and without it every intent from that person's
 * phone was refused as a bad envelope. The set stays a deliberate allowlist
 * rather than "anything", because this ends up in a state file and in logs. */
const ACTOR_RE = /^[A-Za-z0-9._:@+-]{1,128}$/;

/** An address a box pins as an admin (`pinadmin`, src/fleet/host/pinned-admins.js).
 * Narrower than an actor: a pin is a fleet address, never `telegram:12345`,
 * because the minter files signing keys under addresses and an admin is
 * checked by the key that signed. Exported so the box's own command line and
 * env setting refuse what the wire would. */
export const PIN_EMAIL_RE = /^[A-Za-z0-9._+-]{1,64}@[A-Za-z0-9.-]{1,63}$/;

/** What a box that pins its admins will not take from anybody while it is stranded. */
const PIN_GUARDED = 'update, upgrade or reboot it, change its release channel or session image, or restore somebody else’s work on it';

/**
 * What a person is told when a box that pins its admins takes those verbs from
 * nobody (src/fleet/host/pinned-admins.js, pinReport), keyed by why.
 *
 * FIXED HERE, AND NOT THE BOX'S OWN WORDS. The coordinator shows these to
 * everybody who sees the box, members who are not shown the addresses
 * included, so a box's health carries a code and the coordinator says the
 * sentence (core.js adminsSeenBy): a box cannot put an address, or anything
 * else, in front of every viewer through this field. None of them names
 * anybody.
 *
 *  - `left`: every admin pinned there left the fleet (forgetperson).
 *  - `unlisted`: none of them has a key the minter lists, so none can sign: a
 *    mistyped address, or somebody who never signed in on a phone.
 *  - `unchecked`: the box holds no key list it may check with (intent-keys.js
 *    check): it has no key of its own to fetch one with, it has
 *    not fetched one yet, or the one it holds is older than it takes. Either
 *    way it can check nobody's signature, a person's own restore included.
 *  - `unreadable`: the record itself cannot be read.
 */
export const PIN_SENTENCES = Object.freeze({
  left: `Every admin pinned on this machine has left the fleet, so nobody can ${PIN_GUARDED}. A new admin is pinned on the machine itself: fleetwright-sidecar pin-admin with their address.`,
  unlisted: `None of the admins pinned on this machine has a signing key the fleet lists, so nobody can ${PIN_GUARDED}. On the machine, fleetwright-sidecar admins shows who is pinned, and pin-admin pins somebody who can sign.`,
  unchecked: `This machine pins its admins but holds no current list of the fleet’s signing keys, so it can check nobody’s signature and nobody can ${PIN_GUARDED}. A connected machine with a key of its own fetches the list every ten minutes; on the machine, fleetwright-sidecar reset-admins takes the fleet’s word instead.`,
  unreadable: `The record of who is pinned on this machine cannot be read, so nobody can ${PIN_GUARDED}. On the machine, fleetwright-sidecar admins says what is wrong with it.`,
});

/**
 * @typedef {object} ParamSpec
 * @property {'name'|'enum'|'int'|'text'|'secret'|'raw'} type
 * @property {boolean} required
 * @property {string[]} [values]  for 'enum'
 * @property {number} [min]       for 'int'
 * @property {number} [max]       for 'int', the character limit for 'text', and
 *   the BYTE limit for 'raw' — a file is measured in bytes, not characters
 * @property {string} [shapeName] how a refusal names `pattern`, e.g. "owner/repo"
 * @property {RegExp} [pattern]   for 'text': the WHOLE value must match, after
 *   cleaning. For a value that becomes part of a URL or a command line and has
 *   exactly one correct shape — an `owner/repo` — so a malformed one is refused
 *   by whichever end reads it first rather than only by the host that uses it.
 *   For 'raw', the same, on the value as it came: a list that may be empty
 * @property {string} [describe]  the parameter's own words, carried into the
 *   generated MCP schema. Without it a caller sees a type and a bound and has
 *   to guess the meaning, which is how `brief` came to be read as the task.
 * @property {number} [since]  the PROTOCOL_VERSION that introduced this param.
 *   Absent means "from the beginning". `buildIntent` omits a param whose `since`
 *   is newer than the version it is speaking to a host, so an older host keeps
 *   working without the new capability. Append-only: once set it may never
 *   change, and no param may ever be removed — test/protocol-appendonly.test.js
 *   holds the line, because that invariant is what makes the version RANGE sound
 *   (an old envelope stays a strict subset of a new one). See PROTOCOL_MIN.
 * @property {'fleet'} [setBy]  written by the coordinator after the caller
 *   asked, replacing anything sent, and so left out of what a device signs
 *   (intent-signature.js, docs/signed-intents.md)
 * @property {boolean} [typed]  for 'raw': the value is TYPED INTO A TERMINAL
 *   as a person's words (`send.text`, protocol 34), so it is held to letters
 *   and line breaks by the one check the hub's own door runs too
 *   (src/core/text.js messageProblem). Never rewritten: what a phone signs is
 *   what a box checks, so a value that fails is refused and not cleaned.
 */

/**
 * @typedef {object} VerbSpec
 * @property {Record<string, ParamSpec>} params
 * @property {boolean} mutating   changes host state → needs an idempotency key honoured
 * @property {string} summary
 */

/** `owner/repo`, the only thing a runner repository can be.
 *
 * GitHub's own rules, not merely its alphabet. An owner is letters, digits and
 * hyphens and starts with a letter or digit; a repository is letters, digits,
 * `.`, `_` and `-`, and is never `.` or `..`. The looser `[A-Za-z0-9._-]` on
 * both sides admitted `../x`, which is a path segment rather than a name the
 * moment it is put into `https://api.github.com/repos/…`. */
export const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

/**
 * A runner's host id, as the coordinator derives it at enrolment and `status`
 * names it: `gha-`, the repository with every run of anything but letters and
 * digits made one hyphen, the Actions run id and the attempt (fleet-do.js,
 * `/api/enroll/actions`). Its shape and nothing more: whether one is a runner
 * that exists, and whose, is the coordinator's enrolment to say.
 */
export const RUNNER_HOST_RE = /^gha-[A-Za-z0-9-]{1,150}-\d{1,20}-\d{1,4}$/;

/**
 * What a linked repository is FOR. One word on each link, because the three
 * want different things and a single "linked repo" field meaning all of them
 * is how somebody bootstraps a private thing onto a public scratch repository
 * because "scratch" sounded temporary (#346):
 *
 *   archive    PRIVATE. Where a session is pushed, on a branch of its own,
 *              before its container or its machine goes
 *   runners    PUBLIC. Where temporary machines are started from — free
 *              Actions minutes are a public repository's — and a launcher
 *              only: it is world-readable, logs included
 *   templates  EITHER. Skills, presets, configs and workflows a session may
 *              read when asked to. Nothing in it is run or typed into a
 *              session by itself
 *
 * Append only, like the verb table: an app that has never heard of a role
 * shows the repository and not the role's sentences.
 */
export const LINK_ROLES = Object.freeze(['archive', 'runners', 'templates']);

/** A compact JWT: three base64url segments. What a GitHub Actions job token is. */
export const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/**
 * THE FIXED VERB SET.
 *
 * Adding a verb is a deliberate act with a version bump, not a convenience. Two
 * exclusions are deliberate and worth stating outright, because both look like
 * oversights:
 *
 *  - **`connect` / `link` / `unlink`, which used to be "no `login`/`code`".**
 *    The old note said a compromised coordinator could point a box at an
 *    attacker's Claude account. Two things changed. The reasoning was written
 *    for a SHARED account and does not hold for a guest, who brings their own
 *    credential and has no shell on the box — for them "just SSH in" is the
 *    feature missing, not a smaller inconvenience.
 *
 *    THE SECOND HALF OF THIS ONCE READ "the aiming is now impossible by
 *    construction", AND THAT WAS WRONG. Removing every email/account/user/owner
 *    PARAMETER is real and worth keeping — it stops any ordinary caller aiming
 *    a link at somebody else. It does nothing against the adversary this whole
 *    module is designed for. `scope: me` resolves against the ACTOR STRING, and
 *    the actor string is put on the wire by the coordinator; the host does not
 *    verify it, it strips a `fleet:` prefix (src/core/accounts.js). Against a
 *    compromised coordinator the aiming simply moved from a parameter we
 *    refused to a field we trust. docs/trust.md has always said so plainly —
 *    "coordinator → host: trusted absolutely" — and this comment contradicted
 *    it. See docs/security.md SEC-ID-3.
 *
 *    And the page half is bounded less tightly than it claimed: a compromised
 *    coordinator can show a person a different authorization page, which `start`
 *    also allows. But `link` and `renew` WRITE a credential, and no amount of
 *    `start` does that — see the blast-radius note at the top of this file.
 *
 *  - **No path parameter anywhere.** fleetwright's `/new <name> <path>` takes any
 *    path with no validation (a known gap, §1), and a sandboxed session's
 *    working directory is a fixed `/work` mount anyway (§2). Leaving the
 *    parameter out entirely removes the question rather than answering it — the
 *    coordinator has no way to express "start a session in /etc", so no
 *    validator on the host has to be correct about it.
 *
 * @type {Readonly<Record<string, VerbSpec>>}
 */
export const VERBS = Object.freeze({
  list: {
    params: {},
    mutating: false,
    summary:
      'Every session in the fleet, grouped by the host holding it. This is a list of SESSIONS — for the ' +
      'machines themselves and whether they are usable, ask `status` with no name.',
  },
  status: {
    params: { name: { type: 'name', required: false } },
    mutating: false,
    summary:
      'With no name: every host, and whether each is usable — this is how you find out what machines exist. ' +
      'With a name: that session in detail.',
  },
  peek: {
    params: {
      name: { type: 'name', required: true },
      lines: { type: 'int', required: false, min: 1, max: 500 },
    },
    mutating: false,
    summary: "Read the last lines of a session's pane.",
  },
  health: {
    params: {},
    mutating: false,
    summary:
      'Capacity and load for one host: how many sessions are running, how many free, load average, and ' +
      'whether Claude is logged in. Ask `status` with no name for the fleet-wide picture.',
  },
  start: {
    params: {
      name: { type: 'name', required: false },
      mode: { type: 'enum', required: false, values: ['safe', 'dangerous'] },
      // What it is about, for people. The NAME is the identity and never
      // changes; the title is a label and can. Separating them is what makes
      // renaming safe, and a rename that cannot break anything is what stops
      // somebody hesitating over the first one. See docs/naming.md.
      title: {
        type: 'text',
        required: false,
        max: TITLE_MAX,
        describe: 'A label for people reading a list later. Not instructions.',
      },
      // A sentence or two of context, so that opening a list in a week is
      // recognition rather than recall. Not passed to the model and not run.
      //
      // SAID IN THE SCHEMA NOW, not only here. An agent that reads `brief` as
      // "the task" starts a session, waits for a result, and gets a REPL at an
      // empty prompt with nothing having failed anywhere — the worst shape a
      // parameter can have, because silence looks like success.
      brief: {
        type: 'text',
        required: false,
        max: BRIEF_MAX,
        describe:
          'A note for whoever opens this session later. NOT the task: it is stored, never typed into the ' +
          'session and never given to the model. To give a session work, send a `task` or name a `profile`.',
      },
      // THE WORDS THEMSELVES, which this protocol refused to carry from v3 to
      // v6 (see PROTOCOL_VERSION). `raw` rather than `text`: a task is often
      // several lines — steps, a path, a command to run — and cleanText would
      // join them into one. Bounded like a profile file (profiles.js
      // CONTENT_MAX), because it is typed into the session as its first
      // message. Either this or a profile, never both: two first messages is
      // one too many, and the host refuses the pair.
      task: {
        type: 'raw',
        required: false,
        max: TASK_MAX,
        since: 7,
        describe:
          'What the session should do, as its first message — "build the macOS app in ./app, run its tests, and ' +
          'say what failed". The session starts working on it instead of idle. Either this or a `profile`.',
      },
      // A TASK BY NAME: a file on that host whose content becomes the first
      // message. From v3 to v6 this was the only way to give a session work,
      // under docs/wanted.md's rule that the coordinator may NAME a profile and
      // never CARRY one; v7's `task` above dropped that rule at the owner's
      // decision, and a profile stays for the work a box's owner wants written
      // down once and reviewed — `git diff profiles/` still answers "what are
      // these boxes told to do" for that part.
      //
      // `name` and not `enum`, because the values are files on a host and this
      // table cannot know them. The HOST refuses an unknown one and lists what
      // it has, which is the same shape the tag refusal already uses well.
      profile: {
        type: 'name',
        required: false,
        since: 3, // added in the v3 bump — omitted when speaking v<3 to a host
        describe:
          'A task profile ON THAT HOST, by name — its content becomes the session\'s first message, so the ' +
          'session comes up working instead of idle. Ask `profiles` for the list. Without one or a `task` the ' +
          'session starts idle, until a `send` or a person gives it something to do.',
      },
      // A SECRET BY REFERENCE, WHICH IS THE WHOLE POINT: A NAME, NEVER A VALUE.
      //
      // trust.md's step 2. The coordinator NAMES a secret the host already holds
      // — `--secret github-deploy` — and learns nothing but that name. The host
      // resolves it locally from its own store, and the session fetches the
      // value at runtime over the hook socket (the credential broker), so the
      // value is never seeded into the container, never in an environment
      // variable, and a rotation reaches a session that is already running. See
      // docs/trust.md and docs/credential-broker.md.
      //
      // `name` and not `secret`, and the type is the argument: what crosses this
      // protocol is the reference, and a value-typed param would invite carrying
      // the value, which is the one thing this must never do — the same reason
      // `profile` is a name. The HOST refuses a name it does not hold and lists
      // what it has, the shape the profile and tag refusals already use.
      secret: {
        type: 'name',
        required: false,
        since: 4, // added in the v4 bump — omitted when speaking v<4 to a host
        describe:
          'A secret ON THAT HOST, by name — the session may fetch its value at runtime from the credential ' +
          'broker, and the value never crosses this protocol nor enters the container\'s environment. The ' +
          'host refuses a name it does not hold.',
      },
      // WHERE THIS SESSION IS PUSHED BEFORE IT GOES: the starter's own private
      // archive repository, as they linked it. SET BY THE COORDINATOR, from
      // the link of the person starting the session, and removed from anything
      // a caller sent — the same rule `provision.repo` follows, and for the
      // same reason: a field anybody could fill is the coordinator choosing
      // where somebody's work is written. The MCP tool lists it, as it lists
      // `provision.repo`, because every parameter is reachable from some tool
      // (test/mcp.test.js); its description says a caller's value is replaced.
      //
      // What a compromised coordinator could do with it is bounded twice. The
      // push is made with the STARTER's own GitHub credential, so it can only
      // land somewhere they could already push; and the host asks GitHub that
      // the repository is private immediately before it pushes, and refuses a
      // public one whatever it was told, so a session's work cannot be aimed
      // at a world-readable repository from here.
      archive: {
        type: 'text',
        required: false,
        max: 161,
        pattern: REPO_RE,
        shapeName: 'owner/repo',
        since: 11,
        setBy: 'fleet',
        describe:
          'Set by the fleet from your linked archive repository; anything sent here is replaced. Where this ' +
          'session is pushed, on a branch of its own, before it stops.',
      },
      // WHETHER THE BOX'S OWN NAMED SECRETS MAY ANSWER THIS SESSION, as well
      // as its owner's vault. SET BY THE COORDINATOR, `yes` only when the
      // starter administers the box (hosts.js administers), and removed from
      // anything a caller sent, like `archive` above: a box's secrets are put
      // there by its operator, and `start { secret }` naming one is a grant
      // any member could otherwise make themselves on an operator's box. An
      // enum and not a boolean because the protocol has none, and `update`'s
      // `restart` already spells a yes or no this way.
      boxSecrets: {
        type: 'enum',
        required: false,
        values: ['yes', 'no'],
        since: 14,
        setBy: 'fleet',
        describe:
          'Set by the fleet from whether you administer the machine; anything sent here is replaced. Whether ' +
          'a `secret` may be answered from the ones its operator keeps on it, or only from your own vault.',
      },
      // WHO THE SESSION RUNS AS (v19, docs/members.md). SIGNED, like the task:
      // a session on a member's sign-ins is started by somebody the minter
      // lists for that member, and the box checks the signature against that
      // list, so this is the person's word and never the coordinator's.
      member: {
        type: 'text',
        required: false,
        max: 40,
        pattern: MEMBER_ID_RE,
        shapeName: 'a member’s id',
        since: 19,
        describe:
          'Start the session as this member of the organization, by id (fleet_members lists them). It runs on ' +
          'that member’s own sign-ins, never yours, opens with the member’s instructions and then your task, and ' +
          'goes to a machine carrying the member’s tag when you name none. You must be that person, or one of ' +
          'the member’s custodians. A request you do not sign yourself, as from an MCP client, also needs the ' +
          'grant it is sent under to name this member: that grant is made on your phone, under You \u2192 ' +
          'Delegations, where the members it may start as are picked.',
      },
      // WHAT THE COORDINATOR KNOWS ABOUT THAT MEMBER, written by it and never
      // by a caller, so left out of what a device signs: the name and role a
      // session records, and the instructions its first message opens with.
      // The box composes that message and holds it to the cap a task has.
      memberName: {
        type: 'text', required: false, max: 80, since: 19, setBy: 'fleet',
        describe: 'Set by the fleet from the member’s record; anything sent here is replaced.',
      },
      memberRole: {
        type: 'text', required: false, max: 60, since: 19, setBy: 'fleet',
        describe: 'Set by the fleet from the member’s record; anything sent here is replaced.',
      },
      memberBrief: {
        type: 'raw', required: false, max: MAX_INSTRUCTIONS, since: 19, setBy: 'fleet',
        describe: 'Set by the fleet from the member’s instructions; anything sent here is replaced.',
      },
      // WHAT RUNS IT (v21, docs/engines.md): the member's engines, in order,
      // less the ones this box does not run. The coordinator's record, like
      // the instructions, and it chooses no account: every engine runs on
      // the member's own vault item of its kind and on nothing else.
      memberEngines: {
        type: 'text', required: false, max: 300, pattern: ENGINES_PARAM_RE, since: 21, setBy: 'fleet',
        shapeName: 'engines, in order, like claude-code,codex=gpt-5.1-codex',
        describe: 'Set by the fleet from the member’s engines and what the machine runs; anything sent here is replaced.',
      },
      // A PERSON'S OWN ENGINES (v25, docs/engines.md): the list for a start
      // that names no member, in the form `memberEngines` travels in.
      // SIGNED, and never the fleet's to write or cut: it says what the
      // person's own sign-ins run, and the box runs it on their own vault,
      // leaving out what it does not run and saying so. The coordinator only
      // chooses a machine that runs the first. A start that names a member as
      // well is refused: a member's engines are its record's.
      engines: {
        type: 'text', required: false, max: 300, pattern: ENGINES_PARAM_RE, since: 25,
        shapeName: 'engines, in order, like claude-code,codex=gpt-5.1-codex',
        describe:
          'The engines this session runs, in the order to try them, on your own sign-ins and keys: claude-code, codex ' +
          '(optionally codex=<model>) and opencode=<provider>/<model>, joined by commas. The first is started, and at ' +
          'a limit the session moves to the next. Only for a session that names no `member`: a member’s engines are ' +
          'on its record. Without it the session runs Claude Code.',
      },
      // WHICH TASK THIS SESSION IS WORK ON (v20, docs/tasks.md). SIGNED, all
      // three, with the words in `task` and the assignee in `member`: the
      // person who starts a task's session signs the brief their device
      // showed, the task it is for and the branch it is told. The coordinator
      // checks them against its record and takes the task's lock; the box
      // writes them into the first message and onto the session's record.
      taskId: {
        type: 'text',
        required: false,
        max: 10,
        pattern: TASK_ID_RE,
        shapeName: 'a task’s id, like t12',
        since: 20,
        describe:
          'Start the session on this task of the fleet’s, by id (fleet_tasks lists them). It is started as the ' +
          'task’s assignee, so `member` names them; `task` carries the task’s title and brief; and when the ' +
          'session stops, what it wrote in RESULT.md comes back as the task’s result. One session works on a ' +
          'task at a time.',
      },
      taskBranch: {
        type: 'text',
        required: false,
        max: 60,
        pattern: TASK_BRANCH_RE,
        shapeName: 'the task’s branch, like task/t12-fix-the-login',
        since: 20,
        describe: 'The branch the task is worked on, as the task’s record has it. The session is told it; nothing checks a push.',
      },
      taskRepo: {
        type: 'text',
        required: false,
        max: 140,
        pattern: TASK_REPO_RE,
        shapeName: 'a repository, written owner/repo',
        since: 20,
        describe: 'The repository the task’s branch is in, when the task names one.',
      },
      // THE TREE A SESSION HEADS, when its person let it start sessions of its
      // own (v26, docs/session-trees.md). SIGNED, and sent only with the grant
      // the phone signs for those sessions in the same request: the fleet
      // refuses it from anywhere else, and a box takes it only as the person
      // signed it (sidecar.js).
      tree: {
        type: 'text', required: false, max: 64, pattern: TREE_ID_RE, since: 26,
        shapeName: 'a tree’s id, 16 to 64 letters, digits, - and _',
        describe:
          'Set by a phone that lets this session start sessions of its own, with the grant it signs for them; the ' +
          'fleet refuses it from anywhere else.',
      },
      // WHERE IN THE TREE A CHILD IS, written by the fleet on a start it makes
      // for a session's ask and removed from anything a caller sent. Not
      // signed: the grant the child is started under is, and it says how deep
      // its sessions may go (intent-signature.js, delegationGap).
      treeDepth: {
        type: 'int', required: false, min: 1, max: SPAWN_MAX_DEPTH, since: 26, setBy: 'fleet',
        describe: 'Set by the fleet on a session started by a session: how far below its person’s own session it is. Anything sent here is removed.',
      },
      treeParent: {
        type: 'text', required: false, max: 257, pattern: TREE_PARENT_RE, since: 26, setBy: 'fleet',
        shapeName: 'a session, written machine/name',
        describe: 'Set by the fleet on a session started by a session: the session that asked for it, as machine/name. Anything sent here is removed.',
      },
      // CHECKPOINT COMMITS (v35, docs/checkpoints.md). THREE FLAT PARAMETERS,
      // because a parameter is one scalar and a device signs each one. SIGNED,
      // all three: none is `setBy: 'fleet'`, so the fleet cannot turn a
      // checkpoint on, aim it at another branch or allow a public repository
      // for a start a person signed without it (the box rebuilds the signed
      // bytes from what it was sent). NEVER DROPPED for an older box either:
      // #cannotCarry refuses the start by name.
      checkpointBranch: {
        type: 'text',
        required: false,
        max: CHECKPOINT_BRANCH_MAX,
        pattern: CHECKPOINT_BRANCH_RE,
        shapeName: CHECKPOINT_BRANCH_SHAPE,
        since: CHECKPOINT_PROTOCOL,
        describe:
          'Turn on checkpoint commits: every `checkpointEvery` minutes the machine commits what changed in the ' +
          'session’s git checkout as a WIP commit and pushes it to this branch of the checkout’s own GitHub ' +
          'repository, with the session owner’s GitHub credential. A branch of its own: never main, master, ' +
          'gh-pages or the repository’s default branch (the machine asks GitHub which that is before every ' +
          'push), and not the branch the session itself is working on. Never forced: a branch holding ' +
          'somebody else’s commits is refused. Files whose names look like credentials, files over 50MB and ' +
          'checkouts inside the checkout are left out, and said. A session’s list entry says what was last ' +
          'pushed, or why not.',
      },
      checkpointEvery: {
        type: 'int',
        required: false,
        min: CHECKPOINT_MINUTES.min,
        max: CHECKPOINT_MINUTES.max,
        since: CHECKPOINT_PROTOCOL,
        describe: `Minutes between checkpoints, ${CHECKPOINT_MINUTES.min} to ${CHECKPOINT_MINUTES.max}; ${CHECKPOINT_MINUTES.default} when left out. Needs \`checkpointBranch\`.`,
      },
      checkpointPublic: {
        type: 'enum',
        required: false,
        values: ['yes', 'no'],
        since: CHECKPOINT_PROTOCOL,
        describe:
          '`yes` lets checkpoints go to a PUBLIC repository, where anyone can read what is pushed: uncommitted ' +
          'work, and any file nobody meant to publish. Left out or `no`, a public repository is refused when ' +
          'the push would be made. Needs `checkpointBranch`.',
      },
    },
    mutating: true,
    // SELF-CONTAINED, because this string is now read out of context. The MCP
    // server generates its tool descriptions from these summaries, so an agent
    // sees this sentence and nothing around it — and "see the note above" is a
    // reference to a comment in a file it will never open.
    summary:
      'Start a new session. GIVE IT A `task` OR A `profile` OR IT COMES UP IDLE: a task is the words it ' +
      'starts working on, and a profile is a file on that host whose content does the same (`profiles` ' +
      'lists them). Without either the session sits at an empty prompt until somebody hands it work: ' +
      '`send` types a message into a running session (protocol 34), and a person can drive it. ' +
      'There is no path parameter: a session works in a fixed directory, so where it runs is a property of ' +
      'the host rather than something to ask for. Name a `secret` the host holds and the session can fetch ' +
      'its value at runtime; the value never crosses this protocol. Name a `checkpointBranch` and the ' +
      'machine commits the session’s git checkout and pushes it to that branch every `checkpointEvery` ' +
      'minutes (protocol 35), so work survives a machine that ends; never to main or the default branch.',
  },
  // FREE TO ADD, unlike the parameter above: an old host answers `unknown_verb`
  // and the caller learns something true. It ships in the same version anyway
  // because `start { profile }` without a way to ask what the profiles ARE is a
  // parameter you can only use by guessing.
  // WHICH RELEASES THIS BOX TAKES, changed from a phone.
  //
  // A NEW VERB, WHICH COSTS NOTHING — an old host answers `unknown_verb` and
  // the caller learns something true. Adding `channel` to an existing verb
  // would have been a flag day for a setting.
  //
  // A BOUNDED ENUM, NOT A SETTING NAME AND A VALUE. A general "set this
  // config key" verb would let a coordinator write arbitrary host
  // configuration, which is the `reply { text }` argument again — the fixed
  // verb set is only a bound if the verbs are specific. This one can express
  // exactly two states.
  //
  // The value lives in the state directory rather than /etc, because the env
  // file is root-owned and the service is not root. See src/core/channel.js —
  // a setting somebody is meant to change from a phone cannot live somewhere
  // only a shell can reach, which is the whole reason this verb exists.
  channel: {
    params: {
      to: { type: 'enum', required: false, values: ['stable', 'rolling'] },
    },
    mutating: true,
    summary:
      'Which releases a host installs. `stable` takes published releases; `prerelease` takes the newest ' +
      'build of main, on every merge. Ask with no `to` to find out which one a host is on. Changing it ' +
      'does not update anything by itself — it decides what the next update is allowed to be.',
  },
  // WHICH IMAGE SESSIONS RUN IN, changed from a phone. Same shape as `channel`
  // above and for the same reasons, which is why it is a verb and not a
  // parameter on `start`:
  //
  //  - A NEW VERB IS FREE. An old host answers `unknown_verb` and the caller
  //    learns something true. Adding `variant` to `start` would be a flag day —
  //    `bad_params` arrives AFTER the version check has already agreed.
  //
  //  - PER-HOST AND PER-LABEL NEED NO NEW MECHANISM. The envelope already
  //    carries `host` and `tag` beside the intent, so "this box" and "every box
  //    labelled gpu" are this one verb aimed two ways. That is the whole reason
  //    placement travels beside the intent rather than inside it.
  //
  //  - AND A SESSION ASKS FOR A BROWSER BY ROUTING, not by naming an image.
  //    auto-labels puts `browser` on exactly the hosts whose variant is the web
  //    one, so `tag: browser` on a `start` lands somewhere that has one.
  //
  // A BOUNDED ENUM, NOT AN IMAGE REFERENCE. A verb that took an image name
  // would let a coordinator point this box at any registry on the internet and
  // run a person's credentials inside whatever came back. The fixed verb set
  // only bounds anything if the verbs are specific.
  //
  // TWO MORE FROM 25, `engines` and `browser-engines`: the same two images
  // with Codex and OpenCode in them, which is what lets a box run them
  // (engines.js IMAGE_ENGINES, whose keys these are). Values added to an
  // enum, not a param, so `since` cannot say it: a host under 25 refuses
  // either as `bad_params`, and the coordinator refuses them for such a host
  // by name instead of sending them (core.js #cannotCarry).
  sandbox: {
    params: {
      to: { type: 'enum', required: false, values: ['minimal', 'browser', 'engines', 'browser-engines'] },
    },
    mutating: true,
    summary:
      'Which image new sessions on a host run in. `minimal` has no browser and is the default; `browser` ' +
      'is the same image with Chromium, for a session that has to look at a page it built. `engines` and ' +
      '`browser-engines` are those two with Codex and OpenCode as well, which a host needs to run either. Ask ' +
      'with no `to` to find out which one a host is on. Running sessions keep the image they started in, and a ' +
      'host whose image is named in its own environment refuses rather than pretending.',
  },
  // WHICH ENGINES A BOX TURNS OFF, from a phone (v25, docs/engines.md). The
  // image decides what a box can run; this is the box's own narrowing of it,
  // and the narrowing wins. A sibling of `sandbox` for the same reasons: a
  // new verb is free, and its values are bounded lists of names this table
  // knows, never a setting's name and a value.
  //
  // WHAT IS TURNED OFF, NOT WHAT IS ON, so a box with nothing set runs what
  // its image carries, and an image that later carries more is not quietly
  // narrowed by a list written before it. `""` turns nothing off. With no
  // params it is a read, answered with both lists; a list left out of a write
  // is left as it was. Only a box's own admins (hosts.js administers), as
  // with its image: what a box runs is what everybody's next session there
  // may run.
  //
  // `raw`, not `text`, because `""` is a value and cleanText refuses an empty
  // one. The pattern holds it to names and commas all the same.
  boxengines: {
    params: {
      engines: {
        type: 'raw', required: false, max: 64, pattern: ENGINES_OFF_RE, since: 25,
        shapeName: 'engines to turn off, like codex or codex,opencode, or nothing for none',
        describe:
          'The engines to turn off on this machine, as a comma list of codex and opencode, or an empty string to turn ' +
          'none off. Claude Code cannot be turned off. Replaces the list the machine had.',
      },
      providers: {
        type: 'raw', required: false, max: 64, pattern: PROVIDERS_OFF_RE, since: 25,
        shapeName: 'API providers to turn off, like openrouter or openrouter,ai-gateway, or nothing for none',
        describe:
          'The API providers to turn off on this machine, as a comma list of openrouter and ai-gateway, or an empty ' +
          'string to turn none off. Replaces the list the machine had.',
      },
      // WHAT CHILDREN RUN ON HERE (v26, docs/session-trees.md): this
      // machine's admins' own word, which wins over the fleet's setting for a
      // session started by a session that lands on it. Kept on the box, as
      // the two lists above are, so it is never the coordinator's to say.
      // `""` leaves it to the fleet.
      spawnEngines: {
        type: 'raw', required: false, max: 300, pattern: new RegExp(`^$|${ENGINES_PARAM_RE.source}`), since: 26,
        shapeName: 'engines, in order, like claude-code,codex=house-model, or nothing to leave it to the fleet',
        describe:
          'What sessions started by sessions run on when they land on this machine, as an engines line like a ' +
          'member’s, or an empty string to leave it to the fleet’s setting. Only this machine’s admins may change it.',
      },
    },
    mutating: true,
    summary:
      'Which engines and API providers a host turns off. The image a host runs decides which engines it can run ' +
      '(`sandbox`); this narrows that, for every session on it. Ask with no parameters to find out what is off; ' +
      'send `engines` or `providers`, or both, to replace those lists. Only the host’s own admins may change them.',
  },
  // HOW WORK IS AIMED, changed from a phone. Third sibling of `channel` and
  // `sandbox`, same storage and the same refuse-rather-than-lie rule.
  //
  // Labels came from FLEETWRIGHT_LABELS in a root-owned env file and from
  // auto-labels.js, so "this box is on the noisy switch, keep long jobs off it"
  // was a decision somebody could make and not express.
  //
  // TWO OPTIONAL PARAMS AND NOT A LIST, because a `set` that replaced the whole
  // list would make two people editing labels from two phones a last-write-wins
  // race over a value neither of them read. Add and remove are what a person
  // actually means, and they compose.
  //
  // AND AN AUTO LABEL CANNOT BE REMOVED HERE. `arm64` is a fact; a fact that
  // can be switched off from a phone is not one, and `tag: arm64` finding a box
  // that turned its label off is the scheduler lying about what it matched. The
  // host refuses and names where the label comes from — the same shape as the
  // tag refusal, which already does this well.
  labels: {
    params: {
      add: { type: 'name', required: false, describe: 'A label to put on this host. Lower-cased.' },
      remove: { type: 'name', required: false, describe: 'A label to take off this host. Only one it was given here — a label the machine derives about itself is refused, with a reason.' },
    },
    mutating: true,
    summary:
      'The labels a host carries, and where each one came from: `auto` is a fact the machine derives ' +
      'about itself (os, architecture, distribution, whether its image has a browser), `env` is ' +
      'FLEETWRIGHT_LABELS at install time, and `set` is one added from here. Ask with no parameters for ' +
      'the list. Only a `set` label can be removed; the other two are refused and say why. Labels are ' +
      'what `tag` matches on when work is aimed at part of a fleet.',
  },
  profiles: {
    params: {},
    mutating: false,
    summary:
      'The task profiles this host has, by name, each with the first line of what it says. Feed one to ' +
      '`start { profile }`. The CONTENT never crosses this protocol — it is a file on that box, and adding ' +
      'one needs a shell on it, which is what stops a coordinator from writing a session\'s instructions.',
  },
  // FREE TO ADD, and it ships beside `start`'s new `secret` for the same reason
  // `profiles` ships beside `profile`: a reference you can only use by guessing
  // is a reference nobody uses. A new verb, so an old host answers
  // `unknown_verb` and strands nothing.
  //
  // NAMES ONLY, NEVER VALUES — the whole point restated as a verb. A secret name
  // is a smaller disclosure than a profile's first line (which this already
  // returns), and it buys an honest picker instead of a phone field where you
  // type a name blind. What it lists is which secrets a box HOLDS; the value
  // stays behind the broker, released only to a session `start --secret` granted.
  secrets: {
    params: {},
    mutating: false,
    summary:
      'The named secrets this host holds, by name only — never their values. Feed one to `start { secret }` ' +
      'to let that session fetch its value at runtime. The value never crosses this protocol; a name is ' +
      'placed on the box by somebody with a shell, which is what keeps a coordinator from choosing it.',
  },
  resume: {
    params: {
      name: { type: 'name', required: true },
      choice: { type: 'enum', required: false, values: ['summary', 'full'] },
      // `start.boxSecrets` again, decided afresh for the session's owner, so a
      // person who has stopped administering the box since the start (an
      // admin removed, a box re-enrolled) is not served its secrets by a
      // resume. Set by the coordinator; anything a caller sent is replaced.
      boxSecrets: {
        type: 'enum',
        required: false,
        values: ['yes', 'no'],
        since: 14,
        setBy: 'fleet',
        describe:
          'Set by the fleet from whether the session\'s owner administers the machine; anything sent here is ' +
          'replaced.',
      },
    },
    mutating: true,
    summary: 'Resume a stopped session, optionally answering the resume dialog.',
  },
  stop: {
    params: { name: { type: 'name', required: true } },
    mutating: true,
    summary: 'Stop a running session, keeping its conversation resumable.',
  },
  // WHAT IS WAITING FOR THIS BOX — both kinds, in one answer.
  //
  // A NEW VERB RATHER THAN A `check` PARAM ON `update`, and the reason is the
  // rule this file states about itself: adding a verb is free, because an older
  // host answers `unknown_verb` and strands nothing. Adding a PARAM is a flag
  // day — `bad_params` arrives AFTER the version check has agreed, so the
  // handshake says "we understand each other" and then the work fails. v3 hosts
  // shipped this morning; a bump would strand every one of them to add a read.
  //
  // AND IT ANSWERS BOTH SUBJECTS, which is the actual bug it exists for. The
  // app's Check button called `upgrade` — the operating system — and printed
  // "The box is up to date." directly above "running 0223f94 · 1 commit
  // behind". Both sentences were true, about different things, and the screen
  // contradicted itself. Two verbs would have been two round trips and two
  // chances to render them apart; one verb cannot disagree with itself.
  updates: {
    params: {},
    // A READ, and pinned to one box like `logs` and `update`: what is waiting
    // is a property of a machine, and merging four answers into one reply
    // answers nobody.
    mutating: false,
    summary: 'what is waiting for this box, both this software and the OS',
  },

  logs: {
    params: {
      // A SESSION's logs, which are a different question from a service's.
      // `peek` shows the live pane; this is what the session SAID — the
      // container's stderr, which outlives the pane. That difference matters
      // most exactly when it is hardest to get at: a session that died has no
      // pane left, and the reason it died is in the container's output.
      //
      // Mutually exclusive with `service` in practice; the host prefers this
      // one when both arrive, because naming a session is the more specific
      // request.
      name: { type: 'name', required: false },
      // A FIXED SET, not a service name. The host runs `journalctl -u <x>`,
      // and an enum is the difference between naming three units this project
      // installed and handing a remote caller the unit namespace of the box.
      //
      // `boot` IS NOT A JOURNAL: it is what a Proxmox VE machine this box
      // made printed on its console while it booted, which the box kept for
      // the machine that never joins and that nothing can reach
      // (src/fleet/host/pve-console.js). Read like a journal, because it is
      // everybody's on the box the same way: what the machines it made for
      // anybody said. With `machine`, that one machine's; without, the list.
      service: { type: 'enum', required: false, values: ['hub', 'coordinator', 'sidecar', 'boot'] },
      machine: { type: 'name', required: false, since: 18 },
      lines: { type: 'int', required: false, min: 1, max: 200 },
    },
    // READ-ONLY, but not a fan-out: logs are per-box by nature and merging
    // three journals into one stream would produce something nobody can read.
    // A caller names the host with the placement preference instead.
    mutating: false,
    // BOTH THINGS IT DOES. With `service` it is a service journal; with `name`
    // it is that SESSION's own output — the container's stderr, which survives
    // a session that has exited and has no pane left to read. The old summary
    // named only the first, so anybody looking for what a job printed had no
    // reason to think this was it.
    summary:
      'Read output. With `name`, a session\'s own console output — this survives after the session ends, ' +
      'unlike its pane. With `service`, a service journal on one host. With `service` boot, what a ' +
      'Proxmox VE machine this host made printed while it booted, for one that never joined, or what an image build it ran ' +
      'printed before it stopped: name it with `machine`.',
  },
  // --- the workspace ------------------------------------------------------
  //
  // FIVE VERBS RATHER THAN ONE WITH AN `op`. A single `files` verb taking
  // op=list|read|write|delete would be a remote procedure call wearing an
  // intent's clothes: the scheduler could not tell a read from a delete, the
  // MCP server could not withhold the destructive half, and `mutating` would
  // have to be a lie on one side or the other.
  //
  // Every one takes a session `name`, because a workspace belongs to a session
  // — there is no fleet-wide filesystem here and nothing addresses one.
  files: {
    params: {
      name: { type: 'name', required: true },
      path: {
        type: 'text',
        required: false,
        max: 512,
        describe: 'A directory inside the session workspace, relative to its root. Leave empty for the root itself.',
      },
    },
    mutating: false,
    summary:
      "List one directory in a session's workspace. One level, not a tree: a repository is tens of thousands " +
      'of files and the answer to "what is in here" is about here.',
  },
  readfile: {
    params: {
      name: { type: 'name', required: true },
      path: { type: 'text', required: true, max: 512, describe: 'The file to read, relative to the workspace root.' },
    },
    mutating: false,
    summary:
      "Read a text file from a session's workspace. Refuses binary and anything over 256KB rather than " +
      'returning something unreadable.',
  },
  writefile: {
    params: {
      name: { type: 'name', required: true },
      path: { type: 'text', required: true, max: 512, describe: 'The file to write, relative to the workspace root.' },
      // `text`, not `secret`: cleanText would collapse the whitespace of the
      // file being written, and a file is exactly what it is.
      content: { type: 'raw', required: true, max: 256 * 1024, describe: 'The new contents. Replaces the file.' },
    },
    mutating: true,
    summary: "Write a file in a session's workspace, creating it and any missing directories. Replaces what was there.",
  },
  copyfile: {
    params: {
      name: { type: 'name', required: true },
      path: { type: 'text', required: true, max: 512, describe: 'What to copy, relative to the workspace root.' },
      to: { type: 'text', required: true, max: 512, describe: 'Where to put it, relative to the workspace root.' },
    },
    mutating: true,
    summary: "Copy a file or directory within a session's workspace.",
  },
  deletefile: {
    params: {
      name: { type: 'name', required: true },
      path: { type: 'text', required: true, max: 512, describe: 'What to delete, relative to the workspace root.' },
    },
    mutating: true,
    summary:
      "Delete a file or directory from a session's workspace. Not recoverable — `forget` is the recoverable one, " +
      'and it takes the whole workspace rather than part of it.',
  },

  // FOLLOW THE FLEET TO ITS NEW ADDRESS (v28, relocate.js, docs/tenancy.md
  // "Moving to fltwrt.com"). A coordinator that could change a box's address
  // by its own word could hand the box to anybody, so the address is not its
  // word: `move` is the minter's signature over the fleet, the old address,
  // the new one and a window, and the box checks it against the minter key it
  // pinned before it believes any of it, then asks the new address for that
  // same key. SET BY THE FLEET, replacing anything a caller sent, and so out
  // of what an admin's phone signs: the phone signs that it asked, the minter
  // signs where to. Box-wide, like `update` (pinned-admins.js isBoxWide): the
  // machine and every session on it go. Not an MCP tool (src/mcp/tools.js
  // APP_ONLY): moving machines is an admin's act from the app.
  relocate: {
    params: {
      move: {
        type: 'raw',
        required: true,
        max: 2048,
        since: 28,
        setBy: 'fleet',
        describe:
          'Set by the fleet; anything sent here is replaced. The move the minter signed, as JSON: ' +
          '{ move: { v, fleet, from, to, notBefore, notAfter }, signature }.',
      },
    },
    mutating: true,
    summary: "Move this machine to its fleet's new address.",
  },

  update: {
    params: {
      // Restart after pulling. Default false, and that default is the safe
      // one: an update that does not restart leaves the box running old code
      // and SAYS so, while an unasked-for restart interrupts whatever was
      // happening because somebody typed a word.
      restart: { type: 'enum', required: false, values: ['yes', 'no'] },
    },
    mutating: true,
    summary: 'Pull code on one host, optionally restarting its services.',
  },
  upgrade: {
    params: {
      // Apply, as opposed to report. Reporting is the default because
      // "what is waiting" is the question people ask, and installing packages
      // on somebody else's box is not something to do by omission.
      apply: { type: 'enum', required: false, values: ['yes', 'no'] },
      // THE PACKAGES `apply` LEAVES, by the plan the person was shown. apt
      // keeps back a package whose new version needs another package
      // installed or removed, and `apply` runs exactly that upgrade, so it
      // can never move one: `updates` names them and what upgrading them
      // would take, with this id, and sending it back upgrades them only
      // while that is still what it would take. Not with `apply`: one
      // request is one plan the person agreed to.
      held: {
        type: 'text',
        required: false,
        max: 16,
        pattern: HELD_PLAN_RE,
        shapeName: 'a held-package plan id (16 hex digits)',
        since: 24,
        describe:
          'The id of the held-back plan `updates` showed (waiting.system.heldPlan.id). Upgrades those packages, ' +
          'installing and removing what that plan says, only while it is still the plan; otherwise refused with the plan as it is now.',
      },
    },
    mutating: true,
    summary:
      'What operating-system updates a host has waiting, and optionally install them. With `held`, the held-back ' +
      'packages instead, by the plan `updates` showed.',
  },
  reboot: {
    params: {
      // THE SAME THREE CONFIRMATIONS THE CHAT FLOW ASKS FOR, unchanged.
      //
      // Sending `reboot` with neither parameter is step one: the host says
      // what will be lost and issues a six-digit pin. Sending it again with
      // the pin AND the hostname is step two. Two round trips, deliberately —
      // a remote reboot should be HARDER than a local one, not easier, and
      // the guard that survives being remote is the one that asks for
      // something only a person who knows which box can produce.
      //
      // A boolean `confirm: true` would be one tap from a phone in a pocket,
      // and a token the coordinator minted would let a compromised
      // coordinator mint its own. The pin is issued by the HOST.
      //
      // EVERY RUNNING SESSION DIES — a reboot takes the tmux server with it,
      // and the host says so in step one, by name.
      pin: { type: 'name', required: false },
      confirm: { type: 'name', required: false },
    },
    mutating: true,
    summary: 'Reboot one host. Two steps: ask, then send back the pin and the hostname.',
  },
  // WHO ELSE THIS BOX TAKES REBOOT, UPGRADE, UPDATE, A NEW CHANNEL OR
  // SANDBOX IMAGE AND A RESTORE OF SOMEBODY ELSE'S WORK FROM, recorded on
  // the box (src/fleet/host/pinned-admins.js, docs/signed-intents.md
  // "Pinned admins").
  //
  // NEVER THE FIRST ONE. The first pinned admin is set on the box by whoever
  // runs it (FLEETWRIGHT_ADMINS, or `fleetwright-sidecar pin-admin`), because
  // anything that arrives over the wire arrived through the coordinator, and a
  // coordinator that can list a member can list a throwaway account it signed
  // up itself. Over the wire this only lets an admin the box already pins add
  // or remove another, with their own signature: a delegation is the
  // coordinator holding a standing permission, and this is not one to hold.
  //
  // A new verb, so an older host answers `unknown_verb`, and the phones offer
  // it only on a box whose health carries `admins`. No version bump: the
  // parameters are new on a new verb.
  pinadmin: {
    params: {
      email: {
        type: 'text',
        required: true,
        max: 128,
        pattern: PIN_EMAIL_RE,
        shapeName: 'an email address',
        since: 16,
        describe: 'Whose pin to add or remove: their fleet address. Only an admin this box already pins may change it.',
      },
      op: {
        type: 'enum',
        required: true,
        values: ['add', 'remove'],
        since: 16,
        describe: 'add pins them; remove takes them off. The last pinned admin can be removed only on the box itself.',
      },
    },
    mutating: true,
    summary:
      'Add or remove an admin this box pins for reboot, upgrade, update, changing its release channel or session image, ' +
      'and restoring somebody else\u2019s work. ' +
      'Only a pinned admin may, with their own signature; the first is pinned on the box by whoever runs it.',
  },
  // A SITE ALLOWED FROM A PHONE (v31, docs/egress.md "Allowing a site from
  // the phone"), or taken off again: one name, over HTTPS or plain HTTP, for
  // the asking person's sessions on one box or for everybody's there.
  //
  // SIGNED, AND ONLY SIGNED. It widens what a sandboxed session can reach,
  // which is the one thing a prompt injection wants, so a box takes it only
  // with the asking person's own signature for this request, whatever its
  // mode: never under a delegation (NEVER_DELEGATED_VERBS), which is the
  // coordinator holding a standing permission, and never on the coordinator's
  // word. `machine` is whoever administers the box, and on a box that pins
  // its admins one of them (pinned-admins.js); `me` is anybody the box runs
  // sessions for. Named, never placed: the coordinator refuses it without a
  // box, and refuses a tag.
  //
  // A NAME, NEVER AN ADDRESS: lowercase, with a dot and a top level of
  // letters (egress.js ALLOW_SITE_RE), so nothing on the box's own network.
  egressallow: {
    params: {
      site: {
        type: 'text',
        required: true,
        max: 253,
        pattern: ALLOW_SITE_RE,
        shapeName: 'a site’s name, like example.com',
        since: 31,
        describe: 'The site, by name and never by address, lowercase: example.com. The name is matched whole: allowing example.com does not allow www.example.com.',
      },
      kind: {
        type: 'enum',
        required: true,
        values: [...ALLOW_KINDS],
        since: 31,
        describe: 'https lets sessions open a tunnel to the site on port 443; http lets them send it plain HTTP on port 80.',
      },
      scope: {
        type: 'enum',
        required: true,
        values: [...ALLOW_SCOPES],
        since: 31,
        describe: 'me allows it for your own sessions on this box; machine for everybody\u2019s, which only whoever administers the box may.',
      },
      op: {
        type: 'enum',
        required: true,
        values: ['add', 'remove'],
        since: 31,
        describe: 'add allows it; remove takes it off again and closes any connection to it that is open.',
      },
    },
    mutating: true,
    summary:
      'Allow a site for the sessions on one box, or stop allowing it: for your own sessions, or for everybody\u2019s on a box you run. ' +
      'Taken only signed, from the phone of the person asking.',
  },
  // A LASTING MACHINE (v32, docs/hypervisors.md "A lasting machine"): made on
  // the person's own hypervisor, with nested virtualization on, joined as an
  // ordinary box with a join token, and kept until it is removed. Or removed,
  // with its disk, and then taken out of the fleet.
  //
  // SIGNED, AND ONLY SIGNED, BY THE PERSON WHOSE HYPERVISOR IT IS. It spends
  // their CPU, memory and disk for as long as it lives, so a box takes it
  // only with their own signature for this request: never under a delegation
  // (NEVER_DELEGATED_VERBS), never through MCP (APP_ONLY), and never on the
  // coordinator's word. Sent to one box, named: the one the phone signed for,
  // which holds that person's pool with the image.
  //
  // `token` IS THE COORDINATOR'S: a join token minted for `name`, an hour
  // long, under the person asking (join-tokens.js). Never signed, and
  // replaced whatever a caller sent, as `provision.ticket` is.
  lasting: {
    params: {
      op: {
        type: 'enum',
        required: true,
        values: ['make', 'remove'],
        since: 32,
        describe: 'make makes one; remove deletes its VM, disk and all, and takes it out of the fleet.',
      },
      name: {
        type: 'text',
        required: true,
        max: 31,
        pattern: LASTING_NAME_RE,
        shapeName: 'a lasting machine’s name: lowercase letters, digits and dashes, up to 31',
        since: 32,
        describe: 'Its name in the fleet and its host name: lowercase letters, digits and dashes, up to 31, not starting holder-, vm- or gha-.',
      },
      template: {
        type: 'text',
        required: false,
        max: 36,
        pattern: XO_UUID_RE,
        shapeName: 'a machine image id',
        since: 32,
        describe: 'For make: which machine image to make it from, by its id, as status lists it. Only an image whose machines can have nested virtualization.',
      },
      cpus: { type: 'int', required: false, min: LASTING_LIMITS.cpus.min, max: LASTING_LIMITS.cpus.max, since: 32, describe: 'For make: vCPUs. Default 2.' },
      memory: { type: 'int', required: false, min: LASTING_LIMITS.memory.min, max: LASTING_LIMITS.memory.max, since: 32, describe: 'For make: memory, in GiB. Default 4.' },
      disk: {
        type: 'int',
        required: false,
        min: LASTING_LIMITS.disk.min,
        max: LASTING_LIMITS.disk.max,
        since: 32,
        describe: 'For make: its disk, in GiB, no smaller than the image\u2019s. Absent is the image\u2019s own size.',
      },
      network: {
        type: 'text',
        required: false,
        max: 36,
        pattern: XO_UUID_RE,
        shapeName: 'a network id',
        since: 32,
        describe: 'For make: which of the hypervisor\u2019s networks it goes on, by its id. Absent is behind the edge router or the cluster\u2019s firewall, reaching the internet and nothing private.',
      },
      token: {
        type: 'secret',
        required: false,
        max: 128,
        since: 32,
        setBy: 'fleet',
        describe: 'Minted by the coordinator. Anything sent here is discarded and replaced.',
      },
    },
    mutating: true,
    summary:
      'Make a lasting machine on your own hypervisor, which joins the fleet like a box you set up yourself and stays until removed; ' +
      'or remove one with its disk. Taken only signed, from the phone of the person whose hypervisor it is.',
  },
  // WHETHER A MACHINE'S SESSIONS MAY REACH ITS OWN NETWORK (v33,
  // docs/egress.md "The machine's own network"): the one switch, off unless
  // its admin turns it on.
  //
  // SIGNED, AND ONLY SIGNED, as `egressallow` is and for the same reason: it
  // widens what every sandboxed session on the box may reach, and the box's
  // own network is the router, the NAS and every other machine on it, which
  // is what a prompt injection would ask for once it had a site. A box takes
  // it only with the signature of whoever administers it, made on their
  // phone for this request, whatever its mode; never under a delegation
  // (NEVER_DELEGATED_VERBS), never through MCP (APP_ONLY), and on a box that
  // pins its admins only from one of them (pinned-admins.js isBoxWide).
  // Named, never placed.
  //
  // A NEW VERB, NOT A FIFTH PARAMETER OF `egressallow`, whose four are
  // required and name a site: a switch with no site would have had to send a
  // made-up one, or make all four optional and send them to boxes on 31 and
  // 32, which would refuse it in words about a site. What it shares with
  // `egressallow` is everything else: the gate in the coordinator, the
  // sidecar's rule on the signature, and the reload of every proxy in place.
  egresslan: {
    params: {
      to: {
        type: 'enum',
        required: true,
        values: [...LAN_SWITCH],
        since: 33,
        describe: 'on lets every session on this box reach the box\u2019s own network (its LAN, carrier-grade NAT and Tailscale addresses, IPv6 unique local addresses) through its proxy; off refuses them, which is how a box starts, and closes any connection to one that is open.',
      },
    },
    mutating: true,
    summary:
      'Let the sessions on one box reach that box\u2019s own network through their proxy, or stop letting them. ' +
      'Only whoever administers the box may, and only signed, from their own phone.',
  },
  answer: {
    params: {
      name: { type: 'name', required: true },
      // AN ORDINAL, never text. `send-keys` into a Claude Code pane reaches
      // `!` bash mode, slash commands, and a root shell after one Ctrl-C — so
      // a `reply { text }` verb would be strictly worse than the shell string
      // design.md §5 forbids, because it looks bounded and is not. An ordinal
      // selects an option the host itself published; a compromised
      // coordinator can pick one and can never originate one.
      //
      // 1..9 because the pane numbers them that way, and a dialog with ten
      // options is not a dialog anybody should be answering from a phone.
      option: { type: 'int', required: true, min: 1, max: 9 },
      // WHICH QUESTION this answers. Without it, a notification tapped four
      // minutes late sends "2" to whatever dialog is on screen NOW — the
      // temporal hole. The host recomputes the id from the live pane and
      // refuses if it moved.
      promptId: { type: 'text', required: false, max: 32 },
    },
    mutating: true,
    summary: 'Answer a waiting prompt by selecting one of the options the host published.',
  },
  // A MESSAGE, TYPED INTO A SESSION THAT IS ALREADY RUNNING (protocol 34).
  //
  // A NEW VERB AND NOT `answer { text }`. A new verb is free on an old host,
  // which answers `unknown_verb`; a new parameter is not. And `answer` is an
  // ordinal into a list the host published, which is what makes it safe for a
  // compromised coordinator to hold: it can pick an option and can never
  // originate one. That stays true. This verb is the other thing, words a
  // person wrote, and it is bounded differently: by WHO (the session's own
  // person, or a connection they allowed to, checked by the coordinator and
  // again by the box against its own record), by WHEN (a resting prompt,
  // never a question), and by WHAT (letters and line breaks, here; nothing
  // the session's engine reads as a command of its own, on the hub).
  //
  // THE WORDS ARE A FIELD AND NEVER A WORD ON A LINE. `toCommandLine`
  // (sidecar.js) writes `/send <name>` and carries `text` beside it, as it
  // carries `task`, so nothing in a message can be a second flag.
  send: {
    params: {
      name: { type: 'name', required: true, since: 34 },
      // `raw` AND NOT `text`, as `task` is: a message is often several lines,
      // and nothing may rewrite what a phone signed. `typed` is what holds it
      // to letters and line breaks (messageProblem), by refusing and never by
      // cleaning.
      text: {
        type: 'raw',
        required: true,
        max: MESSAGE_MAX,
        since: 34,
        typed: true,
        describe:
          'The message: words and line breaks, at most 8,000 bytes counted as UTF-8, which is fewer than 8,000 ' +
          'characters when any is outside ASCII. No tabs or other control characters, and ' +
          'not starting with / or !, which Claude Code reads as its own commands and not as words.',
      },
      // AN OPT-IN IS AN ENUM OF ONE HERE, as `update.restart` and
      // `upgrade.apply` are: a boolean would be a new type for every reader
      // of this table (the MCP schema, OpenAPI, both phones' signing). The
      // MCP tool also takes `true` and sends this (src/mcp/server.js).
      interrupt: {
        type: 'enum',
        required: false,
        values: ['yes'],
        since: 34,
        describe:
          'yes presses Esc first, which stops what the session is doing, a running tool included, and types ' +
          'this message ahead of any that are waiting. Only while it is working: a session at its prompt is ' +
          'typed to as usual, and one asking a question is not interrupted, because Esc there would answer it.',
      },
    },
    mutating: true,
    // SELF-CONTAINED, like `start`'s: this is `fleet_send`'s description.
    summary:
      'Type a message into a running session\u2019s prompt, as its own person\u2019s next words: new instructions for ' +
      'work already under way. A session at its prompt is typed to now. A session that is working is not ' +
      'interrupted: the message waits in line and is typed when it next comes back to its prompt, one message ' +
      'each time, and nothing is ever typed into a question or a permission dialog. The reply says which ' +
      'happened in `sent`: `delivered` (typed, and the session confirmed it took it), `typed` (the keys went in ' +
      'at its resting prompt and nothing has confirmed it yet, which is not a failure and is never retried), or ' +
      '`queued` with its place in line in `position`. A queued message that is never typed, because the session ' +
      'was stopped, its machine restarted, a day passed or it was handed to an engine that would not read the ' +
      'message as words, is reported in the fleet\u2019s events as dropped and is not typed late. `interrupt: yes` presses Esc first, which stops what the session is doing, a running tool ' +
      'included: leave it out unless what it is doing is wrong. Only the session\u2019s own person may send, or a ' +
      'connection they allowed to.',
  },
  forget: {
    params: { name: { type: 'name', required: true } },
    mutating: true,
    summary: 'Stop a session and erase its record, so it can no longer be resumed.',
  },
  restore: {
    params: { name: { type: 'name', required: true } },
    mutating: true,
    summary: 'Take a forgotten session back out of the bin, conversation and workspace intact.',
  },
  purge: {
    params: { name: { type: 'name', required: true } },
    // NO CONFIRMATION PARAMETER, deliberately, and this is the one place it
    // would be tempting. `reboot` asks for a pin because a coordinator that
    // could mint one could reboot the fleet — the guard exists because the
    // ACTOR might be the attacker. Here the risk is a person mistyping, and
    // the answer to that is not a second parameter on the same request: it is
    // that `forget` no longer destroys anything, so the destructive verb is a
    // separate word somebody has to reach for on purpose.
    mutating: true,
    summary: 'Delete a session for good. This is what forget used to do.',
  },
  connect: {
    params: {
      // A FIXED SET, and the same argument as `logs.service`: the host runs a
      // provider's flow, and an enum is the difference between naming the
      // providers this project supports and letting a caller nominate a URL
      // for somebody to paste a credential into.
      // Optional, and that is the listing: bare `connect` answers "what could
      // I connect, and what have I connected already" in one round trip, so a
      // picker on a phone is rendered from the HOST's catalogue rather than
      // from a copy of it compiled into two mobile apps.
      provider: { type: 'enum', required: false, values: ['claude', 'github', 'cloudflare'] },
      // WHOSE credential. `me` links the requester's own — and the email is
      // taken from the verified actor, never from a parameter, so this verb
      // cannot be aimed at somebody else's account row. `host` logs THE BOX
      // in, which is the original no-SSH promise and is admin-only.
      scope: { type: 'enum', required: false, values: ['me', 'host'] },
    },
    mutating: true,
    summary: 'Begin connecting a credential. Returns a URL to open — never a secret.',
  },
  link: {
    params: {
      provider: { type: 'enum', required: true, values: ['claude', 'github', 'cloudflare'] },
      // THE ONLY PARAMETER IN THIS PROTOCOL THAT IS A LIVE CREDENTIAL. Typed
      // separately from `text` for three reasons that all have to hold at
      // once: cleanText would mangle it, a refusal must never quote it back,
      // and every log site between here and the pane must know to mask it
      // (src/core/redact.js).
      secret: { type: 'secret', required: true, max: 4096 },
      scope: { type: 'enum', required: false, values: ['me', 'host'] },
    },
    mutating: true,
    summary: 'Finish a connection with the token or code the person pasted back.',
  },
  verify: {
    params: {
      provider: { type: 'enum', required: true, values: ['claude', 'github', 'cloudflare'] },
      scope: { type: 'enum', required: false, values: ['me', 'host'] },
    },
    // READ-ONLY: it asks the provider what a stored token can do and stores
    // nothing. Not mutating, so no idempotency key is honoured — asking twice
    // is asking twice, which is what a "test" button should mean.
    mutating: false,
    summary: 'Check a stored credential with its provider, and report what it can actually do.',
  },
  unlink: {
    params: {
      provider: { type: 'enum', required: true, values: ['claude', 'github', 'cloudflare'] },
      scope: { type: 'enum', required: false, values: ['me', 'host'] },
    },
    mutating: true,
    summary: 'Forget a stored credential on one host. Does not revoke it at the provider.',
  },

  // SOMEBODY HAS LEFT THE FLEET: END WHAT THIS BOX DOES IN THEIR NAME.
  //
  // Sent by the coordinator to each of the fleet's own boxes when a person is
  // removed (core.js #forgetOnBoxes), and to one that was away on its first
  // report after it returns. Never by a caller: dispatch refuses it and no
  // tool offers it (src/mcp/tools.js COORDINATOR_ONLY).
  //
  // A VERB AND NOT `stop` + `unlink` sent one by one, which is what a removal
  // asked until now, for three reasons the box can answer and the coordinator
  // cannot. Only sessions the coordinator's last report listed were stopped,
  // so a box away at the removal, or one whose hub had not answered yet, kept
  // them running. `stop` keeps a session's record, so it stayed resumable as
  // that person. And `unlink` left the renewal material, so the box went on
  // trading the person's refresh token for a fresh GitHub token every few
  // hours and wrote it back. The box finds its own sessions by who started
  // them and clears every store it holds for the person in one act.
  //
  // WHOSE: the actor, as `unlink` is aimed, and never a parameter, for the
  // reason the note above VERBS gives. No parameters at all.
  //
  // THE BOUND IS UNCHANGED. Everything this does, `forget` on each of the
  // person's sessions and `unlink` of each of their sign-ins could already be
  // asked of the box by name; it writes no credential and starts nothing. A
  // compromised coordinator gains no reach it lacked, and an older box
  // answers `unknown_verb`, which the coordinator treats as not done.
  forgetperson: {
    params: {},
    mutating: true,
    summary:
      'Sent by the coordinator when somebody is removed from the fleet: stop and bin every session of theirs on this box, ' +
      'and delete the sign-ins, renewal material and vault copies kept here for them. Refused from anybody else.',
  },

  // THE WHOLE FLEET WAS DELETED (v29, CONTRACT-T §6, docs/tenancy.md "When a
  // fleet is deleted"). Sent by the fleet's object to every machine still
  // connected, once, just before it forgets everything: seven days after the
  // operator scheduled the deletion, and only if no admin cancelled it.
  //
  // `fleet` is the id of the fleet that was deleted, and a box takes it only
  // when it is the fleet the box pinned (fleet-pin.js), so the coordinator of
  // one fleet cannot tell a machine of another that its fleet is gone. What a
  // box does is write that down and stop dialling more than once a day: its
  // sessions, its files and every sign-in it keeps stay where they are, for
  // its own admin to enrol it elsewhere or take apart.
  //
  // THE BOUND IS UNCHANGED. A coordinator that stopped answering a box does
  // the same to it, and it removes nothing. Sent by the coordinator and by
  // nobody else: dispatch refuses it (coordinator_only), no tool offers it
  // (src/mcp/tools.js COORDINATOR_ONLY), and an enforcing box takes it
  // unsigned (intent-signature.js COORDINATOR_UNSIGNED_VERBS).
  forgetfleet: {
    params: {
      fleet: {
        type: 'text',
        required: true,
        max: 20,
        pattern: FLEET_ID_RE,
        shapeName: 'a fleet id',
        since: 29,
        describe: 'The id of the fleet that was deleted. A box takes this only for the fleet it is in.',
      },
      farewell: {
        type: 'raw',
        required: false,
        max: 1024,
        since: 29,
        describe:
          "Written by the coordinator, which alone sends this verb. The minter's signed word that the fleet was deleted, as JSON: " +
          '{ forget: { v, fleet, at }, signature } (forget-fleet.js). A box that pins its admins or keeps its minter\'s key takes the verb only with it.',
      },
    },
    mutating: true,
    summary:
      'Sent by the coordinator when this fleet is deleted: remember that it was, and stop dialling it more than once a day. ' +
      'Sessions and files stay. Refused from anybody else.',
  },

  // FINISH AN APP-FLOW AUTHORIZATION HERE, NOT AT THE COORDINATOR.
  //
  // The coordinator relays every authorization and used to perform the
  // exchange too, so a compromised coordinator saw the access and refresh
  // tokens at link time. Now the host mints a PKCE verifier when it answers
  // `connect` (the challenge rides the reply, into the authorize URL), and
  // the callback's code comes down this verb to be exchanged HERE with that
  // verifier and the client secret the config frame already delivers. A
  // coordinator that captured the code cannot spend it. The wording of that
  // rule and the four-step sequence are docs/recommendations-review.md §4.
  //
  // A VERB AND NOT PARAMETERS ON `link`, the same reasoning `renew` gives:
  // adding a parameter is a flag day and adding a verb is free. A host that
  // predates this one never offers a challenge, so the coordinator never
  // sends it this verb and exchanges as before.
  exchange: {
    params: {
      provider: { type: 'enum', required: true, values: ['github', 'cloudflare'], since: 5 },
      // THE AUTHORIZATION CODE. Typed `secret` for the handling it gets — byte
      // identical, masked in every log, never quoted in a refusal — and
      // because, alone, it is worth nothing: it is spent only with the
      // verifier this host holds.
      code: { type: 'secret', required: true, max: 2048, since: 5 },
      // Which app, carried rather than configured, as `renew` argues.
      clientId: { type: 'secret', required: true, max: 256, since: 5 },
      // THE COORDINATOR'S PUBLIC ORIGIN, so the exchange names the same
      // redirect the authorize request did — the provider refuses a mismatch,
      // which is the binding the flow depends on. `secret` for the same
      // handling reason as clientId: it has to arrive byte-identical.
      origin: { type: 'secret', required: true, max: 512, since: 5 },
    },
    mutating: true,
    summary: 'Finish an app-flow authorization on this host: the callback code, exchanged here with the verifier this host minted.',
  },

  // WHAT A HOST NEEDS TO KEEP A CONNECTION ALIVE BY ITSELF.
  //
  // A GitHub App user token lasts eight hours and is NOT renewed by being used
  // — unlike Claude's, which is why the keepalive on the host does nothing for
  // it. It is renewed by exchanging a refresh token, explicitly, and that
  // exchange needs the App's client secret. Until this verb existed the
  // coordinator received the refresh token at the end of the OAuth flow and
  // threw it away, because there was nowhere for it to live: every GitHub App
  // connection was dead eight hours after it was made.
  //
  // THE MINTING MATERIAL GOES TO THE HOST, which is docs/trust.md's rule
  // rather than a convenience: "spreading minting keys across hosts means a
  // compromised host costs that host's access; centralising them means a
  // compromised coordinator costs everything." A host already holds the access
  // token and already runs that person's sessions. The coordinator is
  // internet-facing and holding every member's renewable GitHub credential
  // there is the outcome that rule exists to refuse.
  //
  // So this is a DEPOSIT, not a request the coordinator repeats: it is sent
  // once, when the connection is made, and the host renews on its own timer
  // from then on. Nothing has to be scheduled anywhere it could be missed.
  //
  // A NEW VERB RATHER THAN TWO PARAMETERS ON `link`, and that is the protocol
  // rule paying for itself again: an old host answers `unknown_verb` and its
  // connections behave exactly as they do today, while adding `refresh` and
  // `client` to `link` would be a flag day — `bad_params` arriving after the
  // handshake had already agreed.
  renew: {
    params: {
      // THE PROVIDERS WHOSE TOKENS RENEW BY EXCHANGE — Claude's renews by
      // being used, so it is deliberately not here. A new value on an enum is
      // NOT a flag day the way a new parameter is: an older host answers
      // `bad_params` to a `renew cloudflare` deposit, the coordinator logs it,
      // and the connection still works for the token's lifetime — the same
      // graceful degradation `unknown_verb` gives a host that predates the
      // verb entirely.
      provider: { type: 'enum', required: true, values: ['github', 'cloudflare'] },
      // WHICH APP THIS WAS ISSUED BY, carried rather than configured. It is
      // public — it is in every authorization URL the person has already seen
      // — but it travels here so that a host needs NO configuration at all to
      // renew. An install question is a thing somebody has to be told, and the
      // standing goal is to have none of them.
      //
      // Typed `secret` despite not being one, because the type is about
      // HANDLING rather than about sensitivity: it is the type that refuses
      // whitespace, quotes and backslashes, which is exactly the property a
      // value needs to survive onto a command line as one token. `text` would
      // run it through cleanText, which is the wrong shape for anything that
      // must arrive byte-identical.
      clientId: { type: 'secret', required: true, max: 256 },
      // A live credential, and `secret` for the three reasons `link.secret` is:
      // cleanText would mangle it, a refusal must never quote it back, and
      // every log site between here and the pane has to know to mask it
      // (src/core/redact.js).
      refresh: { type: 'secret', required: true, max: 4096 },
      // ACCEPTED AND IGNORED, kept only so an older coordinator's deposit is
      // not refused outright. The client secret used to travel here and be
      // written to disk beside the refresh token — which docs/github-app.md
      // has always said does not happen, and which put the FLEET-WIDE secret
      // at rest once per member per host and made rotation silently break
      // every renewal eight hours later. It arrives on the config frame now
      // and stays in memory.
      //
      // Optional rather than removed, deliberately: dropping a parameter a
      // coordinator still sends would make it `bad_params` — a flag day, after
      // the version handshake had already agreed. Accepting and discarding is
      // the compatible direction.
      client: { type: 'secret', required: false, max: 4096 },
    },
    mutating: true,
    summary: 'Give a host what it needs to renew a connection without being asked again.',
  },

  // A MACHINE THAT DOES NOT EXIST YET.
  //
  // Every other verb in this table acts on a host that has already enrolled.
  // This one asks for one to be created: a GitHub Actions job, on hardware
  // nobody here owns, that joins the fleet for as long as it was asked for and
  // is destroyed with the job. See docs/runner-central.md.
  //
  // WHY IT IS A VERB AND NOT A BUTTON IN AN APP. The case it exists for is an
  // agent mid-session that needs an operating system this fleet does not have —
  // "does this build on Windows", "does the UI look right on a Mac". A person
  // opening github.com to click Run workflow is not that, and it is the step
  // that made runners a thing somebody set up rather than a thing a session
  // could reach for. The app gets it too, by the same route as everything else.
  //
  // WHAT IT CANNOT EXPRESS, which is the whole safety argument. There is no
  // repository parameter, no workflow parameter, no ref and no inputs — a
  // platform from a fixed list and a number of minutes. The repository is named
  // by the operator on the config frame and the workflow file is derived from
  // the platform, so a compromised coordinator can ask for a Mac and cannot ask
  // a person's GitHub token to run something of its choosing somewhere of its
  // choosing. That is the same rule `start` follows when it names a profile
  // rather than carrying one.
  //
  // AND IT SPENDS SOMEBODY'S MONEY, which is worth saying in the summary
  // because the agent reading it is the one deciding. Actions minutes on a
  // private repository are metered, and a session on the runner bills to the
  // API key that repository holds.
  provision: {
    params: {
      // A FIXED LIST, and the reason is `logs.service` and `connect.provider`
      // over again: the value selects a workflow FILE in the runner repository,
      // so an open string would be a caller choosing what runs. Four values,
      // one file each, and a repository that does not have one answers with a
      // refusal naming what it does have.
      platform: {
        type: 'enum',
        required: true,
        // `vm` IS NOT A WORKFLOW FILE. It is a machine cloned from an image on
        // the person's own Xen Orchestra pool (`template`), by a box holding
        // that pool's token. The other four select a workflow, and still only
        // those four do: RUNNER_WORKFLOWS has no `vm` entry, so a ticket for a
        // VM can never name a workflow a job could be admitted from.
        //
        // `lab` IS A `vm` IN A LAB: the same clone, on one of the pool's lab
        // networks on its edge router (named in `network`) and nothing else,
        // where the lab's rules decide what it reaches. A NEW VALUE, NOT A
        // NEW VERSION, the way `xosetup`'s `policy` phase was added: a host
        // that predates labs validates the enum and refuses `lab` by name,
        // loudly, and the coordinator asks only a box that reported a lab
        // anyway. `network` carries which one, so nothing new crosses.
        // docs/hypervisors.md, "Labs".
        values: ['macos', 'windows', 'linux', 'android', 'vm', 'lab'],
        describe:
          'Which operating system to bring up. `android` is a Linux runner with the SDK and a hardware-accelerated ' +
          'emulator, for driving an app rather than only building one. `vm` is a machine from your own hypervisor, ' +
          'cloned from the image named in `template`. `lab` is the same machine in a lab: alone on the lab network ' +
          'named in `network`, behind the edge router, reaching the internet (an open lab) or only the fleet and ' +
          'Claude (a closed one).',
      },
      // WHICH MACHINE IMAGE, for platform `vm`: the template's id in Xen
      // Orchestra, as `status` lists it under the host that holds the pool.
      // An id rather than a name, because a name is the person's and two
      // pools can each have one called the same.
      template: {
        type: 'text',
        required: false,
        max: 36,
        pattern: XO_UUID_RE,
        shapeName: 'a Xen Orchestra template id',
        since: 8,
        describe: 'For platform `vm` or `lab`: which machine image to clone, by its id. Ignored for the others.',
      },
      // WHICH NETWORK, for platform `vm`: one the person's pool lists and the
      // fleet may use, by its id, instead of the uplink behind the edge
      // router. Absent is the uplink. The box checks it is one it reported
      // for that pool, so a coordinator cannot name another.
      network: {
        type: 'text',
        required: false,
        max: 36,
        pattern: XO_UUID_RE,
        shapeName: 'a Xen Orchestra network id',
        since: 9,
        describe:
          'For platform `vm`: which of your pool’s networks it goes on, by its id. Absent is behind the edge router. ' +
          'For platform `lab`: which lab, by its network’s id, as status lists the labs under an image.',
      },
      // MACHINES THAT WORK TOGETHER: a second interface on one of the pool's
      // group networks (made by the hypervisor's policy, `fleetwright-group-N`),
      // where machines in the same group reach each other and nothing else.
      // Every machine is cut off from the others on the uplink either way.
      // The box checks it is a group network it reported for that pool.
      group: {
        type: 'text',
        required: false,
        max: 36,
        pattern: XO_UUID_RE,
        shapeName: 'a Xen Orchestra network id',
        since: 10,
        describe: 'For platform `vm`: the group network it also joins, by its id, to reach the other machines on it. Absent is none.',
      },
      // HOW LONG TO PAY FOR. The job ends itself after this and the disconnect
      // retires the host — there is no cleanup step to forget. GitHub kills a
      // job at 360 minutes regardless, so the ceiling here is below that rather
      // than at it: a runner that is killed mid-sentence leaves the coordinator
      // waiting for a heartbeat from a machine that has already gone.
      minutes: {
        type: 'int',
        required: false,
        min: 5,
        max: 350,
        describe: 'How long the runner stays in the fleet before ending itself. Default 60, and GitHub kills any job at 360.',
      },
      // WHICH GITHUB IMAGE, from a fixed list for the reason `platform` is
      // one: it becomes the job's `runs-on`, and an open string would let a
      // caller name any runner label the repository reaches. One enum of
      // every platform's images, and runnerImageProblem refuses a pair that
      // does not go together (a Windows image on a macOS workflow).
      image: {
        type: 'enum',
        required: false,
        values: [...new Set(Object.values(RUNNER_IMAGES).flat())],
        since: 16,
        describe:
          'Which GitHub image the runner boots, for macos, linux, android and windows. Absent is the newest. ' +
          'macos: xcode-27 (macOS 26 with Xcode 27 and the iPhone Duo simulator), macos-26, macos-15; ' +
          'xcode-27-xlarge and macos-26-xlarge are those on GitHub\u2019s larger machine, billed by the minute, ' +
          'and refused unless whoever pays for the runner repository allowed them. ' +
          'linux and android: ubuntu-26.04, ubuntu-24.04. windows: windows-2025, windows-2022.',
      },
      // MINTED BY THE COORDINATOR, NEVER BY THE CALLER — and declared here
      // anyway, because the host validates every field of what arrives and a
      // parameter the protocol does not name is refused.
      //
      // It is what answers "whose runner is this" without a reusable secret
      // sitting in a repository: single-use, minutes long, and bound to the
      // verified person who asked. The coordinator overwrites whatever arrives
      // in it, so a caller supplying one buys nothing.
      //
      // Optional rather than required for one reason: this verb is the only
      // place in the protocol where the coordinator ADDS a parameter, and a
      // required one would make `checkParams` refuse an ordinary caller's
      // request before the coordinator ever got to mint it. The host requires
      // it in practice and says so.
      ticket: {
        type: 'secret',
        required: false,
        max: 128,
        setBy: 'fleet',
        describe: 'Minted by the coordinator. Anything sent here is discarded and replaced.',
      },
      // WHOSE REPOSITORY, set by the coordinator from the asking person's own
      // runner repository, and on the wire for the same reason as `ticket`: the
      // host validates every field it is given. Absent means the fleet's
      // repository off the config frame, which is what every dispatch did
      // before v6. A caller supplying one buys nothing — the coordinator
      // replaces it with the person's setting or removes it.
      repo: {
        type: 'text',
        required: false,
        max: 161,
        pattern: REPO_RE,
        shapeName: 'owner/repo',
        since: 6,
        setBy: 'fleet',
        describe: 'Set by the coordinator from your own runner repository. Anything sent here is replaced.',
      },
    },
    mutating: true,
    summary:
      'Ask for a temporary machine — macOS, Windows, Linux, an Android emulator, or a VM cloned from a machine image ' +
      'on your own hypervisor (`vm`, with `template`; `lab` puts it in a lab of its own) — that joins the fleet as an ' +
      'ephemeral host for the minutes you name and is destroyed when the job ends. It does NOT return a host: the ' +
      'runner takes a few minutes to boot and appears in `status` as a host owned by you. Sessions started there ' +
      'are lost when it goes, so collect what you need before then. A runner spends GitHub Actions minutes and bills ' +
      'any session it runs to the runner repository’s API key; a VM is counted against the pool’s limits and its ' +
      'sessions run on your own Claude login from your vault.',
  },

  // WORKING A MACHINE FROM YOUR HYPERVISOR once it exists: reboot it, give it
  // longer, change its size, or remove it. Sent to a box that holds the pool
  // it is on, which finds it there by name among the machines this fleet
  // made; only its owner may ask, which the coordinator checks and the box
  // checks again against its own pools. See docs/hypervisors.md.
  vmctl: {
    params: {
      name: { type: 'text', required: true, max: 40, pattern: NAME_RE, shapeName: 'a machine name', describe: 'The machine, as status names it (vm-…).' },
      action: {
        type: 'enum',
        required: true,
        values: ['reboot', 'extend', 'resize', 'stop'],
        describe: '`reboot` restarts it; `extend` gives it `minutes` longer, up to 350 minutes from when it was made; `resize` gives it `cpus` and `memory` (GiB), which restarts it; `stop` removes it with everything on it.',
      },
      minutes: { type: 'int', required: false, min: 5, max: 350, describe: 'For `extend`: how many minutes longer.' },
      cpus: { type: 'int', required: false, min: 1, max: 64, describe: 'For `resize`: vCPUs.' },
      memory: { type: 'int', required: false, min: 1, max: 512, describe: 'For `resize`: memory, in GiB.' },
    },
    mutating: true,
    summary:
      'Work a machine from your own hypervisor: reboot it, extend it (up to 350 minutes from when it was made), resize ' +
      'it (vCPUs and memory, which restarts it), or stop it, which removes it and everything on it. Yours only.',
  },

  // ENDING A RUNNER BEFORE ITS MINUTES RUN OUT (v23). A runner is a GitHub
  // Actions job that sleeps for the minutes it was asked for, and until this
  // nothing could end one early: a machine that turned out to be the wrong
  // one was paid for until its timer ran out.
  //
  // HOW IT ENDS is the run being cancelled, with the asking person's own
  // GitHub connection, the credential that dispatched it (`provision`). The
  // job ending is the runner's disconnect, and the disconnect already retires
  // the host, so nothing else is cleaned up and nothing new can be left behind.
  //
  // SENT TO A PERMANENT BOX, NEVER TO THE RUNNER. The box holds the person's
  // connection; the runner holds none, and a machine asked to end itself
  // would be trusted to say it had.
  //
  // WHICH RUN is the coordinator's to say, never the caller's: `repo` and
  // `run` are read from the runner's enrolment, which GitHub's own job token
  // made, and replace anything that arrived. A caller names the runner and
  // nothing else, so this cannot be pointed at a run in somebody else's
  // repository. On the wire for the reason `provision.repo` is: the box
  // validates every field it is given.
  endrunner: {
    params: {
      runner: {
        type: 'text',
        required: true,
        max: 180,
        pattern: RUNNER_HOST_RE,
        shapeName: 'a runner’s name (gha-…)',
        since: 23,
        describe: 'The runner to end, by its name as status shows it (gha-…). Yours only.',
      },
      repo: {
        type: 'text',
        required: false,
        max: 161,
        pattern: REPO_RE,
        shapeName: 'owner/repo',
        since: 23,
        setBy: 'fleet',
        describe: 'Set by the coordinator from the runner’s enrolment: the repository its job runs in. Anything sent here is replaced.',
      },
      run: {
        type: 'text',
        required: false,
        max: 20,
        pattern: /^\d{1,20}$/,
        shapeName: 'an Actions run id',
        since: 23,
        setBy: 'fleet',
        describe: 'Set by the coordinator from the runner’s enrolment: the Actions run it is. Anything sent here is replaced.',
      },
    },
    mutating: true,
    summary:
      'End a temporary machine now, before its minutes run out: its GitHub Actions run is cancelled with your own ' +
      'GitHub connection, the machine is destroyed and every session on it goes with it. Yours only.',
  },

  // A POOL'S PAGE THROUGH A BOX THAT HOLDS ITS TOKEN, for a phone that cannot
  // reach Xen Orchestra from where it is. docs/manage.md, "From away".
  //
  // `xolook` is what the page reads, done on the box: the methods the token
  // may call, and the pool's hosts, VMs, storage and disks, cut to the fields
  // the page shows. It comes back SEALED to `reply`, a key the phone made for
  // this look, because a map of somebody's network is not the coordinator's
  // to read (the reason the policy job seals its inventory). A fresh key each
  // time is also what makes an old answer worthless: the phone holds only the
  // private half of the one it is waiting for.
  //
  // `xoact` is one of the page's actions, by its Xen Orchestra method and the
  // arguments the page would have sent. Only those methods, and the box checks
  // each argument against the shape that method takes before calling it, under
  // the person's own token: it can do what that token can, which is what the
  // page could do from home, and nothing a box's own sign-in could.
  //
  // What a compromised coordinator gains from forging one is bounded by the
  // same token: it already reaches that box with `start`, and a session there
  // runs where the token is kept. An action is not sealed for that reason, and
  // because what it names (a VM's id and "restart") is less than `status`
  // already tells the coordinator about the machines this fleet made.
  //
  // Only the pool's owner, checked here against the box's report and again by
  // the box against the tokens it holds.
  xolook: {
    params: {
      address: {
        type: 'text',
        required: true,
        max: 260,
        pattern: XO_ADDRESS_RE,
        shapeName: 'a host name or IP address, with an optional port',
        since: 13,
        describe: 'The pool, by the address its token is kept under in your vault.',
      },
      reply: {
        type: 'text',
        required: true,
        max: 87,
        pattern: SEAL_KEY_RE,
        shapeName: 'a P-256 public key',
        since: 13,
        describe: 'What the answer is sealed to: a key the asking phone made for this look.',
      },
    },
    mutating: false,
    summary:
      'Read a pool\u2019s page through a machine that holds its token: the methods your token may call and the ' +
      'pool\u2019s hosts, VMs, storage and disks, sealed to a key of yours. For a phone away from the pool\u2019s ' +
      'network. Yours only; changes nothing.',
  },
  xoact: {
    params: {
      address: {
        type: 'text',
        required: true,
        max: 260,
        pattern: XO_ADDRESS_RE,
        shapeName: 'a host name or IP address, with an optional port',
        since: 13,
        describe: 'The pool, by the address its token is kept under in your vault.',
      },
      method: {
        type: 'enum',
        required: true,
        values: [...XO_ACTIONS],
        since: 13,
        describe: 'The Xen Orchestra method the pool\u2019s page would have called.',
      },
      args: {
        type: 'raw',
        required: true,
        max: 1024,
        since: 13,
        describe: 'Its arguments as a JSON object, as the page sends them: `id` always, and what that method takes beside it.',
      },
    },
    mutating: true,
    summary:
      'Do one of the things a pool\u2019s page offers (start, stop, restart, snapshot, clone, delete or resize a VM, ' +
      'grow a disk, a host into or out of maintenance) through a machine that holds its token, for a phone away ' +
      'from the pool\u2019s network. Under your own token, so it can do what that token can. Yours only.',
  },

  // CHECKING A RUNNER REPOSITORY BEFORE ANYBODY RELIES ON IT, with the asking
  // person's own GitHub connection — so it runs on a host, which is where that
  // connection lives, and never on a runner.
  //
  // It answers the four things that decide whether a dispatch there will
  // work, as data: is it public (Actions minutes on a standard runner are free
  // only there), does the Fleetwright GitHub App reach it, with Actions write,
  // and which of the four runner workflows does it carry. Each is null when
  // this connection cannot tell — a personal token cannot see installations —
  // which is a different answer from "no".
  //
  // Not mutating: two reads against api.github.com and nothing on the box
  // changes. Saving the answer is the coordinator's business, not this verb's.
  runnerrepo: {
    params: {
      repo: {
        type: 'text',
        required: true,
        max: 161,
        pattern: REPO_RE,
        shapeName: 'owner/repo',
        since: 6,
        describe: 'The repository to check, as owner/repo.',
      },
    },
    mutating: false,
    summary:
      'Check a GitHub repository as a place to start temporary machines from, with your own GitHub connection: ' +
      'whether it is public, whether the Fleetwright GitHub App reaches it with Actions write, and which runner ' +
      'workflows (linux, macos, windows, android) it has. Changes nothing.',
  },

  // CHECKING A REPOSITORY FOR A ROLE, before anybody links it — the general
  // form of `runnerrepo`, for the three roles in LINK_ROLES. With the asking
  // person's own GitHub connection, so it runs on a permanent box and never
  // on a runner, and the answer is data: visibility, whether the Fleetwright
  // App reaches it, what this connection can do with its files, and for
  // templates which known shapes it carries. Null is "cannot tell", as in
  // `runnerrepo`, and a different answer from "no".
  //
  // A NEW VERB rather than a `role` on `runnerrepo`. An older host would drop
  // the role, run the runner check on a private archive and refuse it for
  // being private — a wrong answer that looks like a right one — while
  // `unknown_verb` is a true one. Not mutating: reads against api.github.com.
  linkrepo: {
    params: {
      role: {
        type: 'enum',
        required: true,
        values: [...LINK_ROLES],
        since: 11,
        describe: '`archive` (private, where sessions are pushed), `runners` (public, where machines start) or `templates` (either).',
      },
      repo: {
        type: 'text',
        required: true,
        max: 161,
        pattern: REPO_RE,
        shapeName: 'owner/repo',
        since: 11,
        describe: 'The repository to check, as owner/repo.',
      },
    },
    mutating: false,
    summary:
      'Check a GitHub repository for one role with your own GitHub connection: an `archive` has to be private and ' +
      'writable, `runners` public with the runner workflows, `templates` either and readable. Changes nothing; ' +
      'linking is done from the app or PUT /api/linked-repos/{role}.',
  },

  // A CLAUDE TOKEN FOR YOUR RUNNERS, MADE ON A MACHINE YOU PICK.
  //
  // `claude setup-token` is the one way to make the long-lived token a runner
  // signs in with, and it needs a computer with the Claude command on it. A
  // person on a phone has no such thing, and the fleet has several. So the
  // machine runs it in a pane, as it already runs `claude auth login`, and
  // this verb is its two halves:
  //
  //   no `code`        start it; the reply carries the sign-in page's address
  //   `code` + `reply` finish it; the reply carries the token SEALED to
  //                    `reply`, a key only the asking phone holds
  //
  // The phone opens the seal and keeps the token with the minter exactly as a
  // pasted one is kept, so the coordinator relays an address and a ciphertext
  // and never the token. A new verb rather than a parameter on `connect`: an
  // older host answers `unknown_verb`, which strands nothing.
  //
  // `kind: login` makes the whole sign-in `claude auth login` makes, in place
  // of a setup-token, sealed the same way: Remote Control needs it, and it is
  // kept in the person's vault and renewed by the minter alone, so no box
  // holds a refresh token of its own (src/fleet/minter/claude-login.js). A
  // host from before v15 is not handed `kind` and makes a setup-token, which
  // the phone tells from a sign-in by what comes back sealed.
  setuptoken: {
    params: {
      code: { type: 'secret', required: false, max: 512 },
      kind: { type: 'enum', required: false, values: ['token', 'login'], since: 15 },
      reply: {
        type: 'text',
        required: false,
        max: 87,
        pattern: SEAL_KEY_RE,
        shapeName: 'a P-256 public key',
        describe: 'What the token is sealed to: a key only the asking phone holds.',
      },
    },
    mutating: true,
    summary:
      'Make a long-lived Claude token for your runners on one machine: start it to get the sign-in page, then send ' +
      'the code that page shows with a key of yours, and the token comes back sealed to that key.',
  },

  // CAN THIS MACHINE REACH A HYPERVISOR, asked of every permanent machine at
  // once, so the app can offer only the ones that can run its onboarding.
  // docs/hypervisors.md.
  //
  // WHAT A HOST DOES WITH IT is one TLS handshake and one GET of `/signin` at
  // the address, and what comes back is reduced to whether anything answered,
  // whether it looks like Xen Orchestra, the certificate's fingerprint, and
  // what the certificate says and whether it checks out (narrowProbe). A host
  // of this release also asks `ssh-keyscan` at the address on port 22, and
  // when it found no Xen Orchestra there says which SSH host keys
  // answered and whether it could install (`ssh`, narrowSsh): what a pool
  // with no Xen Orchestra is added from. An older host says nothing about
  // SSH, which the phone reads as a machine too old to install, never as one
  // that found nothing. No new parameter, so nothing needs a version.
  // That bounds what a compromised coordinator gains from asking: whether an
  // address on a host's network answers HTTPS or SSH, and with which
  // certificate or host key, which is a port scan one address at a time and
  // nothing a page could carry. Admin only, checked in
  // the coordinator; a new verb, so an older host answers `unknown_verb`.
  xoprobe: {
    params: {
      address: {
        type: 'text',
        required: true,
        max: 260,
        pattern: XO_ADDRESS_RE,
        shapeName: 'a host name or IP address, with an optional port',
        describe: 'Where Xen Orchestra answers: a host name or address, optionally with a port. No scheme, no path.',
      },
      // THROUGH THE PHONE: ask one machine, the relay's, to reach the address
      // over the relay the asking phone holds open, rather than every machine
      // over its own network. The coordinator sends it to that machine only.
      relay: {
        type: 'text',
        required: false,
        max: 24,
        pattern: RELAY_ID_RE,
        shapeName: 'a relay id',
        since: 12,
        describe: 'The relay your phone opened to the address (GET /api/xosetup/relay): the probe goes through it, on the machine it was opened for.',
      },
    },
    mutating: false,
    summary:
      'Ask every permanent machine whether it can reach a Xen Orchestra address, and which certificate answered, ' +
      'so setup runs on one that can.',
  },

  // ONBOARDING A HYPERVISOR, run by one chosen machine. docs/hypervisors.md.
  //
  // FOUR PHASES, one verb, because they are one conversation with one machine
  // and must never be split across two:
  //
  //   begin   the machine makes a key for this job alone and signs it with its
  //           enrolment key, so the phone can tell the key is that machine's
  //           and not one the coordinator put in its place;
  //   run     the admin sign-in, sealed on the phone to that key, so the
  //           coordinator relays ciphertext. The machine opens it, runs the
  //           steps in XOSETUP_STEPS, and keeps nothing of it afterwards;
  //   status  where it has got to, for an app that was closed;
  //   cancel  stop between steps;
  //   policy  for a job whose sealed sign-in asked to change what the fleet
  //           may use rather than to add the pool: the person's choice of
  //           storage, networks, the egress network and limits, sealed to the
  //           same key, after `status` handed them the pool's inventory sealed
  //           to theirs (XOPOLICY_STEPS).
  //
  //   deploy  `begin` for a pool with no Xen Orchestra: `pin` is the SHA-256
  //           of the pool master's SSH host key the person compared, in hex,
  //           and the machine signs the job's key under its own context
  //           (`xodeploy-key`) over it, so a deploy key and a setup key can
  //           never be taken for each other. The sealed `run` that follows
  //           carries the pool master's root password and the admin password
  //           the person chose; the machine installs Xen Orchestra and then
  //           runs the steps above against it (XODEPLOY_STEPS), reporting as
  //           `purpose: deploy`. A phase rather than a parameter, the way
  //           `policy` came: an older host refuses the value it does not
  //           know, loudly, and nothing needs a version.
  //
  //   watchdog  `begin` for adding the reconnect watchdog to a Xen Orchestra
  //           installed without it, through the pool master that runs its
  //           VM: pinned and signed as `deploy` is, under its own context
  //           (`xowatchdog-key`). The sealed `run` carries the pool master's
  //           root password and the address Xen Orchestra answers on, and the
  //           machine runs XOWATCHDOG_STEPS, reporting as `purpose: watchdog`.
  //           Nothing is handed back. A phase for the reason `deploy` is one.
  //
  //   pve     `begin` for setting up a Proxmox VE node for a phone that
  //           cannot reach it (src/fleet/host/pve-setup.js): `address` is the
  //           node's SSH address and `pin` the SHA-256 of its SSH host key the
  //           person compared, in hex, signed under `pvesetup-key`. The sealed
  //           `run` carries the node's root password and the key the line is
  //           sealed back to; the machine runs PVESETUP_STEPS, reporting as
  //           `purpose: pve`, and `status` carries the line sealed once done.
  //           A phase for the reason `deploy` is one.
  //
  //   A RECONNECT is a `begin` and a `run` like any setup's, whose sealed
  //           sign-in says `purpose: 'reconnect'`, as a policy job's says its
  //           own: the machine reconnects Xen Orchestra's servers for a pool
  //           the fleet's token no longer sees, and reports as `purpose:
  //           reconnect` through XORECONNECT_STEPS. Nothing here changes for
  //           it; a machine that can do it says `reconnect` in what `begin`
  //           says it can, and the phone seals nothing to one that does not.
  //
  // PROGRESS ARRIVES AS AN EVENT, `xosetup.progress`, for the job's owner
  // only, and becomes a Live Activity on iOS and an ongoing notification on
  // Android. Its content is step numbers and a phase key, never an address or
  // a name, because a Live Activity update cannot be encrypted.
  //
  // Admin only, checked in the coordinator. A new verb, so an older host
  // answers `unknown_verb` and strands nothing.
  xosetup: {
    params: {
      phase: { type: 'enum', required: true, values: ['begin', 'run', 'status', 'cancel', 'policy', 'deploy', 'watchdog', 'pve'] },
      job: {
        type: 'text',
        required: false,
        max: 16,
        pattern: XOSETUP_JOB_RE,
        shapeName: 'a setup job id',
        describe: 'The job `begin` answered with. Required for every other phase.',
      },
      address: {
        type: 'text',
        required: false,
        max: 260,
        pattern: XO_ADDRESS_RE,
        shapeName: 'a host name or IP address, with an optional port',
        describe: 'Where Xen Orchestra answers, for `begin`.',
      },
      pin: {
        type: 'text',
        required: false,
        max: 64,
        pattern: CERT_PIN_RE,
        shapeName: 'a SHA-256 fingerprint in hex',
        describe:
          'For `begin`: the certificate fingerprint `xoprobe` reported and the person accepted. The machine refuses to ' +
          'send a password to an address that answers with any other. For `deploy`: the SHA-256 of the pool master\'s ' +
          'SSH host key the person compared, in hex; the machine refuses to SSH to a server with any other.',
      },
      sealed: {
        type: 'secret',
        required: false,
        max: 4096,
        describe:
          'For `run`: the admin sign-in, sealed to the key `begin` answered with, as epk.iv.ct. For `policy`: what ' +
          'the person chose, sealed to the same key.',
      },
      // THE PERSON'S ACKNOWLEDGEMENT of a certificate nothing vouches for —
      // self-signed, expired, for another name — after the phone showed them
      // its details and what is wrong with it. Without it the machine stops at
      // `connect` on any certificate that does not check out. It is not what
      // keeps a password from the wrong server, the pin is; it keeps a client
      // that skipped the question from setting up a pool nobody looked at.
      trust: {
        type: 'enum',
        required: false,
        values: ['accepted'],
        describe:
          'For `begin`: `accepted` when the person was shown why the certificate is not trusted and accepted it. ' +
          'Required for any certificate that does not check out.',
      },
      // PLAIN HTTP, ACCEPTED BY A PERSON. Xen Orchestra built from sources
      // serves HTTP on 80 until it is given a certificate, which is the
      // installer's default. With this and no `pin`, the machine sets the pool
      // up over HTTP: the admin sign-in and every later call with the fleet's
      // token cross that network unencrypted, which the phone says in those
      // words before the person can send it. Without it, no pin is a refusal.
      plain: {
        type: 'enum',
        required: false,
        values: ['accepted'],
        describe:
          'For `begin`, with no `pin`: `accepted` when the person was told the sign-in and the fleet\'s token would ' +
          'cross the network unencrypted and chose to go on. The key is then signed over an empty pin.',
      },
      // THROUGH THE PHONE, for `begin`: the job reaches Xen Orchestra over the
      // relay the asking phone holds open, and only over it. The machine opens
      // TLS over the relay itself and holds it to `pin`, so the phone and the
      // coordinator carry ciphertext; plain HTTP is refused over a relay,
      // because there the sign-in would be theirs to read.
      relay: {
        type: 'text',
        required: false,
        max: 24,
        pattern: RELAY_ID_RE,
        shapeName: 'a relay id',
        since: 12,
        describe: 'For `begin`: the relay your phone opened to the address. The job runs on that relay\'s machine and reaches Xen Orchestra through the phone.',
      },
    },
    mutating: true,
    summary:
      'Onboard a Xen Orchestra pool from one machine: begin for a key to seal the admin sign-in to, run with it ' +
      'sealed, then follow its progress. The sign-in is used once and never kept.',
  },

  // A REPOSITORY TOKEN FOR A RUNNER, minted by a permanent box that holds the
  // GitHub App key, for the runner's owner. See src/core/repo-tokens.js for
  // what bounds it and docs/runner-central.md for why it exists.
  //
  // COORDINATOR-ONLY. Nobody calls this: a runner sends a `mint` FRAME, and the
  // coordinator turns it into this verb for its owner's permanent boxes.
  // `dispatch` refuses it from any caller, and the MCP server does not offer
  // it, because a tool that can only ever be refused is noise in a list an
  // agent reads.
  //
  // WHY IT IS SAFE TO ADD, against security.md §6.3: no free text — three
  // values each held to one shape, and none of them reaches a terminal or a
  // model, because the sidecar answers this itself and never builds a command
  // line from it; no identity parameter — whose token is the verified actor,
  // and the box checks that against the GitHub account in `job`; no path; a
  // new verb, so an old host answers `unknown_verb` and is skipped. It DOES
  // produce a credential, so §4.1 names it — and what it produces is sealed to
  // `key`, which is the runner's, so the coordinator relays a token it cannot
  // read.
  mint: {
    params: {
      repo: {
        type: 'text',
        required: true,
        max: 161,
        pattern: REPO_RE,
        shapeName: 'owner/repo',
        describe: 'The repository a runner session asked git credentials for.',
      },
      // The runner's GitHub Actions job token. GitHub signs it; its audience is
      // the binding of `repo` and `key` (src/fleet/seal.js), so it is good for
      // this one request and the box checks it rather than believing anybody.
      job: {
        type: 'text',
        required: true,
        max: 8192,
        pattern: JWT_RE,
        shapeName: 'a GitHub Actions job token',
        describe: 'The runner job\'s own OIDC token, bound to this request.',
      },
      key: {
        type: 'text',
        required: true,
        max: 87,
        pattern: SEAL_KEY_RE,
        shapeName: 'a P-256 public key',
        describe: 'What the token is sealed to: a key only the asking runner holds.',
      },
    },
    mutating: false,
    summary:
      'Mint a one-hour GitHub token for one repository, for a runner the asking person owns, sealed so only that ' +
      'runner can read it. Sent by the coordinator on a runner\'s behalf; refused from anybody else.',
  },

  // A MACHINE'S CLAUDE LOGIN, HANDED BY THE BOX THAT MADE IT, after it joined.
  //
  // It used to travel in the machine's cloud-init drive, which every box
  // holding the pool's token may export through Xen Orchestra until the drive
  // is destroyed after boot (docs/security.md, G14). Now the machine asks once
  // it is enrolled, over its own socket, with the `claude-login` frame a
  // runner sends; the coordinator sends this to the boxes holding the owner's
  // pool, and only the box that made that machine for them answers. It seals
  // the login it holds from the owner's vault to `key`, a key only the
  // machine has, so the coordinator relays what it cannot read.
  //
  // WHOSE: the actor, never a parameter, as `forgetperson` is aimed. Sent by
  // the coordinator and nobody else: dispatch refuses it, and no tool offers
  // it (src/mcp/tools.js COORDINATOR_ONLY). A new verb and no version: a box
  // from before it answers `unknown_verb`, and the coordinator asks the next.
  //
  // THE BOUND IS UNCHANGED. A compromised coordinator can ask for a login
  // sealed to a key of its own for a machine that box made for that person,
  // which it already reaches by starting a session there; the box hands it to
  // a machine once, and only to one it made, by the VM's id, and running.
  vmlogin: {
    params: {
      name: {
        type: 'text',
        required: true,
        max: 15,
        pattern: /^vm-[0-9a-f]{12}$/,
        shapeName: 'a machine name (vm-…)',
        describe: 'The machine asking, as the coordinator named it from its ticket.',
      },
      key: {
        type: 'text',
        required: true,
        max: 87,
        pattern: SEAL_KEY_RE,
        shapeName: 'a P-256 public key',
        describe: 'What the login is sealed to: a key only the asking machine holds.',
      },
    },
    mutating: false,
    summary:
      'Hand a machine made on your pool your Claude login, sealed so only that machine can read it, once it has joined. ' +
      'Sent by the coordinator on the machine\'s behalf, to the box that made it; refused from anybody else.',
  },

  // AN ENGINE SIGNED IN ON THE MACHINE IT RUNS ON (v22, docs/engines.md,
  // "Signing in on the machine"). The box runs the engine's own device-code
  // sign-in for one member and answers with the page and the code; the
  // sign-in the engine then makes is kept in that member's engine home on
  // that box and never leaves it.
  //
  // WHOSE: `member`, and it is signed. A box takes this from exactly who may
  // start a session as that member, checked against the list the minter
  // signed, with a signature or a delegation that names the member, whatever
  // the box's mode (sidecar.js). The coordinator can ask none of the four
  // actions by itself, `status` included, whose answer carries the code.
  //
  // OR NOBODY NAMED, FROM 25: the signer's own. Until 25 an engine was a
  // member's (`start.memberEngines`), and a person signed their own in by
  // naming their own record, which only whoever files members could make.
  // Now a person runs their own engines (`start.engines`), and `member` left
  // out signs the engine in for whoever signed the request, in their own
  // engine home on that box, held to their own signature as a member's is
  // held to a custodian's. Every envelope before 25 named a member, so
  // making it optional changes the meaning of none of them.
  //
  // `engine` IS AN ENUM OF TWO, not every engine there is: Claude Code is
  // signed in through the vault (docs/vault.md), and an engine on an API
  // key has a key and no sign-in (docs/api-engines.md).
  //
  // ONE VERB AND AN `action`, where the workspace has five verbs: all four
  // are one custodian's act on one sign-in under one rule, and docs/intents.md
  // says why that argument does not carry here. Mutating, all of it, so a
  // retried `start` is answered from the box's cache and not made twice.
  //
  // NO SECRET IS A PARAMETER, and none is in an answer: the code a person
  // types is made by the engine on the box and travels back, never in.
  enginesignin: {
    params: {
      member: {
        type: 'text',
        required: false,
        max: 40,
        pattern: MEMBER_ID_RE,
        shapeName: 'a member’s id',
        since: 22,
        describe:
          'The member whose engine this is, by id (fleet_members lists them). You must be that person, or one of the ' +
          'member’s custodians, and the request must be signed by you or sent under a grant that names this member. ' +
          'Leave it out to sign in your own engine, for the sessions you start without a member.',
      },
      engine: {
        type: 'enum',
        required: true,
        values: ['codex', 'opencode'],
        since: 22,
        describe:
          'codex signs Codex in to a ChatGPT account. opencode signs OpenCode in to GitHub Copilot. ' +
          'Name a machine that runs it with `host`.',
      },
      action: {
        type: 'enum',
        required: true,
        values: ['start', 'status', 'cancel', 'signout'],
        since: 22,
        describe:
          'start asks the engine for a sign-in page and a code that lasts 15 minutes, and answers with both: open the ' +
          'page, enter the code, then ask status until it says how it ended. A second start while one waits answers ' +
          'with the one waiting. cancel stops an attempt. signout has the engine remove its sign-in on that machine.',
      },
      // WHAT THE ANSWER IS SEALED TO, by a phone. In the params, so it is in
      // what the phone signs and the coordinator cannot put a key of its own
      // there. With it the box says nothing readable of the page, the code
      // or the account: it seals them, signed, to this key (sidecar.js,
      // #signAnswer). With v22 and not after it: no box has spoken a 22
      // without it.
      reply: {
        type: 'text',
        required: false,
        max: 87,
        pattern: SEAL_KEY_RE,
        shapeName: 'a P-256 public key',
        since: 22,
        describe:
          'What the answer is sealed to: a key the asking phone made for this one request. With it, the page, the ' +
          'code and who is signed in come back sealed and signed by the machine, and nothing of them in the clear.',
      },
    },
    mutating: true,
    summary:
      'Sign Codex or OpenCode in for one member, or for yourself, on the machine it runs on, with the engine’s own ' +
      'device code. The sign-in is made and kept on that machine; no token is sent or returned. ' +
      'For a member, only who may start a session as the member may; for yourself, only you. On a permanent machine ' +
      'that runs the engine.',
  },
});

/** @param {string} verb */
export function isMutating(verb) {
  return VERBS[verb]?.mutating === true;
}

/**
 * @typedef {object} Intent
 * @property {number} v
 * @property {'intent'} kind
 * @property {string} id
 * @property {string} verb
 * @property {Record<string, string|number>} params
 * @property {number} issuedAt
 * @property {string} [actor]
 * @property {string} [sig]  a device's signature over the intent (intent-signature.js)
 * @property {string} [kid]  the id of the key that made it
 * @property {{ grant: any, sig: string, kid: string }} [delegation]  what the
 *   person signed earlier to let the coordinator send this in their name
 *   (intent-signature.js, checkDelegation)
 */

/**
 * @typedef {{ ok: true, intent: Intent }} ValidOk
 * @typedef {{ ok: false, code: string, error: string }} ValidErr
 */

/**
 * The params half of validation, on its own.
 *
 * FACTORED OUT BECAUSE THE COORDINATOR NEEDS IT BEFORE IT HAS AN ENVELOPE.
 * `buildIntent` THROWS on a malformed intent, which is right for a programming
 * error inside the coordinator and wrong for the case that actually happens: a
 * caller posting `params: {session: "x"}` to /api/intent. That threw out of
 * `dispatch`, past every handler, and became a Cloudflare error page — the
 * "error code: 1101" a beta tester hit twice and read as the fleet being down.
 * It was their typo, and retrying could never have worked.
 *
 * @param {string} verb
 * @param {unknown} params
 * @returns {{ ok: true, params: Record<string, string|number> }
 *   | { ok: false, code: string, error: string }}
 */
export function checkParams(verb, params) {
  const spec = VERBS[verb];
  if (!spec) return { ok: false, code: 'unknown_verb', error: `unknown verb ${JSON.stringify(String(verb).slice(0, 40))}` };
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return { ok: false, code: 'bad_params', error: 'params must be a JSON object' };
  }

  /** @type {Record<string, string|number>} */
  const clean = {};
  for (const [key, value] of Object.entries(params)) {
    const ps = spec.params[key];
    if (!ps) {
      // AND WHAT IT DOES TAKE. The old message named the mistake and not the
      // fix, so a caller who guessed `session` was told `status takes no
      // parameter "session"` and had to go and read a schema to learn the word
      // is `name`. Listing the declared parameters costs nothing: whoever sees
      // this already named the verb, so it reveals nothing they did not have.
      //
      // Deliberately unlike the unknown_verb message above, which does NOT list
      // the verb set — that reply can travel to somebody who was guessing.
      const takes = Object.keys(spec.params);
      return {
        ok: false,
        code: 'bad_params',
        error:
          `${verb} takes no parameter "${key.slice(0, 40)}"` +
          (takes.length ? ` — it takes: ${takes.join(', ')}` : ' — it takes none'),
      };
    }
    const checked = checkParam(verb, key, ps, value);
    if (checked.ok === false) return checked;
    clean[key] = checked.value;
  }
  for (const [key, ps] of Object.entries(spec.params)) {
    if (ps.required && clean[key] === undefined) {
      return { ok: false, code: 'bad_params', error: `${verb} requires "${key}"` };
    }
  }
  return { ok: true, params: clean };
}

/**
 * Validate one envelope off the wire.
 *
 * Unknown parameters are REJECTED rather than ignored. Ignoring them is the
 * friendlier default and the wrong one here: a parameter the host silently
 * drops is a coordinator and a host that disagree about what a command means,
 * and the whole point of a fixed verb set is that they cannot.
 *
 * @param {unknown} raw
 * @param {{ now?: number, maxSkewMs?: number }} [opts] maxSkewMs bounds replay;
 *   omit it where the transport already guarantees freshness.
 * @returns {ValidOk | ValidErr}
 */
export function validateIntent(raw, { now = Date.now(), maxSkewMs = 0 } = {}) {
  /** @param {string} code @param {string} error @returns {ValidErr} */
  const bad = (code, error) => ({ ok: false, code, error });

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return bad('bad_envelope', 'intent must be a JSON object');
  }
  const env = /** @type {Record<string, unknown>} */ (raw);

  // `isRescue` is the ONE exemption, and it is an exemption from the number
  // rather than from validation: everything below still runs, so a rescue
  // envelope with a bad id or a bad `restart` value is refused exactly as any
  // other envelope would be. See RESCUE_VERB.
  // A RANGE, NOT A POINT — but still a real boundary. An envelope inside
  // [PROTOCOL_MIN, PROTOCOL_VERSION] is understood (an older one is a subset of a
  // current one; see PROTOCOL_MIN); one outside it is refused as loudly as a
  // mismatch always was. `isRescue` is still the ONE exemption from the number,
  // for a box that has drifted BELOW the floor — its own repair must still reach
  // it. Everything below this line runs on a rescue envelope too, so a bad id or
  // a bad `restart` is refused exactly as in any other envelope.
  if (
    !isRescue(env) &&
    (typeof env.v !== 'number' || env.v < PROTOCOL_MIN || env.v > PROTOCOL_VERSION)
  ) {
    const span = PROTOCOL_MIN === PROTOCOL_VERSION ? `${PROTOCOL_VERSION}` : `${PROTOCOL_MIN}..${PROTOCOL_VERSION}`;
    return bad('unsupported_version', `unsupported protocol version ${JSON.stringify(env.v)}, this host speaks ${span}`);
  }
  if (env.kind !== 'intent') {
    return bad('bad_envelope', `not an intent: kind=${JSON.stringify(env.kind)}`);
  }
  if (typeof env.id !== 'string' || !ID_RE.test(env.id)) {
    return bad('bad_envelope', 'id must be an idempotency key of 8-128 characters from [A-Za-z0-9._:-]');
  }
  if (typeof env.verb !== 'string' || !Object.prototype.hasOwnProperty.call(VERBS, env.verb)) {
    // Deliberately does not list the valid verbs: this reply may travel back to
    // whoever sent it, and the verb set is not a secret but it is not an
    // invitation either.
    return bad('unknown_verb', `unknown verb ${JSON.stringify(String(env.verb).slice(0, 40))}`);
  }
  const spec = VERBS[env.verb];

  if (env.actor !== undefined && (typeof env.actor !== 'string' || !ACTOR_RE.test(env.actor))) {
    return bad('bad_envelope', 'actor must be a short id like "you@example.com"');
  }

  if (!Number.isSafeInteger(env.issuedAt)) {
    return bad('bad_envelope', 'issuedAt must be an epoch-millisecond integer');
  }
  if (maxSkewMs > 0 && Math.abs(now - /** @type {number} */ (env.issuedAt)) > maxSkewMs) {
    return bad('stale', `issuedAt is more than ${maxSkewMs}ms from now`);
  }

  const params = env.params === undefined ? {} : env.params;
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return bad('bad_params', 'params must be a JSON object');
  }

  const shaped = checkParams(env.verb, params);
  if (shaped.ok === false) return shaped;
  const clean = shaped.params;

  // A DEVICE'S SIGNATURE, carried and never required here: what it is worth is
  // the box's to decide against the minter's key list (intent-signature.js,
  // docs/signed-intents.md). Kept only whole and well formed, both or neither,
  // so a box never checks half of one. A box from before them ignores both.
  const signed = typeof env.sig === 'string' && SIG_RE.test(env.sig) && typeof env.kid === 'string' && KID_RE.test(env.kid);
  // A DELEGATION, carried the same way: only whole and in shape, never
  // required here, and worth what the box finds it covers.
  const delegation = signed ? null : delegationShape(env.delegation);

  return {
    ok: true,
    intent: {
      // The version this envelope was ACCEPTED at, preserved rather than
      // relabelled to PROTOCOL_VERSION — with a range, an envelope validated at
      // an older version is still that version, and stamping today's number over
      // it would erase the one fact a reply might carry. `env.v` is an integer
      // here (in range, or a rescue integer), so this is always well-formed.
      v: /** @type {number} */ (env.v),
      kind: 'intent',
      id: env.id,
      verb: env.verb,
      params: clean,
      issuedAt: /** @type {number} */ (env.issuedAt),
      ...(env.actor ? { actor: /** @type {string} */ (env.actor) } : {}),
      ...(signed ? { sig: /** @type {string} */ (env.sig), kid: /** @type {string} */ (env.kid) } : {}),
      ...(delegation ? { delegation } : {}),
    },
  };
}

/**
 * @param {string} verb @param {string} key @param {ParamSpec} ps @param {unknown} value
 * @returns {{ ok: true, value: string|number } | ValidErr}
 */
function checkParam(verb, key, ps, value) {
  /** @param {string} error @returns {ValidErr} */
  const bad = (error) => ({ ok: false, code: 'bad_params', error });

  if (ps.type === 'name') {
    if (typeof value !== 'string' || !NAME_RE.test(value)) {
      return bad(
        `${verb}.${key} must start with a letter or digit and contain only letters, digits, "-" and "_" (max 40)`,
      );
    }
    return { ok: true, value };
  }
  if (ps.type === 'enum') {
    if (typeof value !== 'string' || !(ps.values || []).includes(value)) {
      return bad(`${verb}.${key} must be one of ${(ps.values || []).join(', ')}`);
    }
    return { ok: true, value };
  }
  if (ps.type === 'text') {
    const r = cleanText(value, { max: ps.max, label: `${verb}.${key}` });
    if (!r.ok) return bad(r.error);
    // THE SHAPE, when a value has only one. Checked after cleaning so what is
    // matched is what is kept, and the refusal names the shape rather than
    // quoting the value back.
    if (ps.pattern && !ps.pattern.test(r.value)) return bad(`${verb}.${key} is not in the form ${ps.shapeName || 'expected'}`);
    return { ok: true, value: r.value };
  }
  if (ps.type === 'raw') {
    // A FILE IS NOT PROSE. cleanText collapses runs of whitespace and strips
    // control characters, which is right for a title and catastrophic for
    // content: it would reindent somebody's source, join their blank lines, and
    // hand back a file they did not write while reporting success.
    //
    // So this is bounded and otherwise untouched. The one exception is a NUL,
    // which truncates the value for anything written in C — what gets validated
    // and what gets stored would be different strings.
    if (typeof value !== 'string') return bad(`${verb}.${key} must be text`);
    // COUNTED WITH TextEncoder, NOT Buffer. This table runs in the coordinator
    // Worker too, and the Worker has no Node compatibility flag, so `Buffer`
    // is not defined there: every start carrying v7's `task` threw a
    // ReferenceError and came back as a 500 from the coordinator. TextEncoder
    // is in workerd, Node and browsers alike, and counts the same UTF-8 bytes.
    if (UTF8.encode(value).length > (ps.max ?? 256 * 1024)) {
      return bad(`${verb}.${key} is larger than ${bytesSaid(ps.max ?? 256 * 1024)}`);
    }
    if (value.includes('\0')) return bad(`${verb}.${key} contains a null byte`);
    // WORDS THAT WILL BE TYPED (protocol 34): no character that is a key.
    if (ps.typed) {
      const problem = messageProblem(value, `${verb}.${key}`);
      if (problem) return bad(problem);
    }
    // A list that may be empty, which `text` cannot be (boxengines): held to
    // its one shape as a `text` is, and kept as it came.
    if (ps.pattern && !ps.pattern.test(value)) return bad(`${verb}.${key} is not in the form ${ps.shapeName || 'expected'}`);
    return { ok: true, value };
  }
  if (ps.type === 'secret') {
    // NOT cleanText. That collapses whitespace and strips control characters,
    // which would silently hand a MODIFIED credential to a provider and turn
    // "your token is wrong" into a mystery. A credential is either exactly
    // what was minted or it is refused.
    //
    // The refusal never quotes the value — not a prefix, not a length beyond
    // "too long". This error string travels back to the caller and, on the
    // way, past every log line between here and the pane.
    if (typeof value !== 'string' || !value.length) return bad(`${verb}.${key} is required`);
    if (value.length > (ps.max ?? 4096)) return bad(`${verb}.${key} is longer than a credential should be`);
    // Printable ASCII, no whitespace, no quote or backslash — matching
    // src/core/connectors.js. Anything else is a paste that caught half the
    // page, which is what login.js already says about the authorization code.
    if (!/^[\x21-\x7e]+$/.test(value) || /['"\\]/.test(value)) {
      return bad(`${verb}.${key} does not look like a credential — send just the token or code itself`);
    }
    // AND IT MAY NOT BEGIN WITH A DASH. fleetwright's parser reads any token
    // matching `-word` as a FLAG, so a credential starting with one would stop
    // being an argument at all — and, worse, a value like `--host` would be
    // read as the flag that selects the box's shared row. No provider issues a
    // token that starts with a dash; a caller sending one is not pasting a
    // credential.
    if (/^[-\u2013\u2014]/.test(value)) {
      return bad(`${verb}.${key} does not look like a credential — send just the token or code itself`);
    }
    return { ok: true, value };
  }
  // 'int'
  if (!Number.isSafeInteger(value)) return bad(`${verb}.${key} must be an integer`);
  const n = /** @type {number} */ (value);
  if (ps.min !== undefined && n < ps.min) return bad(`${verb}.${key} must be at least ${ps.min}`);
  if (ps.max !== undefined && n > ps.max) return bad(`${verb}.${key} must be at most ${ps.max}`);
  return { ok: true, value: n };
}

/**
 * Build an intent the coordinator can send.
 *
 * `id` is required rather than generated here. An idempotency key that this
 * function mints is a new key on every retry, which makes it decoration: the
 * point is that the RETRY of a `start` carries the key the first attempt did,
 * so the host can recognise it. Whoever owns the retry owns the key.
 *
 * `speaks` is the protocol the RECIPIENT reports, and it is honoured for one
 * envelope only: a rescue `update` aimed at a host that is behind. That host is
 * running code from before RESCUE_VERB existed, so it will check the number no
 * matter what this file says — the only way its own repair reaches it is for
 * the coordinator to say the number it is waiting for. The envelope is built
 * and validated at PROTOCOL_VERSION first and only then re-stamped, so what
 * goes out is a well-formed intent by today's rules that happens to be labelled
 * with yesterday's version. That is true, because for this shape the two are
 * the same envelope.
 *
 * NOT honoured when the host is AHEAD. A box on a newer protocol than the fleet
 * does not need pulling — the coordinator is the thing that is behind, and
 * telling the box to update would be the fleet prescribing its own symptom.
 *
 * @param {{ id: string, verb: string, params?: Record<string, string|number>, actor?: string, issuedAt?: number, speaks?: unknown, sig?: string, kid?: string,
 *   delegation?: { grant: any, sig: string, kid: string } }} opts
 * @returns {Intent}
 */
export function buildIntent({ id, verb, params = {}, actor, issuedAt = Date.now(), speaks = null, sig = undefined, kid = undefined, delegation = undefined }) {
  // The version to SPEAK: the highest both ends understand. No higher than our
  // own, no higher than the host's reported max, and never below our own floor —
  // a host under the floor is reachable only by the rescue re-stamp below.
  // `speaks` absent (no health yet) means assume current; a genuinely old host
  // then refuses and gets the degraded/rescue treatment, as it did before.
  const hostMax = Number.isInteger(speaks) ? Number(speaks) : PROTOCOL_VERSION;
  const target = Math.max(PROTOCOL_MIN, Math.min(PROTOCOL_VERSION, hostMax));

  // Omit any param NEWER than the version we are speaking: an older host must
  // never be handed a param its code predates. An optional new param (the common
  // case — `profile`, and later `secret`) just leaves the host running the verb
  // without the new capability; a REQUIRED one cannot be satisfied by that host,
  // and that is refused here with a sentence a person can act on rather than sent
  // and rejected as `bad_params` on the far side.
  const spec = VERBS[verb];
  /** @type {Record<string, string|number>} */
  const spoken = {};
  for (const [k, v] of Object.entries(params)) {
    const since = spec?.params?.[k]?.since ?? 0;
    if (since > target) {
      if (spec?.params?.[k]?.required) {
        throw new Error(
          `this host speaks protocol ${hostMax} and ${verb}.${k} needs ${since} — update the host, then retry`,
        );
      }
      continue; // optional and too new for this host: drop it, keep the verb
    }
    spoken[k] = v;
  }

  const intent = {
    v: target,
    kind: /** @type {'intent'} */ ('intent'),
    id,
    verb,
    params: spoken,
    issuedAt,
    ...(actor ? { actor } : {}),
    ...(sig && kid ? { sig, kid } : delegation ? { delegation } : {}),
  };
  const checked = validateIntent(intent);
  if (checked.ok === false) throw new Error(`refusing to send a malformed intent: ${checked.error}`);
  // BELOW-FLOOR RESCUE, unchanged in spirit: a host older than our floor will
  // check the number no matter what, so its own repair reaches it only if we
  // label the envelope with the version it waits for. Only for the frozen rescue
  // shape, and only for a host beneath the floor — a host within the range is
  // already spoken its own version above and needs no re-stamp.
  if (Number.isInteger(speaks) && Number(speaks) < PROTOCOL_MIN && isRescue(checked.intent)) {
    return { ...checked.intent, v: /** @type {number} */ (speaks) };
  }
  return checked.intent;
}
