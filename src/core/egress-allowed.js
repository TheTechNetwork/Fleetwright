// Sites allowed from a phone (protocol 31, docs/egress.md "Allowing a site
// from the phone"): what this box keeps of them, and the one decision about
// each change.
//
// WHAT IT IS. A person who sees a site blocked on their phone can allow it,
// for their own sessions on this box (`me`), or, if they run the box, for
// everybody's (`machine`), over HTTPS or plain HTTP. The sidecar takes the
// request only with that person's own signature (sidecar.js #egressAllow),
// the hub writes it down here, and egress.js puts it on each affected
// person's proxy list and has the proxy read its lists again, so a session
// already running reaches the site within seconds.
//
// WHERE IT IS KEPT. `egress/machine-allowed.json` for everybody's, and
// `egress/<tag>/allowed.json` for one person's, beside the lists their proxy
// reads and never inside them: the lists are written from these, from the
// box's own settings and from the engines their sessions run, every time.
// Each is the service account's alone (0600), written beside itself and
// renamed into place, one change at a time.
//
// CANNOT TELL IS NOT NOTHING (C-5). A record that cannot be read allows
// nothing (the lists are written without it, which fails closed) and is
// reported as null, which a phone says as Unknown and offers nothing on, and
// a change to it is refused rather than written over what could not be read.
//
// WHAT IT NEVER HOLDS: an address. A list holds names, matched whole by the
// proxy, and a name that leads to an address the proxy never connects to
// (this box, another person's session, the cloud's metadata) is still
// refused there, whatever is allowed here.
//
// AND THE ONE SWITCH (protocol 33, docs/egress.md "The machine's own
// network"): whether every session here may reach this machine's own
// network, `egress/machine-lan.json`, off unless whoever runs the box turned
// it on from their phone (`egresslan`, which the sidecar takes only signed
// by them, sidecar.js #egressAllow). No file is off, which is how every box
// starts and how one that updated to this release finds itself. A record
// that cannot be read is off for the proxies and cannot tell for a phone.

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { normaliseEmail, ownerTag } from './accounts.js';
import { DEFAULT_HOSTS, REQUIRED_HOSTS, lanUnaware, proxied } from './egress.js';
import { ALLOW_KINDS, ALLOW_SCOPES, MACHINE_ALLOWED_MAX, PERSON_ALLOWED_MAX, allowSite } from '../fleet/protocol/egress.js';

/** Everybody's, under the egress directory. */
export const MACHINE_ALLOWED_FILE = 'machine-allowed.json';
/** One person's, in their directory beside their lists. */
export const PERSON_ALLOWED_FILE = 'allowed.json';
/** Whether sessions here may reach this machine's own network, under the egress directory. */
export const MACHINE_LAN_FILE = 'machine-lan.json';

/** @typedef {{ https: string[], http: string[] }} AllowedLists */

/** @param {{ stateDir: string }} cfg @param {string|null} tag  null for the machine's */
function fileOf(cfg, tag) {
  const dir = path.join(cfg.stateDir, 'egress');
  return tag === null ? path.join(dir, MACHINE_ALLOWED_FILE) : path.join(dir, tag, PERSON_ALLOWED_FILE);
}

/**
 * The sites allowed for everybody (`tag` null) or for one person, or null
 * when the record is there and cannot be read. None yet is empty lists.
 *
 * @param {{ stateDir: string }} cfg @param {string|null} tag
 * @returns {AllowedLists|null}
 */
export function readAllowed(cfg, tag) {
  let text;
  try {
    text = readFileSync(fileOf(cfg, tag), 'utf8');
  } catch (e) {
    return /** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT' ? { https: [], http: [] } : null;
  }
  try {
    const raw = JSON.parse(text);
    if (!raw || raw.v !== 1 || !Array.isArray(raw.https) || !Array.isArray(raw.http)) return null;
    const max = tag === null ? MACHINE_ALLOWED_MAX : PERSON_ALLOWED_MAX;
    /** @param {unknown[]} list */
    const names = (list) => [...new Set(list.map(allowSite).filter((s) => s !== null))].slice(0, max);
    return { https: /** @type {string[]} */ (names(raw.https)), http: /** @type {string[]} */ (names(raw.http)) };
  } catch {
    return null;
  }
}

/**
 * Written beside itself and renamed into place, the service account's alone.
 * @param {{ stateDir: string }} cfg @param {string|null} tag @param {AllowedLists} lists
 */
function writeAllowed(cfg, tag, lists) {
  const file = fileOf(cfg, tag);
  mkdirSync(path.dirname(file), { recursive: true });
  const next = path.join(path.dirname(file), `.${path.basename(file)}.new`);
  writeFileSync(next, `${JSON.stringify({ v: 1, https: lists.https, http: lists.http })}\n`, { mode: 0o600 });
  renameSync(next, file);
}

/**
 * What a person's proxy lists gain from here: everybody's and their own,
 * by kind. A record that cannot be read adds nothing: allowing what could
 * not be read would be a guess, and a narrower list is the safe one.
 *
 * `machine: false` leaves everybody's out, for the probe's own people
 * (egress-probe.js), whose lists must be the same on every box.
 *
 * @param {{ stateDir: string }} cfg @param {string} tag @param {{ machine?: boolean }} [opts]
 * @returns {AllowedLists}
 */
export function allowedFor(cfg, tag, { machine: withMachine = true } = {}) {
  const machine = (withMachine ? readAllowed(cfg, null) : null) ?? { https: [], http: [] };
  const own = tag === 'box' ? { https: [], http: [] } : readAllowed(cfg, tag) ?? { https: [], http: [] };
  return { https: [...new Set([...machine.https, ...own.https])], http: [...new Set([...machine.http, ...own.http])] };
}

/**
 * What /api/state says (`egressAllowed`): null where no session goes through
 * a proxy, or where the machine's record cannot be read; otherwise the
 * machine's lists and each person's who has any. A person's record that
 * cannot be read is left out of `people`, and said in the log.
 *
 * @param {{ stateDir: string, sandboxEgress?: string }} cfg
 * @returns {import('../fleet/protocol/egress.js').AllowedReport|null}
 */
export function allowedReport(cfg) {
  if (!proxied(cfg)) return null;
  const machine = readAllowed(cfg, null);
  if (!machine) return null;
  /** @type {import('../fleet/protocol/egress.js').AllowedPerson[]} */
  const people = [];
  /** @type {string[]} */
  let tags = [];
  try {
    tags = readdirSync(path.join(cfg.stateDir, 'egress'), { withFileTypes: true }).filter((d) => d.isDirectory() && /^[0-9a-f]{16}$/.test(d.name)).map((d) => d.name);
  } catch { /* no egress directory yet: nobody's */ }
  for (const tag of tags) {
    if (!existsSync(fileOf(cfg, tag))) continue;
    const own = readAllowed(cfg, tag);
    if (!own || (!own.https.length && !own.http.length)) continue;
    people.push({ owner: `person.${tag}`, https: own.https, http: own.http, more: 0 });
  }
  return { machine, people };
}

/** Each change waits for the one before it, so two at once cannot lose one. @type {Promise<unknown>} */
let changing = Promise.resolve();

/**
 * Why a site is allowed on every machine, or in this one's settings, and so
 * not a phone's to add or take off: the words for it, or null.
 * @param {{ sandboxEgressAllow?: string[], sandboxEgressAllowHttp?: string[] }} cfg
 * @param {string} site @param {'https'|'http'} kind
 */
export function alwaysAllowed(cfg, site, kind) {
  /** @param {unknown[]|undefined} list */
  const has = (list) => (list ?? []).some((h) => String(h).trim().toLowerCase() === site);
  if (kind === 'http') return has(cfg.sandboxEgressAllowHttp) ? 'in this machine’s own settings' : null;
  if (REQUIRED_HOSTS.includes(site)) return 'always, because Claude needs it';
  if (DEFAULT_HOSTS.includes(site)) return 'on every machine that limits sessions';
  if (has(cfg.sandboxEgressAllow)) return 'in this machine’s own settings';
  return null;
}

/**
 * One change to what is allowed from a phone, decided and written in one
 * step. Never throws: a refusal says why, and writes nothing.
 *
 * WHOSE `me` IS comes from the actor, never a parameter: the person the
 * fleet signed in, whose signature the sidecar has already checked. A
 * request that names nobody allows nothing for nobody.
 *
 * @param {import('../config.js').Config} cfg
 * @param {{ site: unknown, kind: unknown, scope: unknown, op: unknown, email: string|null }} asked
 * @returns {Promise<{ ok: true, changed: boolean, tag: string|null, text: string } | { ok: false, code: string, text: string }>}
 */
export function changeAllowed(cfg, asked) {
  const run = changing.then(() => changeNow(cfg, asked));
  changing = run.catch(() => {});
  return run;
}

/**
 * @param {import('../config.js').Config} cfg
 * @param {{ site: unknown, kind: unknown, scope: unknown, op: unknown, email: string|null }} asked
 * @returns {{ ok: true, changed: boolean, tag: string|null, text: string } | { ok: false, code: string, text: string }}
 */
function changeNow(cfg, asked) {
  /** @param {string} code @param {string} text */
  const refuse = (code, text) => /** @type {const} */ ({ ok: false, code, text: `${text} Nothing was changed.` });
  const site = allowSite(asked.site);
  const kind = ALLOW_KINDS.find((k) => k === asked.kind);
  const scope = ALLOW_SCOPES.find((s) => s === asked.scope);
  if (!site) return refuse('bad_params', 'A site is allowed by its name, like example.com, never by its address.');
  if (!kind || !scope || (asked.op !== 'add' && asked.op !== 'remove')) return refuse('bad_params', 'Say https or http, me or machine, and add or remove.');
  if (!proxied(cfg)) return refuse('egress_open', 'This machine does not send its sessions through a proxy, so it has no list to allow a site on.');
  const email = normaliseEmail(asked.email ?? '');
  if (scope === 'me' && !email) return refuse('not_signed_in', 'This request names nobody, so there is nobody to allow the site for.');
  const tag = scope === 'machine' ? null : ownerTag(email);
  const lists = readAllowed(cfg, tag);
  if (!lists) return refuse('egress_unreadable', 'The record of the sites allowed here cannot be read, so it is not written over. Whoever runs this machine can see why in its log.');
  const whose = scope === 'machine' ? 'everybody’s sessions' : 'your sessions';
  const over = kind === 'http' ? ' over plain HTTP' : '';
  const list = lists[kind];
  const always = alwaysAllowed(cfg, site, kind);
  if (asked.op === 'add') {
    if (always) return { ok: true, changed: false, tag, text: `${site} is already allowed${over} ${always}, so nothing was changed.` };
    if (list.includes(site)) return { ok: true, changed: false, tag, text: `${site} was already allowed${over} for ${whose} here.` };
    const max = scope === 'machine' ? MACHINE_ALLOWED_MAX : PERSON_ALLOWED_MAX;
    if (list.length >= max) {
      return refuse('egress_full', `This machine already allows ${max} sites${over} for ${whose} from a phone. Stop allowing one of them first.`);
    }
    writeAllowed(cfg, tag, { ...lists, [kind]: [...list, site] });
    return { ok: true, changed: true, tag, text: `Allowed ${site}${over} for ${whose} on this machine. Sessions already running reach it within a few seconds.` };
  }
  if (!list.includes(site)) {
    if (always) return refuse('egress_always', `${site} is allowed${over} ${always}, and that is not taken off from a phone.`);
    return { ok: true, changed: false, tag, text: `${site} was not allowed${over} for ${whose} here, so nothing was changed.` };
  }
  writeAllowed(cfg, tag, { ...lists, [kind]: list.filter((s) => s !== site) });
  const still = scope === 'me' && (readAllowed(cfg, null)?.[kind] ?? []).includes(site);
  return {
    ok: true,
    changed: true,
    tag,
    text: still
      ? `${site} is no longer allowed${over} for ${whose} here. It is still allowed for everybody’s sessions here, so a connection to it stays open.`
      : `${site} is no longer allowed${over} for ${whose} here, and a connection to it that was open is closed.`,
  };
}

/**
 * A person's own allowed sites, gone: for forget-person.js, when the fleet
 * forgets them. True when there was a record.
 * @param {{ stateDir: string }} cfg @param {unknown} email
 */
export function forgetAllowed(cfg, email) {
  const who = normaliseEmail(String(email ?? ''));
  if (!who) return false;
  const file = fileOf(cfg, ownerTag(who));
  if (!existsSync(file)) return false;
  rmSync(file, { force: true });
  return true;
}

// ── The machine's own network (protocol 33) ───────────────────────────────

/** @param {{ stateDir: string }} cfg */
const lanFile = (cfg) => path.join(cfg.stateDir, 'egress', MACHINE_LAN_FILE);

/**
 * Whether sessions here may reach this machine's own network: true only
 * where whoever runs it said so; false where nobody did (no record); null
 * where the record is there and cannot be read, which the proxies read as
 * refused and a phone as cannot tell.
 * @param {{ stateDir: string }} cfg
 * @returns {boolean|null}
 */
export function readLan(cfg) {
  let text;
  try {
    text = readFileSync(lanFile(cfg), 'utf8');
  } catch (e) {
    return /** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT' ? false : null;
  }
  try {
    const raw = JSON.parse(text);
    return raw?.v === 1 && typeof raw.lan === 'boolean' ? raw.lan : null;
  } catch {
    return null;
  }
}

/**
 * What /api/state says (`egressLan`): the switch, or null where it cannot be
 * said. Null too where it is off and a proxy here is from before the rule
 * and lets that network through anyway (egress.js lanUnaware): "off" would
 * be a claim the box cannot keep (C-5). Only asked where sessions go through
 * a proxy (http.js leaves it out elsewhere).
 * @param {{ stateDir: string, sandboxEgress?: string }} cfg
 * @returns {boolean|null}
 */
export function lanReport(cfg) {
  if (!proxied(cfg)) return null;
  const on = readLan(cfg);
  if (on === false && lanUnaware(cfg).size > 0) return null;
  return on;
}

/**
 * Turn the switch, written in one step, one change at a time with the
 * sites. Never throws: a refusal says why and writes nothing.
 *
 * WHO MAY is the sidecar's to have decided (signed by whoever runs the box,
 * and on a box that pins its admins one of them): this is the hub, which
 * takes the line it was handed.
 *
 * @param {import('../config.js').Config} cfg
 * @param {{ to: unknown }} asked
 * @returns {Promise<{ ok: true, changed: boolean, text: string } | { ok: false, code: string, text: string }>}
 */
export function changeLan(cfg, asked) {
  const run = changing.then(() => changeLanNow(cfg, asked));
  changing = run.catch(() => {});
  return run;
}

/**
 * @param {import('../config.js').Config} cfg
 * @param {{ to: unknown }} asked
 * @returns {{ ok: true, changed: boolean, text: string } | { ok: false, code: string, text: string }}
 */
function changeLanNow(cfg, asked) {
  /** @param {string} code @param {string} text */
  const refuse = (code, text) => /** @type {const} */ ({ ok: false, code, text: `${text} Nothing was changed.` });
  if (asked.to !== 'on' && asked.to !== 'off') return refuse('bad_params', 'Say on or off.');
  if (!proxied(cfg)) return refuse('egress_open', 'This machine does not send its sessions through a proxy, so nothing here keeps them off its own network.');
  const was = readLan(cfg);
  if (was === null) return refuse('egress_unreadable', 'The record of whether sessions here may reach this machine’s own network cannot be read, so it is not written over. Whoever runs this machine can see why in its log.');
  const on = asked.to === 'on';
  if (was === on) {
    return { ok: true, changed: false, text: on ? 'Sessions here could already reach this machine’s own network.' : 'Sessions here were already kept off this machine’s own network.' };
  }
  const file = lanFile(cfg);
  mkdirSync(path.dirname(file), { recursive: true });
  const next = path.join(path.dirname(file), `.${path.basename(file)}.new`);
  writeFileSync(next, `${JSON.stringify({ v: 1, lan: on })}\n`, { mode: 0o600 });
  renameSync(next, file);
  return {
    ok: true,
    changed: true,
    text: on
      ? 'Sessions on this machine may now reach its own network: its LAN, carrier-grade NAT and Tailscale addresses, and IPv6 unique local addresses. Sessions already running reach it within a few seconds.'
      : 'Sessions on this machine are kept off its own network again, and a connection to it that was open is closed.',
  };
}
