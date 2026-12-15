// Which sites each person's sessions on this box asked its proxy for, kept
// for thirty days and reported in /api/state as `egressSeen` (round 3,
// docs/egress.md "What is recorded").
//
// WHERE IT COMES FROM. Each person's proxy (sandbox/egress/proxy.mjs) prints a
// tally line a minute per client, site, port and kind: how many times it was
// let through and refused, when, and why. This reads every running proxy's
// log once a minute, from a little before where it last read, takes each line
// once (a proxy numbers its lines within a start, `boot` and `seq`), says
// which of the person's sessions each client address is, and adds the
// minute to `egress/<tag>/seen.json`. Before a proxy is replaced, egress.js
// stops it, which makes it print what it had, and has this read it first
// (onProxyRemoval).
//
// ONE PERSON'S RECORD NEVER HOLDS ANOTHER'S. A person's proxy sits on their
// own network, so every client it saw is one of their sessions or nobody's;
// an address is named as a session only when that session's container is on
// that network now and its record is that person's. An address that is
// neither is kept with no session named.
//
// WHAT IS KEPT, AND FOR HOW LONG. A site is its name or address, its port and
// its kind, never a path: the proxy prints nothing more. At most
// SEEN_KEEP_EACH sites a person; past that the one asked for least recently
// goes, and is counted in `overflow`, which the phones say (a session asking
// for many made-up names can push real ones out, and that is said rather
// than hidden). At most SEEN_SESSIONS_KEEP sessions a site. A site nobody
// asked for in SEEN_DAYS days goes. The file is the service account's alone
// (0600), outside the lists the proxy reads, and goes when the session is
// forgotten (forgetSession) or the person is (forgetSeen).
//
// WHAT IT CANNOT SEE: anything that skips the proxy. Under the allowlist and
// observe a session has no other route out (egress.js), so there is nothing
// else to see; a machine the box makes for somebody (machines.js) goes
// through no proxy and is not here.

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { log } from '../log.js';
import { normaliseEmail, ownerTag } from './accounts.js';
import { DEFAULT_HOSTS, LISTS_DIR, REQUIRED_HOSTS, notRecording, onProxyRemoval, proxied } from './egress.js';
import { readAllowed } from './egress-allowed.js';
import { podmanAsync } from './podman.js';

/** How often every proxy's log is read. */
export const INGEST_MS = 60_000;
/** How far before the last read a read starts, for a clock that is a little out between podman and here. */
const OVERLAP_MS = 2_000;
/** The most sites kept for one person on this box. */
export const SEEN_KEEP_EACH = 512;
/** The most sessions kept for one site. */
export const SEEN_SESSIONS_KEEP = 8;
/** How long a site nobody asks for again is kept. */
export const SEEN_DAYS = 30;
/** The proxy's lines it keeps the last number of, per start, to take each once. */
const BOOTS_KEPT = 8;
/** How long after a session is told it was refused a site before it is told again (protocol 31). */
export const NOTICE_QUIET_MS = 60 * 60_000;
/** The most sessions a box keeps a notice for. */
const NOTICES_KEPT = 200;
/** A proxy's tally line, as proxy.mjs prints it. */
const BOOT_RE = /^[0-9a-f]{8}$/;
const HOST_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * @typedef {object} SeenSession  one session's part in a site
 * @property {number} first @property {number} last @property {number} n
 */
/**
 * @typedef {object} KeptSite  a site as seen.json keeps it
 * @property {number} first @property {number} last
 * @property {number} n  let through
 * @property {number} r  refused
 * @property {number|null} lastRefused
 * @property {string|null} why
 * @property {string|null} would
 * @property {Record<string, SeenSession>} sessions
 */
/**
 * @typedef {object} SeenFile  egress/<tag>/seen.json
 * @property {1} v
 * @property {number} since  when this record was begun
 * @property {number} overflow  sites reached and not kept
 * @property {number|null} readAt  when the proxy's log was last read
 * @property {Record<string, number>} seqs  each start's last line taken
 * @property {Record<string, KeptSite>} sites  by `host|port|kind`
 */

/** @param {string} tag */
const proxyOf = (tag) => `agent-egress-proxy-${tag}`;
/** @param {string} tag */
const networkOf = (tag) => `agent-egress-${tag}`;

export class EgressSeen {
  /**
   * @param {import('../config.js').Config} cfg
   * @param {{ get: (name: string) => { createdBy?: string|null }|null }} registry  the hub's session records
   */
  constructor(cfg, registry) {
    this.cfg = cfg;
    this.registry = registry;
    /** Which session each client address is, per person, until an address is not in it. @type {Map<string, Map<string, string>>} */
    this.addresses = new Map();
    /** When every proxy was last read. @type {number|null} */
    this.readAt = null;
    /** @type {NodeJS.Timeout|null} */
    this.timer = null;
    /** One ingest at a time: a timer's and a removal's would read the same lines twice. */
    this.queue = Promise.resolve();
    /**
     * WHICH SESSIONS WERE REFUSED A SITE THEIR LIST DOES NOT HOLD (protocol
     * 31), one notice a session at a time, by name: the site, its kind, when
     * the notice was made, and how many others it was refused that were not
     * said. A session is told once an hour at most (NOTICE_QUIET_MS); the
     * sites it is refused in between are counted into its next notice.
     * The sidecar's watcher reads them from /api/state and says each once
     * (watcher.js), to the session's own person. In memory only.
     *
     * OR A SITE ITS LIST HOLDS WHOSE NAME LED TO THIS MACHINE'S OWN NETWORK
     * (protocol 33), refused as `lan`: `why` says which, so the person is
     * told it was that and not the list, and does not allow it again.
     * @type {Map<string, { site: string, kind: 'https'|'http', why: 'unlisted'|'lan', at: number, more: number, quietUntil: number, held: Set<string> }>}
     */
    this.notices = new Map();
    /**
     * The people whose sessions were refused this machine's own network
     * since the hub started, said once each in its log: the first sign, on a
     * box that has just been updated, of a session that reached a registry
     * on the LAN before (docs/egress.md, "Updating to this release").
     * @type {Set<string>}
     */
    this.lanSaid = new Set();
  }

  /** Read once now and every INGEST_MS, and before any proxy is replaced; only where sessions go through one. */
  start() {
    if (!proxied(this.cfg)) return;
    onProxyRemoval(this.cfg, (tag) => this.ingest(tag));
    void this.ingest();
    this.timer = setInterval(() => void this.ingest(), INGEST_MS);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** @returns {string} */
  get dir() {
    return path.join(this.cfg.stateDir, 'egress');
  }

  /** Every person this box keeps a proxy's directory for. */
  tags() {
    try {
      return readdirSync(this.dir, { withFileTypes: true }).filter((d) => d.isDirectory() && /^([0-9a-f]{16}|box)$/.test(d.name)).map((d) => d.name);
    } catch {
      return [];
    }
  }

  /**
   * Read the proxies' logs and add what they say: everybody's, or one
   * person's (before their proxy is removed). Never throws.
   * @param {string} [only]  a tag
   */
  ingest(only) {
    const run = this.queue.then(() => this.#ingestNow(only)).catch((e) => log.warn(`egress-seen: ${/** @type {Error} */ (e).message}`));
    this.queue = run;
    return run;
  }

  /** @param {string} [only] */
  async #ingestNow(only) {
    const tags = only ? [only] : this.tags();
    /** The people whose addresses were asked of podman in this read: once each at most. */
    const asked = new Set();
    /** Each session's sites refused for not being listed, or for this machine's own network, in this read (#notice). @type {Map<string, Map<string, { kind: 'https'|'http', why: 'unlisted'|'lan' }>>} */
    const refused = new Map();
    for (const tag of tags) {
      const file = this.#read(tag);
      const at = Date.now();
      const since = file.readAt ? new Date(file.readAt - OVERLAP_MS).toISOString() : null;
      const r = await podmanAsync(this.cfg, ['logs', ...(since ? ['--since', since] : []), proxyOf(tag)], { timeout: 30_000 });
      // No such proxy (never started, or removed): nothing to read, and the
      // record stays as it is.
      if (r.status !== 0) continue;
      const lines = /** @type {any[]} */ ([]);
      for (const text of `${r.stdout}\n${r.stderr}`.split('\n')) {
        if (!text.startsWith('{"t":')) continue;
        try { lines.push(JSON.parse(text)); } catch { /* a line it did not finish: not a line */ }
      }
      for (const line of lines) {
        if (!line || typeof line.boot !== 'string' || !BOOT_RE.test(line.boot) || !Number.isSafeInteger(line.seq)) continue;
        if (line.t !== 'tally' && line.t !== 'overflow') continue;
        if (line.seq <= (file.seqs[line.boot] ?? 0)) continue;
        file.seqs[line.boot] = line.seq;
        if (line.t === 'overflow') {
          if (Number.isSafeInteger(line.n) && line.n > 0) file.overflow += line.n;
          continue;
        }
        const tally = tallyOf(line);
        if (!tally) continue;
        const session = await this.#sessionAt(tag, tally.src, asked);
        this.#add(file, tally, session);
        // REFUSED FOR NOT BEING LISTED, on the port its kind uses, by name:
        // a site a person could allow from the phone, and so worth telling
        // them about (#notice). Not under observe, which refuses no list.
        // AND REFUSED FOR THIS MACHINE'S OWN NETWORK (protocol 33), in either
        // mode: worth telling them it was that, which whoever runs the box
        // can let through, and not the list.
        const kind = tally.kind === 'connect' && tally.port === 443 ? 'https' : tally.kind === 'http' && tally.port === 80 ? 'http' : null;
        const why = tally.why === 'unlisted' || tally.why === 'lan' ? tally.why : null;
        if (session && kind && why && tally.r > 0 && HOST_RE.test(tally.host)) {
          const theirs = refused.get(session) ?? new Map();
          theirs.set(tally.host, { kind, why });
          refused.set(session, theirs);
        }
        if (tally.why === 'lan' && tally.r > 0 && !this.lanSaid.has(tag)) {
          this.lanSaid.add(tag);
          log.warn(`egress: a session of ${tag === 'box' ? 'this machine' : `person ${tag}`} was refused ${tally.host}, whose address is on this machine's own network. Sessions here reach that network only once whoever runs the machine turns on "Sessions may reach this network" from their phone (docs/egress.md).`);
        }
      }
      // Only the last few starts are remembered: a line from one before them
      // is older than any read would reach.
      const boots = Object.entries(file.seqs);
      if (boots.length > BOOTS_KEPT) file.seqs = Object.fromEntries(boots.slice(-BOOTS_KEPT));
      file.readAt = at;
      // Written whether or not a line was new: `readAt` moved, so the next
      // read starts where this one ended.
      expire(file, at);
      this.#write(tag, file);
    }
    if (!only) this.readAt = Date.now();
    this.#notice(refused, Date.now());
  }

  /**
   * The sessions refused a site in this read, made into notices: one now for
   * a session not told in the last hour, naming the first site and counting
   * the rest and any held since its last notice; otherwise held for the next.
   * A site refused for this machine's own network is named before one
   * refused for the list (protocol 33): allowing it would not help, and on a
   * box just updated it is the one nobody expects.
   * @param {Map<string, Map<string, { kind: 'https'|'http', why: 'unlisted'|'lan' }>>} refused @param {number} now
   */
  #notice(refused, now) {
    for (const [name, sites] of refused) {
      const was = this.notices.get(name);
      if (was && now < was.quietUntil) {
        for (const site of sites.keys()) if (site !== was.site) was.held.add(site);
        continue;
      }
      const [site, { kind, why }] = [...sites].find(([, r]) => r.why === 'lan') ?? [...sites][0];
      const held = new Set([...(was?.held ?? []), ...sites.keys()]);
      held.delete(site);
      this.notices.set(name, { site, kind, why, at: now, more: held.size, quietUntil: now + NOTICE_QUIET_MS, held: new Set() });
    }
    if (this.notices.size > NOTICES_KEPT) {
      const oldest = [...this.notices].sort((a, b) => a[1].at - b[1].at).slice(0, this.notices.size - NOTICES_KEPT);
      for (const [name] of oldest) this.notices.delete(name);
    }
  }

  /**
   * What /api/state says of them (`egressBlocked`): each session's last
   * notice, which the watcher says once. Never in health: the sidecar does
   * not carry it, and the site in it goes to the session's own person only,
   * sealed to their phone (coordinator core.js).
   * @returns {Array<{ name: string, site: string, kind: 'https'|'http', why: 'unlisted'|'lan', at: number, more: number }>}
   */
  blocked() {
    return [...this.notices].map(([name, n]) => ({ name, site: n.site, kind: n.kind, why: n.why, at: n.at, more: n.more }));
  }

  /**
   * The session a client address on a person's network is, or null. Asked of
   * podman when an address is not known, at most once a read for each person
   * (`asked`), and then believed until the next address it does not know: an
   * address that is nobody's, a session gone, asked again on every line,
   * made a minute's read a podman call a line.
   * @param {string} tag @param {string} src @param {Set<string>} asked
   */
  async #sessionAt(tag, src, asked) {
    let known = this.addresses.get(tag);
    if (!known?.has(src) && !asked.has(tag)) {
      asked.add(tag);
      known = await this.#addressesOn(tag);
      this.addresses.set(tag, known);
    }
    const name = known?.get(src) ?? null;
    if (!name) return null;
    // NEVER ANOTHER PERSON'S: a session whose record is not this person's is
    // not named here, wherever its container is.
    const rec = this.registry.get(name);
    return rec && ownerTag(rec.createdBy ?? null) === tag ? name : null;
  }

  /**
   * Each session container's address on a person's network, from podman.
   * @param {string} tag
   * @returns {Promise<Map<string, string>>}
   */
  async #addressesOn(tag) {
    const network = networkOf(tag);
    const out = new Map();
    const ps = await podmanAsync(this.cfg, ['ps', '--filter', `network=${network}`, '--format', '{{.Names}}'], { timeout: 30_000 });
    if (ps.status !== 0) return out;
    const names = ps.stdout.split('\n').map((n) => n.trim()).filter((n) => /^agent-[A-Za-z0-9_-]{1,40}$/.test(n) && !n.startsWith('agent-egress-'));
    if (!names.length) return out;
    const r = await podmanAsync(this.cfg, ['container', 'inspect', '--format', `{{.Name}}|{{(index .NetworkSettings.Networks "${network}").IPAddress}}`, ...names], { timeout: 30_000 });
    if (r.status !== 0) return out;
    for (const line of r.stdout.split('\n')) {
      const [name, address] = line.trim().replace(/^\//, '').split('|');
      if (name && address && net.isIP(address)) out.set(address, name.replace(/^agent-/, ''));
    }
    return out;
  }

  /**
   * One minute of one client's asking, added to a person's record.
   * @param {SeenFile} file @param {Tally} t @param {string|null} session
   */
  #add(file, t, session) {
    const key = `${t.host}|${t.port}|${t.kind}`;
    const was = file.sites[key];
    const site = was ?? { first: t.first, last: t.last, n: 0, r: 0, lastRefused: null, why: null, would: null, sessions: {} };
    site.first = Math.min(site.first, t.first);
    site.last = Math.max(site.last, t.last);
    site.n += t.n;
    site.r += t.r;
    if (t.lastRefused !== null && (site.lastRefused === null || t.lastRefused >= site.lastRefused)) {
      site.lastRefused = t.lastRefused;
      site.why = t.why;
    }
    if (t.n > 0) site.would = t.would;
    if (session) {
      const s = site.sessions[session] ?? { first: t.first, last: t.last, n: 0 };
      s.first = Math.min(s.first, t.first);
      s.last = Math.max(s.last, t.last);
      s.n += t.n + t.r;
      site.sessions[session] = s;
      const names = Object.entries(site.sessions);
      if (names.length > SEEN_SESSIONS_KEEP) {
        names.sort((a, b) => b[1].last - a[1].last);
        site.sessions = Object.fromEntries(names.slice(0, SEEN_SESSIONS_KEEP));
      }
    }
    file.sites[key] = site;
    if (!was) {
      const keys = Object.keys(file.sites);
      if (keys.length > SEEN_KEEP_EACH) {
        // THE LEAST RECENTLY ASKED FOR GOES, and is counted: a phone says how
        // many were reached and not kept (W18).
        const oldest = keys.reduce((a, b) => (file.sites[b].last < file.sites[a].last ? b : a));
        delete file.sites[oldest];
        file.overflow += 1;
      }
    }
  }

  /** @param {string} tag @returns {SeenFile} */
  #read(tag) {
    try {
      const raw = JSON.parse(readFileSync(path.join(this.dir, tag, 'seen.json'), 'utf8'));
      if (raw?.v === 1 && raw.sites && typeof raw.sites === 'object') {
        return {
          v: 1,
          since: Number.isFinite(raw.since) ? raw.since : Date.now(),
          overflow: Number.isSafeInteger(raw.overflow) ? raw.overflow : 0,
          readAt: Number.isFinite(raw.readAt) ? raw.readAt : null,
          seqs: raw.seqs && typeof raw.seqs === 'object' ? raw.seqs : {},
          sites: raw.sites,
        };
      }
    } catch { /* none yet, or unreadable: begun again */ }
    return { v: 1, since: Date.now(), overflow: 0, readAt: null, seqs: {}, sites: {} };
  }

  /**
   * The service account's alone, written beside itself and renamed into place.
   * @param {string} tag @param {SeenFile} file
   */
  #write(tag, file) {
    const dir = path.join(this.dir, tag);
    mkdirSync(dir, { recursive: true });
    const next = path.join(dir, '.seen.json.new');
    writeFileSync(next, JSON.stringify(file), { mode: 0o600 });
    renameSync(next, path.join(dir, 'seen.json'));
  }

  /**
   * What /api/state says: null on a box whose sessions go through no proxy,
   * since there is nothing to record; otherwise whether every proxy here
   * records, when they were last read, and each person's sites with why the
   * lists as they are now allow each one, or would refuse it.
   *
   * @returns {import('../fleet/protocol/egress.js').SeenReport|null}
   */
  report() {
    if (!proxied(this.cfg)) return null;
    const at = Date.now();
    const people = [];
    for (const tag of this.tags()) {
      if (!existsSync(path.join(this.dir, tag, 'seen.json'))) continue;
      const file = this.#read(tag);
      expire(file, at);
      const lists = this.#lists(tag);
      people.push({
        owner: tag === 'box' ? 'box' : `person.${tag}`,
        since: file.since,
        overflow: file.overflow,
        more: 0,
        sites: Object.entries(file.sites).map(([key, s]) => {
          const [host, port, kind] = splitKey(key);
          return {
            host, port, kind,
            first: s.first, last: s.last, n: s.n, refused: s.r, lastRefused: s.lastRefused, why: s.why,
            would: wouldRefuse(lists, host, port, kind),
            allowedBy: allowedBy(lists, host, port, kind),
            sessions: Object.entries(s.sessions).sort((a, b) => b[1].last - a[1].last).map(([name]) => name),
          };
        }),
      });
    }
    return { recording: notRecording(this.cfg).size === 0, readAt: this.readAt, people };
  }

  /**
   * The lists a person's proxy reads now, and where each name on them comes
   * from, for allowedBy.
   * @param {string} tag
   */
  #lists(tag) {
    /** @param {string} name */
    const read = (name) => {
      try {
        return new Set(readFileSync(path.join(this.dir, tag, LISTS_DIR, name), 'utf8').split('\n').map((l) => l.trim()).filter(Boolean));
      } catch {
        return new Set();
      }
    };
    const machine = readAllowed(this.cfg, null) ?? { https: [], http: [] };
    const own = tag === 'box' ? { https: [], http: [] } : readAllowed(this.cfg, tag) ?? { https: [], http: [] };
    return {
      allow: read('allow.list'),
      http: read('http.list'),
      env: new Set((this.cfg.sandboxEgressAllow ?? []).map((h) => String(h).trim().toLowerCase())),
      envHttp: new Set((this.cfg.sandboxEgressAllowHttp ?? []).map((h) => String(h).trim().toLowerCase())),
      // What a phone allowed (protocol 31): for everybody here, and for them.
      machine: { https: new Set(machine.https), http: new Set(machine.http) },
      me: { https: new Set(own.https), http: new Set(own.http) },
    };
  }

  /**
   * Take a forgotten session's name out of every site it is in. The sites
   * stay: they are its person's, and other sessions of theirs may have asked.
   * @param {string} name
   */
  forgetSession(name) {
    for (const tag of this.tags()) {
      const target = path.join(this.dir, tag, 'seen.json');
      if (!existsSync(target)) continue;
      const file = this.#read(tag);
      let changed = false;
      for (const site of Object.values(file.sites)) {
        if (site.sessions && name in site.sessions) {
          delete site.sessions[name];
          changed = true;
        }
      }
      if (changed) this.#write(tag, file);
    }
    for (const known of this.addresses.values()) for (const [address, n] of known) if (n === name) known.delete(address);
    this.notices.delete(name);
  }
}

/**
 * A person's whole record, gone: for forget-person.js, when the fleet
 * forgets them. True when there was one.
 * @param {{ stateDir: string }} cfg @param {unknown} email
 */
export function forgetSeen(cfg, email) {
  const who = normaliseEmail(String(email ?? ''));
  if (!who) return false;
  const target = path.join(cfg.stateDir, 'egress', ownerTag(who), 'seen.json');
  if (!existsSync(target)) return false;
  rmSync(target, { force: true });
  return true;
}

/**
 * @typedef {object} Tally
 * @property {string} src @property {string} host @property {number} port @property {'connect'|'http'} kind
 * @property {number} n @property {number} r @property {number} first @property {number} last
 * @property {number|null} lastRefused @property {string|null} why @property {string|null} would
 */

/**
 * A proxy's tally line held to its shape, or null.
 * @param {any} l
 * @returns {Tally|null}
 */
function tallyOf(l) {
  const host = typeof l.host === 'string' ? l.host.toLowerCase() : '';
  if (!(HOST_RE.test(host) || net.isIP(host))) return null;
  if (typeof l.src !== 'string' || !net.isIP(l.src)) return null;
  if (!Number.isInteger(l.port) || l.port < 1 || l.port > 65535) return null;
  if (l.kind !== 'connect' && l.kind !== 'http') return null;
  const int = (/** @type {unknown} */ v) => (Number.isSafeInteger(v) && /** @type {number} */ (v) >= 0 ? /** @type {number} */ (v) : null);
  const n = int(l.n);
  const r = int(l.r);
  const first = int(l.first);
  const last = int(l.last);
  if (n === null || r === null || first === null || last === null) return null;
  return {
    src: l.src, host, port: l.port, kind: l.kind, n, r, first, last,
    lastRefused: int(l.lastRefused),
    why: typeof l.why === 'string' ? l.why.slice(0, 32) : null,
    would: typeof l.would === 'string' ? l.would.slice(0, 32) : null,
  };
}

/**
 * Drop every site nobody asked for in SEEN_DAYS. True when one went.
 * @param {SeenFile} file @param {number} at
 */
function expire(file, at) {
  const oldest = at - SEEN_DAYS * 86_400_000;
  let gone = false;
  for (const [key, site] of Object.entries(file.sites)) {
    if (!(site.last >= oldest)) {
      delete file.sites[key];
      gone = true;
    }
  }
  return gone;
}

/** @param {string} key @returns {[string, number, 'connect'|'http']} */
function splitKey(key) {
  const at = key.lastIndexOf('|');
  const before = key.lastIndexOf('|', at - 1);
  return [key.slice(0, before), Number(key.slice(before + 1, at)), /** @type {'connect'|'http'} */ (key.slice(at + 1))];
}

/**
 * Why the lists as they are now let a site through, in the protocol's words
 * (ALLOWED_BY), or null where they do not: only for a tunnel to 443 or a
 * plain request to 80, the only ports the allowlist reaches. In the order
 * ALLOWED_BY gives: what keeps it allowed whatever a phone does first, then
 * what a phone allowed, and `engine` for what else the list holds.
 * @param {{ allow: Set<string>, http: Set<string>, env: Set<string>, envHttp?: Set<string>, machine?: { https: Set<string>, http: Set<string> }, me?: { https: Set<string>, http: Set<string> } }} lists
 * @param {string} host @param {number} port @param {'connect'|'http'} kind
 */
function allowedBy(lists, host, port, kind) {
  if (kind === 'http') {
    if (port !== 80 || !lists.http.has(host)) return null;
    if (lists.machine?.http.has(host)) return lists.envHttp?.has(host) ? 'env' : 'machine';
    if (lists.me?.http.has(host)) return lists.envHttp?.has(host) ? 'env' : 'me';
    return 'env';
  }
  if (port !== 443 || !lists.allow.has(host)) return null;
  if (REQUIRED_HOSTS.includes(host)) return 'required';
  if (DEFAULT_HOSTS.includes(host)) return 'default';
  if (lists.env.has(host)) return 'env';
  if (lists.machine?.https.has(host)) return 'machine';
  if (lists.me?.https.has(host)) return 'me';
  return 'engine';
}

/**
 * Why a list as it is now would refuse a site (SEEN_WOULD), or null where it
 * would let it through.
 * @param {{ allow: Set<string>, http: Set<string> }} lists
 * @param {string} host @param {number} port @param {'connect'|'http'} kind
 */
function wouldRefuse(lists, host, port, kind) {
  if (net.isIP(host)) return 'ip-literal';
  if (port !== (kind === 'http' ? 80 : 443)) return 'port';
  return (kind === 'http' ? lists.http : lists.allow).has(host) ? null : 'unlisted';
}
