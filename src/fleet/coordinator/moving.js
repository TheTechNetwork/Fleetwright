// The legacy fleet moving to its own address (CONTRACT-T §5, docs/tenancy.md
// "Moving to fltwrt.com"): what the legacy host says once it is an alias, who
// still uses it, and the words for both.
//
// WHAT MOVES AND WHAT DOES NOT. Nothing moves data: `bbb.fltwrt.com` and
// `fleet.thetech.network` reach the same object. From T0
// (FLEETWRIGHT_LEGACY_MOVED, tenants.js) the fleet hands out its own address,
// a browser asking the old one for a page is sent to the same page at the new
// one, and everything that cannot follow a redirect across origins with its
// credential (an API call, a socket, an MCP client, a sign-in) is answered on
// the old address as before, with `fleetwright-moved` naming the new one. At
// R the old address answers 410 to everything. Until R every step is undone by
// unsetting the date and deploying.
//
// WHO STILL USES IT is written down by the object (fleet-do.js) as requests
// arrive: per machine on its socket, per device on any request it signs in
// with, MCP clients marked. Kept in memory and written at most once every ten
// minutes, in one row, `legacySeen`, bounded here. The admin reads it from
// GET /api/moving, and a machine that speaks 28 is moved from there
// (`relocate`, src/fleet/protocol/relocate.js); one older is moved by hand
// with the line `handEdit` gives.
//
// PURE, so the Worker, the object and the tests read one set of words.

import { RELOCATE_PROTOCOL } from '../protocol/intents.js';

/** The header on every answer the legacy host gives after the move: where the fleet is now. */
export const MOVED_HEADER = 'fleetwright-moved';

const DAY_MS = 24 * 60 * 60_000;

/** The most machines and devices kept as seen. The least recently seen goes first, and then reads as not seen since the move. */
export const MAX_SEEN_HOSTS = 400;
export const MAX_SEEN_CLIENTS = 800;
/** How often the seen row is written at most. */
export const SEEN_SAVE_MS = 10 * 60_000;
/** When the admins are first told what still uses the old address, before it retires, and how often after. */
export const REMIND_FROM_MS = 14 * DAY_MS;
export const REMIND_EVERY_MS = 7 * DAY_MS;

/**
 * Paths a browser asking the old address for a page is NOT sent away from:
 * everything that is not a page, and the OAuth paths, whose authorize page an
 * MCP client opened on the old address and must finish there.
 */
const NOT_A_PAGE = /^\/(?:api(?:\/|$)|mcp(?:\/|$)|oauth\/|host\/|\.well-known\/|install(?:\.sh)?$|prereq(?:\.sh)?$|healthz$|openapi\.json$)/;

/**
 * Is this a browser asking the old address for a page? GET or HEAD, a page
 * it will render, and not a path above. A client that does not say it takes
 * HTML is never redirected: it may not follow a redirect across origins with
 * its credential.
 *
 * @param {string} method @param {string} path @param {string|null} accept
 */
export function isLegacyPage(method, path, accept) {
  return (method === 'GET' || method === 'HEAD') && /text\/html/i.test(String(accept ?? '')) && !NOT_A_PAGE.test(path);
}

/** @param {string} to */
export function movedAwayText(to) {
  return `This fleet moved to ${to}, and this address no longer answers.`;
}

/**
 * The old address after it retires: 410, the one line, and a link for a
 * browser.
 *
 * @param {string} to @param {string|null} accept
 */
export function movedAway(to, accept) {
  const headers = { [MOVED_HEADER]: to, 'cache-control': 'no-store' };
  if (/text\/html/i.test(String(accept ?? ''))) {
    const link = `<a href="${to}">${to}</a>`;
    return new Response(
      `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>This fleet moved</title><p>This fleet moved to ${link}, and this address no longer answers.</p></html>\n`,
      { status: 410, headers: { ...headers, 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'none'; frame-ancestors 'none'" } },
    );
  }
  return new Response(JSON.stringify({ ok: false, error: { code: 'moved' }, text: movedAwayText(to) }), {
    status: 410,
    headers: { ...headers, 'content-type': 'application/json' },
  });
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** A day as a person writes it, in UTC: 4 April 2027. @param {number} ms */
export function dayWords(ms) {
  const d = new Date(ms);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/**
 * The line an MCP client on the old address is given, in the server's
 * instructions and after every tool result, until it is re-added.
 *
 * @param {{ from: string, to: string, retiresAt: number }} move
 */
export function mcpNotice(move) {
  return `This fleet has moved to ${move.to}. Remove this MCP server and add ${move.to}/mcp; ${move.from} stops answering on ${dayWords(move.retiresAt)}.`;
}

/**
 * The line that moves a machine below 28 by hand. The sidecar reads its
 * address from that file, and a machine at 28 or above that was moved keeps
 * its new one in its state directory instead, which a hand edit outranks.
 *
 * @param {string} to
 */
export function handEdit(to) {
  return `sudo sed -i 's#^FLEETWRIGHT_COORDINATOR_URL=.*#FLEETWRIGHT_COORDINATOR_URL=${to}#' /etc/fleetwright-sidecar.env && sudo systemctl restart fleetwright-sidecar`;
}

/** The refusals of `relocate`, in the coordinator's words (core.js). */
export const RELOCATE_WORDS = Object.freeze({
  notAdmin: "Moving machines is for this fleet's admins.",
  notMoved: 'This fleet has not moved, so there is nowhere to move its machines to.',
  /** @param {string} host @param {string} to */
  alreadyMoved: (host, to) => `${host} already uses ${to}.`,
  /** @param {string} host @param {number|null} speaks @param {string} to */
  // A MACHINE THAT HAS NOT SAID which protocol it speaks is not called
  // older (C-5), as the apps do not call it so either.
  needsProtocol: (host, speaks, to) =>
    Number.isInteger(speaks)
      ? `${host} speaks protocol ${speaks}; moving it by itself needs ${RELOCATE_PROTOCOL}. Change its address on the machine: ${handEdit(to)}`
      : `${host} has not said which protocol it speaks, and moving it by itself needs ${RELOCATE_PROTOCOL}. Change its address on the machine: ${handEdit(to)}`,
  notSigned: 'The minter did not sign a move for this fleet, so no machine was asked to move.',
});

/**
 * What the admins are told each week from two weeks before the old address
 * retires, while anything still uses it.
 *
 * SIGN-INS, NOT PHONES: what the fleet counts is credentials, one per device
 * that signed in, and a browser or a command line signs in as well as a
 * phone. It says what it knows.
 *
 * @param {{ from: string, retiresAt: number }} move @param {number} machines @param {number} signIns
 */
export function reminderText(move, machines, signIns) {
  const n = (/** @type {number} */ k, /** @type {string} */ one) => `${k} ${one}${k === 1 ? '' : 's'}`;
  return `${new URL(move.from).host} stops answering on ${dayWords(move.retiresAt)}. ${n(machines, 'machine')} and ${n(signIns, 'sign-in')} still use it.`;
}

/**
 * @typedef {{ l?: number, c?: number, m?: 1 }} Seen
 *   when it last came by the legacy host (`l`) and by the fleet's own
 *   address (`c`), both since the move, and `m` for an MCP client
 */

/** Who came by which address since the move. One row, `legacySeen`. */
export class MovingSeen {
  constructor() {
    /** The move these are since. A different one forgets them. @type {number|null} */
    this.since = null;
    /** @type {Map<string, Seen>} */
    this.hosts = new Map();
    /** @type {Map<string, Seen>} */
    this.clients = new Map();
    /** When the admins were last reminded. @type {number|null} */
    this.toldAt = null;
    this.savedAt = 0;
  }

  /** @param {unknown} row */
  restore(row) {
    const r = /** @type {any} */ (row);
    if (!r || typeof r !== 'object' || !Number.isSafeInteger(r.since)) return;
    this.since = r.since;
    this.toldAt = Number.isSafeInteger(r.toldAt) ? r.toldAt : null;
    for (const [map, from, max] of /** @type {const} */ ([[this.hosts, r.hosts, MAX_SEEN_HOSTS], [this.clients, r.clients, MAX_SEEN_CLIENTS]])) {
      for (const [id, s] of Object.entries(from && typeof from === 'object' ? from : {}).slice(-max)) {
        if (typeof id !== 'string' || id.length > 128 || !s || typeof s !== 'object') continue;
        /** @type {Seen} */
        const kept = {};
        if (Number.isSafeInteger(s.l)) kept.l = s.l;
        if (Number.isSafeInteger(s.c)) kept.c = s.c;
        if (s.m === 1) kept.m = 1;
        map.set(id, kept);
      }
    }
  }

  serialise() {
    return { since: this.since, toldAt: this.toldAt, hosts: Object.fromEntries(this.hosts), clients: Object.fromEntries(this.clients) };
  }

  /**
   * One arrival. Says whether the row is due to be written.
   *
   * @param {'host'|'client'} kind @param {string} id @param {'legacy'|'canonical'} via
   * @param {number} since the move it is since @param {number} now @param {boolean} [mcp]
   */
  note(kind, id, via, since, now, mcp = false) {
    this.begin(since);
    const map = kind === 'host' ? this.hosts : this.clients;
    const seen = map.get(id) ?? {};
    if (via === 'legacy') seen.l = now;
    else seen.c = now;
    if (mcp) seen.m = 1;
    // Most recent last, so the first is the one to drop.
    map.delete(id);
    map.set(id, seen);
    const max = kind === 'host' ? MAX_SEEN_HOSTS : MAX_SEEN_CLIENTS;
    while (map.size > max) map.delete(/** @type {string} */ (map.keys().next().value));
    return now - this.savedAt >= SEEN_SAVE_MS;
  }

  /**
   * Since this move, forgetting anything seen since another: a move set
   * again for a different day starts its list again.
   *
   * @param {number} since
   */
  begin(since) {
    if (this.since === since) return;
    this.since = since;
    this.hosts.clear();
    this.clients.clear();
    this.toldAt = null;
    this.savedAt = 0;
  }

  /** @param {number} now */
  saved(now) {
    this.savedAt = now;
  }

  /**
   * Which address a machine last used since the move, or null when it has
   * not been seen since.
   *
   * @param {string} hostId @param {number} since
   * @returns {'legacy'|'canonical'|null}
   */
  hostOn(hostId, since) {
    if (this.since !== since) return null;
    return lastOn(this.hosts.get(hostId));
  }
}

/** @param {Seen|undefined} s @returns {'legacy'|'canonical'|null} */
function lastOn(s) {
  if (!s) return null;
  if (s.c !== undefined && (s.l === undefined || s.c >= s.l)) return 'canonical';
  return s.l !== undefined ? 'legacy' : null;
}

/** An MCP client's credential is issued under this name (src/mcp/routes.js, /oauth/token). */
export const MCP_CLIENT_NAME = 'an MCP client';

/**
 * What GET /api/moving answers after the move: everything not seen at the
 * new address since, a machine or device never seen at all included, which
 * reads `seenSinceMove: false` and `lastLegacyAt: null` and never "fine".
 *
 * @param {{ from: string, to: string, since: number, retiresAt: number }} move
 * @param {MovingSeen} seen
 * @param {Array<{ hostId: string, protocol: number|null, connected: boolean }>} hosts
 * @param {Array<{ id: string, name: string, email: string|null }>} clients
 */
export function movingList(move, seen, hosts, clients) {
  const current = seen.since === move.since;
  const of = (/** @type {Map<string, Seen>} */ map, /** @type {string} */ id) => (current ? map.get(id) : undefined);
  const still = (/** @type {Seen|undefined} */ s) => lastOn(s) !== 'canonical';
  const machines = hosts
    .filter((h) => still(of(seen.hosts, h.hostId)))
    .map((h) => {
      const s = of(seen.hosts, h.hostId);
      const protocol = Number.isInteger(h.protocol) ? h.protocol : null;
      const old = !(protocol !== null && protocol >= RELOCATE_PROTOCOL);
      return {
        hostId: h.hostId,
        protocol,
        lastLegacyAt: s?.l ?? null,
        seenSinceMove: s?.c !== undefined,
        canMove: !old && h.connected,
        handEdit: old ? handEdit(move.to) : null,
      };
    });
  /** @type {any[]} */
  const devices = [];
  /** @type {any[]} */
  const mcp = [];
  for (const c of clients) {
    const s = of(seen.clients, c.id);
    if (!still(s)) continue;
    const row = { id: c.id, name: c.name, email: c.email, lastLegacyAt: s?.l ?? null, seenSinceMove: s?.c !== undefined };
    (s?.m === 1 || c.name === MCP_CLIENT_NAME ? mcp : devices).push(row);
  }
  return { ok: true, moved: true, from: move.from, to: move.to, since: move.since, retiresAt: move.retiresAt, hosts: machines, devices, mcp };
}

/**
 * Is it time to tell the admins what still uses the old address? From two
 * weeks before it retires, once a week, while anything does.
 *
 * @param {{ retiresAt: number }} move @param {number|null} toldAt @param {number} now
 */
export function reminderDue(move, toldAt, now) {
  if (now < move.retiresAt - REMIND_FROM_MS || now >= move.retiresAt) return false;
  return toldAt === null || now - toldAt >= REMIND_EVERY_MS;
}

/**
 * The window a move is asked of the minter for: from the move, or a day ago
 * if later, so a box whose clock is a little behind still takes it, to the
 * retirement or 29 days on, whichever is first. Thirty days at most, which is
 * what the minter signs.
 *
 * @param {{ since: number, retiresAt: number }} move @param {number} now
 */
export function moveWindow(move, now) {
  return { notBefore: Math.max(move.since, now - DAY_MS), notAfter: Math.min(move.retiresAt, now + 29 * DAY_MS) };
}

/** A move signed with less than this left is asked for again. */
export const MOVE_REFRESH_MS = 7 * DAY_MS;

/**
 * How long a minter that refused a move, or could not be asked, is left alone
 * before the fleet asks again: every /api/me on the old address wants the
 * move, and a minter that is down would otherwise be asked, and the failure
 * logged, on each.
 */
export const MOVE_RETRY_MS = 60_000;
