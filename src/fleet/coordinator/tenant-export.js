// A fleet's rows, as one JSON document its admin can keep somewhere else.
//
// WHY IT EXISTS. Before Eli's fleet is switched to being one tenant of many
// (CONTRACT-T §7), its admin takes a copy of it that does not live on
// Cloudflare; and any tenant may ask for theirs (§6). So this is every row
// the fleet's object keeps, as it keeps it, less what would make the copy a
// key to the fleet.
//
// IT HOLDS NO SECRET, and that is decided row kind by row kind, here, rather
// than by guessing from field names. A credential is kept only as a hash, and
// a hash of a 32-byte secret is not something anybody recovers the secret
// from, but a copy of the fleet that carries them is a copy that has to be
// kept like a credential store. Without them it is a list of people, machines
// and settings. Every kind the object writes is named below as exported or
// withheld (test/tenant-export.test.js reads fleet-do.js for the list), and a
// row of a kind nobody named is withheld and said, so a new store with a
// secret in it is left out of the copy until somebody decides it belongs.

import { MEMBERS_PREFIX } from './org-members.js';
import { TASKS_PREFIX } from './org-tasks.js';
import { SPEND_PREFIX, APPROVALS_PREFIX } from './org-budgets.js';
import { CUSTODY_PREFIX } from './org-custody.js';
import { OPAUDIT_PREFIX, OPAUDIT_KEPT_PREFIX, OPAUDIT_ADMIN_PREFIX } from './operator.js';

/** The row a fleet's object keeps about which fleet it is (worker/src/fleet-do.js). */
export const TENANT_SELF = 'tenant:self';

/**
 * Rows copied as they are kept, or through a function that takes out the
 * part that is a credential.
 *
 * @type {Record<string, true | ((value: any) => any)>}
 */
const EXPORTED = {
  [TENANT_SELF]: true,
  // Machines and the public keys they prove themselves with. Public by
  // design: a host's private key never leaves it.
  hostIds: true,
  // Who holds a device credential, and who is admin. The hash each was
  // issued against is the credential, and stays behind. The Apple user id a
  // credential was bought with goes along, so a fleet restored from this
  // still finds the person when Apple says they withdrew (core.js
  // withdrawnAtApple).
  clients: (rows) => (Array.isArray(rows) ? rows.map(({ secretHash, ...client }) => client) : rows),
  firstAdminUsed: true,
  runnerRepos: true,
  linkedRepos: true,
  runnerStarts: true,
  routing: true,
  spawning: true,
  budgetSettings: true,
  approvalSeq: true,
  taskSeq: true,
  custodyAt: true,
  vmStandby: true,
  pushLimits: true,
  xoWatchdogs: true,
  removals: true,
  // What people signed for the fleet to do in their name. A signature is
  // evidence, not a key: it authorises only what it says.
  delegations: true,
  decide: true,
  invites: true,
  // MCP clients that registered: public clients, with PKCE, holding no secret.
  mcpClients: true,
  events: true,
  // Who may sign in and the fleet's name, where it keeps its own
  // (fleet-settings.js): addresses and domains, the list the admins edit.
  settings: true,
  // The address the operator named as a recovery admin: a name, never a
  // credential (operator.js).
  recoveryAdmin: true,
  // Which machines and devices came by the old address and the new since the
  // legacy fleet's move (moving.js): ids and times, nothing that signs in.
  legacySeen: true,
  // How many things the operator has done to this fleet; each is a row of its
  // own under `opaudit:`, or `opauditk:` for one that is kept until it is old
  // (operator.js auditKept), exported for the admins to keep (CONTRACT-T §4.4).
  opauditSeq: true,
  // And how many of them are kept rows, the count that caps them (MAX_OPAUDIT_KEPT).
  opauditKeptN: true,
  // And how many are an admin's or the clock's, grants, revokes and
  // expiries, under `opauditg:`, the count that caps those (MAX_OPAUDIT_ADMIN).
  opauditAdminN: true,
  // Suspended or not, a deletion asked for or scheduled and who confirmed it,
  // and when the operator made the fleet (lifecycle.js): times and addresses.
  lifecycle: true,
  // The GitHub organizations the fleet mints into, who added each and when
  // (mint-owners.js): names, never the token that proved it, which is not kept.
  mintOwners: true,
  // Operator access while it is on (operator.js): the grant an admin's phone
  // signed, its signature and the phone's public key, kept as evidence. No
  // secret: a signature proves who allowed it, and opens nothing.
  operatorGrant: true,
};

/** Row kinds kept one key each, under a prefix. */
const EXPORTED_PREFIXES = [MEMBERS_PREFIX, TASKS_PREFIX, SPEND_PREFIX, APPROVALS_PREFIX, CUSTODY_PREFIX, OPAUDIT_PREFIX, OPAUDIT_KEPT_PREFIX, OPAUDIT_ADMIN_PREFIX];

/**
 * Rows left out, and why: each is a credential, the hash of one, or a
 * live single-use code, and none is something a copy needs.
 *
 * @type {Record<string, string>}
 */
export const WITHHELD = {
  spentTokens: 'hashes of the sign-in tokens already spent, kept only so none is spent twice',
  boxSignIns: 'hashes of GitHub codes handed to boxes in the last ten minutes',
  runnerTokens: 'the hashes runner credentials are checked against',
  runnerTickets: 'the hashes dispatch tickets are checked against, each good for under an hour',
  enrollment: 'pins waiting to be typed, each one a way into this fleet for ten minutes',
  joinTokens: 'join tokens waiting to be spent, as hashes, each a way for one named machine into this fleet for up to a week, and the spent ones remembered so a copy is noticed',
  xosetups: 'the tokens build machines report with while they are being made',
  holderJoins: 'machines waiting for their owner to approve them, with the proofs they sent',
  devices: 'the addresses notifications are sent to; each phone gives its own again when it next opens',
  // The push relay's sender identity (#2008, src/fleet/relay/registrar.js):
  // the private key this fleet signs to push-apn-relay with, and where its
  // registration stands. A copy holding it could push as this fleet.
  pushRelay: 'this fleet’s key with the push relay',
  grantNonces: 'the nonces of operator grants already used, kept only so none is used twice',
};

/**
 * @param {string} key
 * @returns {true | ((value: any) => any) | null}
 */
function exportedAs(key) {
  if (Object.hasOwn(EXPORTED, key)) return EXPORTED[key];
  return EXPORTED_PREFIXES.some((p) => key.startsWith(p)) ? true : null;
}

/**
 * The copy: every exported row, and the name of every row left out with
 * why, so what is missing is said rather than discovered.
 *
 * @param {Iterable<[string, unknown]>} entries every row the object keeps
 * @returns {{ rows: Record<string, unknown>, withheld: Array<{ key: string, why: string }> }}
 */
export function exportRows(entries) {
  /** @type {Record<string, unknown>} */
  const rows = {};
  /** @type {Array<{ key: string, why: string }>} */
  const withheld = [];
  for (const [key, value] of entries) {
    const as = exportedAs(key);
    if (as === true) rows[key] = value;
    else if (as) rows[key] = as(value);
    else withheld.push({ key, why: Object.hasOwn(WITHHELD, key) ? WITHHELD[key] : 'a kind of row this export does not know, so it is not copied' });
  }
  return { rows, withheld };
}

/** Every row kind named here, exported or withheld, for the test that holds fleet-do.js to it. */
export const NAMED = new Set([...Object.keys(EXPORTED), ...Object.keys(WITHHELD)]);
