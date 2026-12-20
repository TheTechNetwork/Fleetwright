// The operator, as a fleet sees it: who runs the coordinator that holds
// several fleets, and what that person may do to one (CONTRACT-T §4).
//
// NOT AN ADMIN OF ANYTHING. The operator deploys the Workers and holds the
// Cloudflare account, and from `ops.<domain>` may list the fleets, by counts
// and times only, and name a recovery admin for a fleet that has asked for
// one. Naming one grants the operator nothing: the named person must still
// sign in through a real issuer, as anybody does, and only then is made an
// admin, once. Everything the operator does to a fleet is written into that
// fleet's own record (`opaudit:` rows) and said to its admins' phones, by the
// fleet's object, so a fleet hears it from itself.
//
// THE HONEST LIMIT (§4.6). This is enforced by code the operator deploys, so
// it is a promise kept by the same party it binds. What it buys is that
// nothing happens to a fleet quietly, and that the record of it is the
// fleet's, readable by its admins in its export.

/**
 * The header the Worker puts on a request it makes for the operator, and
 * deletes from every request that arrives from outside (worker.js toObject),
 * so a fleet's object knows the operator is asking and who.
 */
export const OPERATOR_HEADER = 'x-fleetwright-operator';

/** One row per thing the operator did to this fleet, numbered, under this prefix. */
export const OPAUDIT_PREFIX = 'opaudit:';

/**
 * THE OPERATOR'S ROWS THAT ARE KEPT, under a prefix of their own: whatever
 * the operator changed. These leave by age, or past MAX_OPAUDIT_KEPT of
 * them; the count that flushes the oldest plain rows counts reads and
 * refusals alone, so an operator reading a fleet as fast as it answers
 * pushes out nothing an admin would look for.
 */
export const OPAUDIT_KEPT_PREFIX = 'opauditk:';

/**
 * WHAT AN ADMIN OR THE CLOCK DID, a grant, a revoke, an expiry, under a
 * prefix and a cap of their own (MAX_OPAUDIT_ADMIN). No operator writes one,
 * so no run of operator actions, however long, pushes out the row that
 * says who let the operator in (third server review, the kept record).
 */
export const OPAUDIT_ADMIN_PREFIX = 'opauditg:';

/** What an admin or the clock did: kept whatever it said, since no operator can make one. */
const ADMIN_ROUTES = new Set(['grant', 'revoke', 'expired']);

/** The operator's own actions on a fleet, kept when they took effect. */
const OPS_ROUTES = new Set(['init', 'suspend', 'unsuspend', 'delete', 'cancel-delete', 'recovery-admin']);

/**
 * The results that mean something changed. A refusal, "already", "none" or
 * a bad request changed nothing, and is a row like a read: collapsed, and
 * flushed by count, so an operator cannot fill the kept rows by asking for
 * what they may not do (second server review, item 7).
 */
const EFFECTS = new Set(['ok', 'named', 'invited', 'not_invited', 'done', 'scheduled', 'cancelled']);

/** The name every request that matches no route is written under, so a flood of made-up paths is one row. */
export const UNROUTED = 'unknown';

/**
 * Which of the three a row is. `admin`: what an admin's grant or revoke or
 * the clock wrote, kept under OPAUDIT_ADMIN_PREFIX; a grant refused as
 * malformed changed nothing and is `plain`. `kept`: whatever the operator
 * did that took effect, a Look-and-fix route answered ok or one of the
 * operator's own actions on the fleet that changed it. `plain`: every read
 * and every refusal.
 *
 * @param {{ route: string, result?: string }} row
 * @returns {'admin'|'kept'|'plain'}
 */
export function auditKind(row) {
  if (ADMIN_ROUTES.has(row.route)) return String(row.result).startsWith('bad_grant') ? 'plain' : 'admin';
  if (!EFFECTS.has(String(row.result))) return 'plain';
  if (OPS_ROUTES.has(row.route)) return 'kept';
  const routed = /** @type {string} */ (row.route).split(' ');
  return routed.length === 2 && OPERATOR_ROUTES.fix.includes(row.route) && routed[0] !== 'GET' ? 'kept' : 'plain';
}

/**
 * Is this row one that stays until it is old, or until its cap? Anything
 * but a read or a refusal (auditKind).
 *
 * @param {{ route: string, result?: string }} row
 */
export function auditKept(row) {
  return auditKind(row) !== 'plain';
}

/**
 * HOW AN ANSWER TO THE OPERATOR ENDED, as the record writes it: `ok` only
 * when it did what was asked. A 200 whose body says `ok: false`, as an
 * intent's does when the host refused it or is not there, is that refusal's
 * code, and so is a host's own reply that says it did not; written as `ok`,
 * a refused intent was a kept row, and two thousand of them pushed out
 * everything before them (third server review).
 *
 * @param {number} status the HTTP status @param {any} said the parsed body, or null
 */
export function auditResult(status, said) {
  const code = (/** @type {any} */ e) => (typeof e?.code === 'string' && e.code ? e.code : null);
  if (!(status >= 200 && status < 300)) return code(said?.error) ?? String(status);
  if (said?.ok === false) return code(said?.error) ?? 'refused';
  if (said?.reply && typeof said.reply === 'object' && said.reply.ok === false) return code(said.reply.error) ?? 'refused';
  return 'ok';
}

/** Rows for the same read or refusal within this long are one row, with a count. */
export const OPAUDIT_COLLAPSE_MS = 60_000;

/**
 * The most used grant nonces a fleet remembers, each only until its grant
 * would have ended. Grants are an admin's, made by hand, so this is weeks of
 * them; past it the ones ending soonest go first.
 */
export const MAX_GRANT_NONCES = 256;

/** The most operator requests one fleet answers in a minute; beyond it, 429. */
export const OPERATOR_PER_MINUTE = 120;

/** The most rows a fleet keeps, oldest out first (CONTRACT-T §4.4). */
export const MAX_OPAUDIT_ROWS = 5_000;

/**
 * THE MOST KEPT ROWS, oldest out first: a backstop under the 400 days, so no
 * run of grants or changes, however long, grows a fleet's storage without end.
 */
export const MAX_OPAUDIT_KEPT = 2_000;

/**
 * NO KEPT ROW OF THE OPERATOR'S GOES YOUNGER THAN THIS, whatever the count.
 * At MAX_OPAUDIT_KEPT with the oldest still younger, the operator is refused
 * any change, 429 `record_full`, rather than a change pushing out the
 * record of an earlier one: otherwise an operator making changes as fast as
 * the limit allows rewrote its own record in about half an hour.
 */
export const OPAUDIT_KEPT_MIN_AGE_MS = 30 * 24 * 3600_000;

/**
 * THE MOST ADMIN ROWS, grants, revokes and expiries, oldest out first. A
 * grant is made by hand on a phone, so this is years of them; the bound is
 * there so storage still has one.
 */
export const MAX_OPAUDIT_ADMIN = 1_000;

/** How long a row is kept: 400 days (CONTRACT-T §4.4). */
export const OPAUDIT_RETENTION_MS = 400 * 24 * 3600_000;

/** Rows looked at, oldest first, each time one is written: more than one is added, so the sweep keeps pace. */
export const OPAUDIT_SWEEP = 8;

/**
 * The operators' addresses, from FLEETWRIGHT_OPERATORS: whole addresses only.
 * A domain would make everybody at it an operator, which is never meant.
 *
 * @param {unknown} raw
 * @returns {string[]}
 */
export function operatorsFrom(raw) {
  return String(raw ?? '')
    .split(/[,\s]+/)
    .map((a) => a.trim().toLowerCase())
    .filter((a) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a));
}

/** The prefix each kind of row is written under (auditKind). */
export const AUDIT_PREFIXES = Object.freeze({ plain: OPAUDIT_PREFIX, kept: OPAUDIT_KEPT_PREFIX, admin: OPAUDIT_ADMIN_PREFIX });

/**
 * The row key for the `seq`th thing, zero-padded so the rows list oldest first,
 * under its kind's prefix (auditKind); `true` is the operator's kept rows.
 *
 * @param {number} seq @param {boolean|'admin'|'kept'|'plain'} [kind]
 */
export function auditKey(seq, kind = false) {
  const k = kind === true ? 'kept' : kind === false ? 'plain' : kind;
  return `${AUDIT_PREFIXES[k]}${String(seq).padStart(10, '0')}`;
}

/**
 * Which operator the Worker says is asking, or null when the header is not
 * one it could have written.
 *
 * @param {string|null} value
 * @returns {{ email: string }|null}
 */
export function readOperatorHeader(value) {
  if (typeof value !== 'string') return null;
  try {
    const told = JSON.parse(value);
    const email = typeof told?.email === 'string' ? told.email.trim().toLowerCase() : '';
    return /^[^@\s]+@[^@\s]+$/.test(email) ? { email } : null;
  } catch {
    return null;
  }
}

/**
 * Which of the oldest rows to delete: past the count, or past their age.
 *
 * @param {Array<[string, any]>} oldest the oldest rows, oldest first
 * @param {number} seq the number of the row just written
 * @param {number} now
 * @returns {string[]}
 */
export function auditSweep(oldest, seq, now) {
  const floor = seq - MAX_OPAUDIT_ROWS;
  return oldest
    .filter(([key, row]) => Number(key.slice(OPAUDIT_PREFIX.length)) <= floor || !(Number(row?.at) > now - OPAUDIT_RETENTION_MS))
    .map(([key]) => key);
}

// ── Operator access (CONTRACT-T §4.2-§4.6, protocol 29) ────────────────────
//
// OFF BY DEFAULT. A fleet's admin may let the operator in for an hour, a day
// or a week, at one of two levels, by a grant their phone signs
// (src/fleet/protocol/operator-grant.js). The fleet's object keeps it and
// compares `until` with the clock on EVERY operator request, so expiry needs
// nothing to happen and revoking takes effect on the next request. Every
// operator request, allowed or not, is a row in the fleet's own record.
//
// WHAT EACH LEVEL REACHES is this table and nothing else. The object answers
// an operator request only through a handler named here, with an operator
// requester of its own (operatorRequester), never the unfiltered null one.
// test/operator-access.test.js holds every entry to a real route in
// openapi.json, and holds the routes that must never be here out of it.

/**
 * The routes the operator reaches at each level, as `METHOD path`, the path
 * as openapi.json writes it.
 *
 * Look: what a fleet's admin sees, read-only: machines and their health, the
 * session list and states (never what a session says: operatorView), events,
 * people, budgets and spend, tasks, approvals' existence, and this fleet's
 * own record of what the operator did.
 *
 * Look and fix: Look, and stop a session, update, upgrade or reboot a machine
 * (each subject to that machine's pinned admins and FLEETWRIGHT_REQUIRE_SIGNED,
 * which take nothing unsigned from the operator), remove a machine, cancel a
 * pin, and send an invitation again.
 */
export const OPERATOR_ROUTES = Object.freeze({
  look: Object.freeze([
    'GET /api/hosts',
    'GET /api/hosts/enrolled',
    'GET /api/events',
    'GET /api/members',
    'GET /api/budgets',
    'GET /api/approvals',
    'GET /api/tasks',
    'GET /api/operator/audit',
  ]),
  fix: Object.freeze([
    'POST /api/intent',
    'DELETE /api/hosts/{hostId}',
    'GET /api/enroll',
    'DELETE /api/enroll/{id}',
    'GET /api/invites',
    'POST /api/invites',
  ]),
});

/** The verbs `POST /api/intent` carries for the operator, at Look and fix. */
export const OPERATOR_VERBS = Object.freeze(['stop', 'updates', 'update', 'upgrade', 'reboot']);

/**
 * Which table entry a request is, if any: its method and path matched against
 * the templates above, one `{name}` segment for one path segment.
 *
 * @param {string} method @param {string} path
 * @returns {{ route: string, level: 'look'|'fix', params: Record<string, string> }|null}
 */
export function operatorRoute(method, path) {
  for (const level of /** @type {const} */ (['look', 'fix'])) {
    for (const route of OPERATOR_ROUTES[level]) {
      const [m, template] = route.split(' ');
      if (m !== method) continue;
      const want = template.split('/');
      const got = path.split('/');
      if (want.length !== got.length) continue;
      /** @type {Record<string, string>} */
      const params = {};
      let ok = true;
      for (let i = 0; i < want.length; i++) {
        const slot = /^\{(\w+)\}$/.exec(want[i]);
        if (slot) {
          if (!got[i]) { ok = false; break; }
          try {
            params[slot[1]] = decodeURIComponent(got[i]);
          } catch {
            ok = false;
            break;
          }
        } else if (want[i] !== got[i]) {
          ok = false;
          break;
        }
      }
      if (ok) return { route, level, params };
    }
  }
  return null;
}

/**
 * The requester the operator's reads and fixes are made as: admin-wide, as
 * Look promises "what a fleet's admin sees", and named, so nothing it does is
 * anybody in the fleet. NEVER null, which the core reads as unfiltered and
 * which is the fail-open direction (fleet-do.js requesterFor).
 *
 * @param {string} email
 */
export function operatorRequester(email) {
  return { email: operatorActor(email), admin: true, operator: true };
}

/** The actor an operator's intent carries: `operator:<address>`, which no person's address is. @param {string} email */
export function operatorActor(email) {
  return `operator:${String(email).trim().toLowerCase()}`;
}

/** What of a session the operator is shown: its name and state, never what it says or where it is. */
const SESSION_FIELDS = ['name', 'status', 'hostId', 'startedAt', 'awaitingSince', 'createdBy', 'engine', 'tree', 'treeDepth', 'treeParent', 'spent'];

/** What of a session in a machine's recycle bin: that it is there and when it goes, never its title. */
const BIN_FIELDS = ['name', 'deletedAt', 'expiresAt'];

/**
 * What of an event: what happened, where, to which session, by whom and
 * when. Never its text, which quotes what a session asked or was asked, nor
 * its link, which is a session's Remote Control.
 */
const EVENT_FIELDS = ['hostId', 'event', 'name', 'actor', 'verb', 'at'];

/** @param {readonly string[]} fields @param {any} x */
const only = (fields, x) => Object.fromEntries(fields.filter((k) => x && typeof x === 'object' && k in x).map((k) => [k, x[k]]));

/**
 * The fleet's events as Look shows them: EVENT_FIELDS of each, and nothing a
 * later version adds until somebody decides it belongs here.
 *
 * @param {unknown} events
 */
export function operatorEvents(events) {
  return (Array.isArray(events) ? events : []).map((e) => only(EVENT_FIELDS, e));
}

/**
 * The machines as Look shows them: everything an admin sees of each, except
 * what a session says or holds. Each session keeps only SESSION_FIELDS: its
 * title, prompt and Remote Control link stay behind, as does anything a
 * later version adds to a session until somebody decides it belongs here.
 * The recycle bin keeps BIN_FIELDS, and the snapshot's own events go through
 * operatorEvents. Of the snapshot itself, only the machines, the number of
 * devices and the events: what the rest says is the requester's own, and
 * the operator has none.
 *
 * NOT WHICH SITES ITS SESSIONS REACHED (`egressSeen`, protocol 30): a
 * hostname is what somebody's session asked for, and can carry a secret it
 * leaked. The operator sees whether the machine is limited and nothing of
 * where its sessions went (docs/security.md, the G entry for egressSeen).
 * Nor which sites a phone allowed there (`egressAllowed`, protocol 31), for
 * the same reason: a name somebody allowed says where their work goes.
 *
 * @param {{ protocol?: number, hosts?: any[], devices?: number, events?: any[] }} snapshot
 */
export function operatorView(snapshot) {
  const hosts = (Array.isArray(snapshot?.hosts) ? snapshot.hosts : []).map((h) => {
    if (!h?.health || typeof h.health !== 'object') return h;
    const { browse: _browse, egressSeen: _seen, egressAllowed: _allowed, sessions, bin, ...health } = h.health;
    return {
      ...h,
      health: {
        ...health,
        ...(Array.isArray(sessions) ? { sessions: sessions.map((/** @type {any} */ s) => only(SESSION_FIELDS, s)) } : {}),
        ...(Array.isArray(bin) ? { bin: bin.map((/** @type {any} */ b) => only(BIN_FIELDS, b)) } : {}),
      },
    };
  });
  return { protocol: snapshot?.protocol, hosts, devices: snapshot?.devices, events: operatorEvents(snapshot?.events) };
}

/**
 * What of a task: whose it is, where it stands and where it ran. Never its
 * title or branch (which is made from the title), its brief, its note, the
 * last routing decision's reasons, nor what a session reported back: those
 * are what was asked of a session and what it said.
 */
const TASK_FIELDS = ['id', 'state', 'assignee', 'parent', 'workType', 'repo', 'routing', 'createdBy', 'createdAt', 'updatedAt'];
/** Of a task's lock: which session on which machine, for whom, since when. Not why its engine stopped. */
const LOCK_FIELDS = ['session', 'hostId', 'member', 'by', 'at', 'readyAt', 'unheardSince', 'connected'];
/** Of a task's result: how it ended and where, never its summary. */
const RESULT_FIELDS = ['outcome', 'truncated', 'session', 'hostId', 'member', 'at'];
/** Of a handoff: who passed it to whom and when, never its note. */
const HANDOFF_FIELDS = ['at', 'by', 'kind', 'to', 'from', 'task', 'session', 'hostId'];

/**
 * The fleet's tasks as Look shows them: TASK_FIELDS of each, its lock,
 * result and handoffs by their own lists, and nothing a later version adds.
 *
 * @param {unknown} tasks
 */
export function operatorTasks(tasks) {
  return (Array.isArray(tasks) ? tasks : []).map((t) => ({
    ...only(TASK_FIELDS, t),
    lock: t?.lock && typeof t.lock === 'object' ? only(LOCK_FIELDS, t.lock) : null,
    result: t?.result && typeof t.result === 'object' ? only(RESULT_FIELDS, t.result) : null,
    handoffs: (Array.isArray(t?.handoffs) ? t.handoffs : []).map((/** @type {any} */ h) => only(HANDOFF_FIELDS, h)),
  }));
}

/** Of an approval: who asked, for whom, why it waits and how it ended. Never what the session was to be told, nor the answer's note. */
const APPROVAL_FIELDS = ['id', 'member', 'task', 'askedBy', 'askedAt', 'state', 'decidedBy', 'decidedAt'];

/**
 * The approvals as Look shows them, from the stored records rather than a
 * screen's (whose last reason carries the start of what the session was to
 * be told): each reason's kind and the coordinator's own sentence for it.
 *
 * @param {unknown} approvals
 */
export function operatorApprovals(approvals) {
  return (Array.isArray(approvals) ? approvals : []).map((a) => ({
    ...only(APPROVAL_FIELDS, a),
    reasons: (Array.isArray(a?.reasons) ? a.reasons : []).map((/** @type {any} */ r) => only(['kind', 'text'], r)),
  }));
}

/** Of a member: who it is and where it sits. Never an agent's instructions or description, which are its prompt. */
const MEMBER_FIELDS = ['id', 'name', 'kind', 'email', 'role', 'title', 'reportsTo', 'managers', 'workTypes', 'engines', 'hosts', 'budgetUsdMonth', 'createdBy', 'createdAt', 'updatedAt'];

/** @param {unknown} members */
export function operatorMembers(members) {
  return (Array.isArray(members) ? members : []).map((m) => only(MEMBER_FIELDS, m));
}

/** Of an invitation: to whom, by whom, when. Never the note an admin wrote to the person. */
const INVITE_FIELDS = ['email', 'invitedBy', 'at'];

/** @param {unknown} invites */
export function operatorInvites(invites) {
  return (Array.isArray(invites) ? invites : []).map((i) => only(INVITE_FIELDS, i));
}

/** The sentences an operator request is refused with. */
export const OPERATOR_TEXT = Object.freeze({
  off: 'This fleet has not turned operator access on.',
  level: 'That needs Look and fix, and this fleet allowed Look.',
  never: 'Operator access never reaches that.',
  notAdmin: 'Turning operator access on or off is for this fleet’s admins.',
  noOperator: 'This fleet runs on a coordinator of its own, so it has no operator.',
  verb: 'At Look and fix the operator may stop a session, or check, update, upgrade or reboot a machine, and nothing else.',
  tooMany: 'The operator has asked this fleet more than it answers in a minute. Wait a minute.',
  recordFull: 'This fleet\'s record of operator changes is full of changes made in the last thirty days, so it takes no more until the oldest is thirty days old.',
  // NOT LISTED, and the one step that lists it. This used to say "Sign in to
  // GitHub under Runners on this phone", which listed nothing: a phone listed
  // its key only on its way to sending a machine a command, at most once in
  // ten minutes, and said nothing when that was refused, so an admin already
  // signed in to GitHub was sent round in a circle under a heading that was
  // gone. A phone now lists its key when it signs in to GitHub and before it
  // signs a grant, and You › GitHub says whether it is listed and the
  // vault's reason when it is not, with a button that asks again
  // (test/helpers/key-listing-words.js). The last sentence is for an app
  // from before that line, which still lists only on its way to a machine.
  notListed: 'This phone’s key is not listed, so operator access stays off. Under You › GitHub, tap List this phone’s key: this phone says there whether its key is listed and, if not, why. Once it is, turn operator access on again. An app without that button lists its key the next time it sends one of your machines a command while signed in to GitHub.',
  minterOld: 'This fleet’s minter is too old to check a phone’s key, so operator access stays off until the minter is updated.',
  replayed: 'That grant was already used. Turn operator access on again to make a new one.',
  noMinter: 'This fleet has nowhere to check your devices’ signing keys, so operator access stays off.',
  minterUnreachable: 'Your devices’ signing keys could not be checked just now, so operator access stays off. Try again.',
});

/** How long an operator's session on `ops.<domain>` lasts (Eli's decision 1). */
export const OPERATOR_SESSION_MS = 30 * 60_000;

/**
 * The cookie it is kept in. `__Host-`, so a browser takes it only Secure,
 * for Path=/ and with no Domain: no other host under the domain, a fleet's
 * own included, can set one the operator's host would then read.
 */
export const OPERATOR_COOKIE = '__Host-fw_ops';

/** The most operator sessions the directory keeps at once; the oldest goes first. */
export const MAX_OPERATOR_SESSIONS = 64;
