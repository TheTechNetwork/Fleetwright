// What a machine says its sessions can reach on the internet: the words, held
// in one place because four sides read them (docs/egress.md).
//
// THE BOX SAYS, THE COORDINATOR HOLDS IT TO ITS WORDS, THE PHONES DRAW IT. A
// hub works out its own limit (config.js resolveEgress) and reports it in
// health; the sidecar and the coordinator's registry each keep a value only
// when it is one of these words, and make anything else null; both phones
// decode it, strictly on iOS, and choose a row and a sentence for each word.
// A box that sent `"list"` or a number would otherwise blank a machine's page
// on every phone, or be read as something it did not say.
//
// NULL IS UNKNOWN, NEVER OPEN (C-5). A hub too old to report this says
// nothing, and a phone says "Unknown" and tells its person to update it. Only
// a hub that has the code says `open`, and it says why when that is not the
// operator's choice (`egressWhy`).
//
// SOME WORDS HERE NO HUB SAYS YET (`observe`, `admins`, `machines`). They are
// fixed with the rest so that every side holds the same list from the start,
// and a phone has its sentence ready before any machine sends one.
//
// NO IMPORTS, so the Worker bundles take this file, and so the host can read
// it without reaching for the protocol table.

/**
 * What a machine's sessions start with, as its health `egress` says:
 *
 *   allowlist  each session reaches only the sites allowed for it, through
 *              its person's proxy on a network of their own
 *   observe    through that proxy, with nothing refused yet, and what a list
 *              would refuse written down
 *   open       any site on the internet
 *   none       no container, so nothing on the machine limits a session
 *              (the sandbox off, or macOS)
 */
export const EGRESS_FACTS = Object.freeze(/** @type {const} */ (['allowlist', 'observe', 'open', 'none']));

/**
 * Where that mode came from (`egressSource`): the machine's environment
 * (FLEETWRIGHT_SANDBOX_EGRESS), its admins' setting, or the release's
 * default. A phone offers an admin the setting only where it is not the
 * environment's.
 */
export const EGRESS_SOURCES = Object.freeze(/** @type {const} */ (['env', 'admins', 'default']));

/**
 * Why a machine is `open` when nobody chose open (`egressWhy`), and null
 * beside anything else:
 *
 *   docker    it runs its containers with docker, and the limit needs podman
 *   args      its FLEETWRIGHT_SANDBOX_ARGS give sessions a network of their
 *             own, a route around the limit, and its operator let them
 *   machines  reserved: a machine the fleet starts cannot yet sit behind the
 *             proxy, if that is the answer the owner gives
 */
export const EGRESS_WHY = Object.freeze(/** @type {const} */ (['docker', 'args', 'machines']));

/**
 * What one session started with (a session's `egress`), the same four words
 * as the machine's. Kept beside them under its own name because the two can
 * differ, and the difference is what a phone says: a session started before
 * its machine was limited keeps what it started with until it restarts.
 */
export const EGRESS_SESSION_FACTS = EGRESS_FACTS;

// ── The sites a machine's sessions reached (protocol 30, docs/egress.md) ────
//
// A HUB WHOSE SESSIONS GO THROUGH A PROXY (allowlist or observe) WRITES DOWN
// WHAT THEY ASKED IT FOR, a site at a time: its name, port and kind, how
// often it was let through and how often refused, and which of the person's
// sessions asked. It reports that in health as `egressSeen`, the sidecar
// sends it only to a coordinator on 30 or later, and the coordinator keeps it
// only from a box on 30 or later, shows each person their own, and shows the
// rest only to whoever administers the box (core.js egressSeenBy).
//
// A HOSTNAME IS METADATA, and can carry a secret a session leaked in a
// subdomain. So it is held in memory on the coordinator and never written to
// its storage, never put in an event, a log line or an export, and never
// shown in the operator's view (docs/security.md, the G entry for it).
//
// EVERY FIELD HELD TO ITS SHAPE HERE, by seenShape, on both sides, because
// four sides read it and two phones draw a sentence for each word.

/** The first protocol whose boxes report `egressSeen`, and whose coordinators filter it. */
export const EGRESS_SEEN_PROTOCOL = 30;

/** What a session asked the proxy for: a tunnel (`CONNECT`), or one plain HTTP request. */
export const SEEN_KINDS = Object.freeze(/** @type {const} */ (['connect', 'http']));

/**
 * Why the proxy last refused a site, in the words its refusal line uses
 * (sandbox/egress/proxy.mjs), for the refusals that name a site; and
 * `removed`, a tunnel closed because the site was taken off its list while it
 * was open. A refusal with any other word is kept with `why: null`.
 */
export const SEEN_WHY = Object.freeze(/** @type {const} */ ([
  'unlisted', 'port', 'ip-literal',
  'loopback', 'link-local', 'unspecified', 'multicast', 'podman', 'egress-subnet',
  'removed',
]));

/** The words of SEEN_WHY that say a name led to an address the proxy never connects to. */
export const SEEN_ADDRESS_WHY = Object.freeze(/** @type {const} */ (['loopback', 'link-local', 'unspecified', 'multicast', 'podman', 'egress-subnet']));

/**
 * Under observe, what a list would have refused a site for, worked out from
 * the lists as they are when the hub reports: not on the list, a port other
 * than 443 (80 for plain HTTP), or an address rather than a name. Null when
 * the lists let it through.
 */
export const SEEN_WOULD = Object.freeze(/** @type {const} */ (['unlisted', 'port', 'ip-literal']));

/**
 * Why a site is on the list that let it through, worked out when the hub
 * reports:
 *
 *   required  one of the four sites Claude cannot run without
 *   default   the working set every limited machine allows (GitHub, npm)
 *   env       this machine's own FLEETWRIGHT_SANDBOX_EGRESS_ALLOW, or
 *             _ALLOW_HTTP for plain HTTP
 *   engine    the sites of the engines the person's sessions here run
 *   machine   reserved for protocol 31: allowed for every person here from a phone
 *   me        reserved for protocol 31: allowed for this person here from a phone
 */
export const ALLOWED_BY = Object.freeze(/** @type {const} */ (['required', 'default', 'env', 'engine', 'machine', 'me']));

/** The most people one machine's report carries. */
export const SEEN_PEOPLE_MAX = 64;
/** The most sites one person's entry carries in health; the rest are counted in `more`. */
export const SEEN_SITES_EACH = 128;
/** The most sites one report carries across everybody. */
export const SEEN_SITES_MAX = 512;
/** The most session names one site carries in health. */
export const SEEN_SESSIONS_EACH = 4;
/** The most one report may weigh as JSON, inside the coordinator's 512 KiB health frame. */
export const SEEN_BYTES_MAX = 96 * 1024;

const HOSTNAME_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
/** An IPv6 literal as a proxy writes one: hex groups and colons, at most one `::`, an IPv4 tail allowed. Never a bracket. */
const IPV6_RE = /^(?=.{2,45}$)(?=.*:)[0-9a-f:.]+$/;
/** Whose a person's entry is: `person.` and their tag (owner-tag.js), or `box` for sessions started on the machine itself. */
const OWNER_RE = /^(person\.[0-9a-f]{16}|box)$/;
/** A session's name (src/core/names.js NAME_RE), copied because this file imports nothing. */
const SESSION_RE = /^[A-Za-z0-9_-]{1,40}$/;
/** Times are milliseconds since 1970, after 2020 and before 2100. */
const TIME_MIN = 1_577_836_800_000;
const TIME_MAX = 4_102_444_800_000;

/** @param {unknown} v */
const time = (v) => (Number.isSafeInteger(v) && /** @type {number} */ (v) >= TIME_MIN && /** @type {number} */ (v) < TIME_MAX ? /** @type {number} */ (v) : null);
/** @param {unknown} v */
const count = (v) => (Number.isSafeInteger(v) && /** @type {number} */ (v) >= 0 && /** @type {number} */ (v) <= 1e9 ? /** @type {number} */ (v) : null);
/** @param {readonly string[]} words @param {unknown} v */
const word = (words, v) => (typeof v === 'string' && words.includes(v) ? v : null);

/**
 * A site as a proxy names one: a hostname, lowercased, or an address it was
 * asked for by address. Anything else is not a site anybody can read.
 * @param {unknown} host
 */
export function seenHost(host) {
  if (typeof host !== 'string') return null;
  const h = host.toLowerCase();
  if (HOSTNAME_RE.test(h) || IPV4_RE.test(h)) return h;
  if (IPV6_RE.test(h) && (h.match(/::/g) ?? []).length <= 1) return h;
  return null;
}

/**
 * One site, held to its shape: an entry whose site, port or kind cannot be
 * read is dropped, since nothing else in it means anything without them; any
 * other field that cannot be read is null, which a phone says as Unknown.
 * @param {any} s
 */
function siteShape(s) {
  if (!s || typeof s !== 'object') return null;
  const host = seenHost(s.host);
  const port = Number.isInteger(s.port) && s.port >= 1 && s.port <= 65535 ? s.port : null;
  const kind = word(SEEN_KINDS, s.kind);
  if (!host || port === null || !kind) return null;
  return {
    host, port, kind,
    first: time(s.first),
    last: time(s.last),
    n: count(s.n),
    refused: count(s.refused),
    lastRefused: time(s.lastRefused),
    why: word(SEEN_WHY, s.why),
    would: word(SEEN_WOULD, s.would),
    allowedBy: word(ALLOWED_BY, s.allowedBy),
    sessions: Array.isArray(s.sessions)
      ? [...new Set(s.sessions.filter((/** @type {unknown} */ n) => typeof n === 'string' && SESSION_RE.test(n)))].slice(0, SEEN_SESSIONS_EACH)
      : [],
  };
}

/**
 * A machine's `egressSeen` as every side keeps it, or null.
 *
 * NULL IS CANNOT TELL (C-5): null from a hub that said null, one that said
 * something that is not a report, and one too old to say, which the snapshot
 * says as null too. An empty `people` is an answer: nothing recorded yet.
 *
 * WHAT IT KEEPS: `recording`, whether the proxies here can record at all (a
 * machine that could not build this release's proxy cannot, and says so);
 * `readAt`, when the hub last read them; and each person's entry, whose
 * `owner` is `person.<tag>` or `box`, with their sites, how many more are
 * kept on the machine and not sent (`more`), how many were reached and not
 * kept at all (`overflow`), and since when it has been recording (`since`).
 * At most SEEN_PEOPLE_MAX people, SEEN_SITES_EACH sites each and
 * SEEN_SITES_MAX in all; what is cut is added to `more`, and the report is cut
 * further to SEEN_BYTES_MAX (trimSeen). Nothing a box adds under another
 * name is kept: `who` and `you` are the coordinator's to write.
 *
 * @param {unknown} raw
 * @returns {SeenReport|null}
 */
export function seenShape(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = /** @type {any} */ (raw);
  /** @type {SeenPerson[]} */
  const people = [];
  const seenOwners = new Set();
  for (const p of Array.isArray(r.people) ? r.people.slice(0, SEEN_PEOPLE_MAX) : []) {
    if (!p || typeof p !== 'object' || typeof p.owner !== 'string' || !OWNER_RE.test(p.owner) || seenOwners.has(p.owner)) continue;
    seenOwners.add(p.owner);
    const sites = (Array.isArray(p.sites) ? p.sites : []).map(siteShape).filter((/** @type {SeenSite|null} */ s) => s !== null);
    people.push({
      owner: p.owner,
      since: time(p.since),
      overflow: count(p.overflow),
      more: count(p.more),
      sites: /** @type {SeenSite[]} */ (sites),
    });
  }
  return trimSeen({ recording: typeof r.recording === 'boolean' ? r.recording : null, readAt: time(r.readAt), people });
}

/**
 * The order a person's sites are kept in when some must go: the ones a list
 * does not allow first, since those are what a person looks for, and then
 * the most recently asked for.
 * @param {SeenSite} a @param {SeenSite} b
 */
export function seenOrder(a, b) {
  const unlisted = (/** @type {SeenSite} */ s) => (s.allowedBy === null ? 0 : 1);
  return unlisted(a) - unlisted(b) || (b.last ?? 0) - (a.last ?? 0);
}

/**
 * A report cut to what health may carry: SEEN_SITES_EACH sites a person,
 * SEEN_SITES_MAX in all and SEEN_BYTES_MAX as JSON, each person's sites kept
 * in seenOrder, and every site cut counted in that person's `more`.
 *
 * @param {SeenReport} seen
 * @param {{ each?: number, max?: number, bytes?: number }} [limits]
 * @returns {SeenReport}
 */
export function trimSeen(seen, { each = SEEN_SITES_EACH, max = SEEN_SITES_MAX, bytes = SEEN_BYTES_MAX } = {}) {
  const people = seen.people.map((p) => ({ ...p, sites: [...p.sites].sort(seenOrder) }));
  /** @param {SeenPerson} p @param {number} keep */
  const cut = (p, keep) => {
    if (p.sites.length <= keep) return;
    p.more = (p.more ?? 0) + (p.sites.length - keep);
    p.sites = p.sites.slice(0, keep);
  };
  for (const p of people) cut(p, each);
  let total = people.reduce((n, p) => n + p.sites.length, 0);
  // Over the whole report's bound, the largest entry gives up a site at a
  // time, so one person's flood does not empty everybody else's.
  const largest = () => people.reduce((a, b) => (b.sites.length > a.sites.length ? b : a));
  while (people.length && total > max) {
    const p = largest();
    cut(p, p.sites.length - 1);
    total -= 1;
  }
  const out = { recording: seen.recording, readAt: seen.readAt, people };
  while (people.length && JSON.stringify(out).length > bytes) {
    const p = largest();
    if (!p.sites.length) break;
    cut(p, Math.floor(p.sites.length * 0.75));
  }
  return out;
}

/**
 * @typedef {object} SeenSite
 * @property {string} host  a hostname, or an address asked for by address
 * @property {number} port
 * @property {'connect'|'http'} kind
 * @property {number|null} first  when it was first asked for, in this record
 * @property {number|null} last  when it was last asked for
 * @property {number|null} n  how many times it was let through
 * @property {number|null} refused  how many times it was refused
 * @property {number|null} lastRefused  when it was last refused, or null if never
 * @property {string|null} why  why it was last refused (SEEN_WHY)
 * @property {string|null} would  under observe, why a list would refuse it (SEEN_WOULD)
 * @property {string|null} allowedBy  why the lists now let it through (ALLOWED_BY)
 * @property {string[]} sessions  the sessions that asked, at most SEEN_SESSIONS_EACH
 */
/**
 * @typedef {object} SeenPerson
 * @property {string} owner  `person.<tag>` or `box`
 * @property {number|null} since  when this machine began keeping their record
 * @property {number|null} overflow  sites reached and not kept, because the record was full
 * @property {number|null} more  sites kept on the machine and not in this report
 * @property {SeenSite[]} sites
 */
/**
 * @typedef {object} SeenReport
 * @property {boolean|null} recording  whether this machine's proxies record what they are asked for
 * @property {number|null} readAt  when the hub last read them
 * @property {SeenPerson[]} people
 */
