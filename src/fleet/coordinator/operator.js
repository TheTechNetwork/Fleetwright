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
 * THE ROWS THAT ARE KEPT, under a prefix of their own: a grant, a revoke, an
 * expiry, and anything the operator changed or asked to change. These leave
 * only by age; the count that flushes the oldest rows counts reads and
 * refusals alone, so an operator reading a fleet as fast as it answers
 * pushes out nothing an admin would look for.
 */
export const OPAUDIT_KEPT_PREFIX = 'opauditk:';

/** The rows that go under OPAUDIT_KEPT_PREFIX: what was granted, ended, or changed. */
const KEPT_ROUTES = new Set(['grant', 'revoke', 'expired', 'init', 'suspend', 'unsuspend', 'delete', 'cancel-delete', 'recovery-admin']);

/**
 * Is this row one that stays until it is old? Every route an admin's grant
 * or the operator's action wrote, and every Look-and-fix route, which is a
 * change whether or not it was answered.
 *
 * @param {{ route: string }} row
 */
export function auditKept(row) {
  if (KEPT_ROUTES.has(row.route)) return true;
  const routed = /** @type {string} */ (row.route).split(' ');
  return routed.length === 2 && OPERATOR_ROUTES.fix.includes(row.route) && routed[0] !== 'GET';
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

/**
 * The row key for the `seq`th thing, zero-padded so the rows list oldest first,
 * under the kept prefix when it is one that stays (auditKept).
 *
 * @param {number} seq @param {boolean} [kept]
 */
export function auditKey(seq, kept = false) {
  return `${kept ? OPAUDIT_KEPT_PREFIX : OPAUDIT_PREFIX}${String(seq).padStart(10, '0')}`;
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
 * @param {{ protocol?: number, hosts?: any[], devices?: number, events?: any[] }} snapshot
 */
export function operatorView(snapshot) {
  const hosts = (Array.isArray(snapshot?.hosts) ? snapshot.hosts : []).map((h) => {
    if (!h?.health || typeof h.health !== 'object') return h;
    const { browse: _browse, sessions, bin, ...health } = h.health;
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

/** The sentences an operator request is refused with. */
export const OPERATOR_TEXT = Object.freeze({
  off: 'This fleet has not turned operator access on.',
  level: 'That needs Look and fix, and this fleet allowed Look.',
  never: 'Operator access never reaches that.',
  notAdmin: 'Turning operator access on or off is for this fleet’s admins.',
  noOperator: 'This fleet runs on a coordinator of its own, so it has no operator.',
  verb: 'At Look and fix the operator may stop a session, or check, update, upgrade or reboot a machine, and nothing else.',
  tooMany: 'The operator has asked this fleet more than it answers in a minute. Wait a minute.',
  notListed: 'That grant is signed with a key that is not one of your devices’ signing keys, so operator access stays off.',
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
