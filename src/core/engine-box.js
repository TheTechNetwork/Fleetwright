// A box's side of engines (docs/engines.md): which engines it runs, the
// sign-in it hands a session's runner, and the note it writes when one
// engine stops and the next takes over.
//
// Everything here is the box's own knowledge and no other party's. The
// coordinator asks what a box runs and believes the answer; the session
// asks for a sign-in and is answered for its own member and nobody else.

import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { ENGINES, ENGINE_IDS, DEFAULT_ENGINE, HANDS_ON, IMAGE_ENGINES, ENGINES_OFF_RE, PROVIDERS_OFF_RE, ENGINES_PARAM_RE, API_PROVIDER_IDS, API_KEY_ITEMS, API_PROVIDERS, providerOf, credentialOf, decodeEngines, turnWords } from '../fleet/protocol/engines.js';
import { ENGINE_ITEMS, vaultEngineItem, keepEngineItem } from './vault-store.js';
import { emailFromActor } from './accounts.js';
import { RESULT_FILE } from '../fleet/protocol/tasks.js';
import { readVariant } from './sandbox-variant.js';

/** The file a box writes when one engine stops and the next takes over. */
export const HANDOFF_FILE = 'HANDOFF.md';
/** How much of what the engine last printed the note keeps, in characters. */
export const HANDOFF_TAIL = 2000;

/** Where a box's own admins keep the engines and API providers they turned off (`boxengines`), beside `sandbox-variant`. */
export const ENGINES_OFF_FILE = 'engines-off';
export const PROVIDERS_OFF_FILE = 'providers-off';

/** What a box's narrowing may name: the engines beside Claude Code, and the API providers. */
const OFFABLE_ENGINES = Object.freeze(ENGINE_IDS.filter((e) => e !== DEFAULT_ENGINE));

/**
 * One of the two lists of what is turned off, as it is on disk: [] when there
 * is no file, which is a box nobody narrowed, and NULL WHEN IT CANNOT BE READ,
 * which is cannot tell and never "nothing is off". A word in it that is not
 * one of `known` is left out, as a stored variant that is not one is.
 *
 * @param {{ stateDir?: string }} cfg @param {string} file @param {readonly string[]} known
 * @returns {string[]|null}
 */
function offList(cfg, file, known) {
  let text;
  try {
    // Inside the try, the state directory too: one that cannot be named is
    // cannot tell, and this is read for every health frame.
    if (!cfg.stateDir) return [];
    text = readFileSync(path.join(cfg.stateDir, file), 'utf8');
  } catch (e) {
    return /** @type {any} */ (e)?.code === 'ENOENT' ? [] : null;
  }
  const said = new Set(String(text).toLowerCase().split(/[\s,]+/));
  return known.filter((id) => said.has(id));
}

/**
 * What the image this box runs sessions in can run beside Claude Code, or
 * null for an image that is none of the published ones (sandbox-variant.js,
 * `custom`): nothing here can see into that one, so its operator's word
 * (`FLEETWRIGHT_ENGINES`) is all there is.
 *
 * @param {Parameters<typeof readVariant>[0]} cfg
 * @returns {readonly string[]|null|undefined}  undefined when which image it is cannot be told
 */
function imageEngines(cfg) {
  let variant;
  try {
    variant = readVariant(cfg);
  } catch {
    // A state directory that cannot be named: which image is cannot tell.
    return undefined;
  }
  return Object.hasOwn(IMAGE_ENGINES, variant) ? IMAGE_ENGINES[/** @type {keyof typeof IMAGE_ENGINES} */ (variant)] : null;
}

/** An operator's list, held to the ids in `known`, lower-cased and once each. @param {unknown} list @param {readonly string[]} known */
const named = (list, known) => [...new Set((Array.isArray(list) ? list : []).map((e) => String(e).trim().toLowerCase()).filter((e) => known.includes(e)))];

/**
 * What this box says of its engines (/api/state, docs/engines.md "What a
 * machine reports"), every field of it from one reading.
 *
 * THE IMAGE DECIDES; THE BOX'S OWN SETTINGS NARROW, AND NARROWING WINS. On
 * a published variant the engines are what its image carries
 * (IMAGE_ENGINES), cut to `FLEETWRIGHT_ENGINES` where the operator named
 * any, less what the box's admins turned off (`boxengines`). On an image of
 * the operator's own, `FLEETWRIGHT_ENGINES` is the whole of what it carries,
 * as it always was, and what is turned off does not apply. A box on `:engines` that names
 * neither variable runs both engines: that is new with protocol 25, and it is
 * what "the image decides" means.
 *
 * STILL ONLY IN A CONTAINER WITH THE SESSION'S SOCKET. Another engine runs
 * behind the runner, which reports to the session's own socket and asks it
 * for a sign-in, so a Mac, or a box with sessions out of a container, runs
 * Claude Code alone, whatever its image.
 *
 * The API providers an engine may bill to (docs/api-engines.md) are, on a
 * published image whose operator named no engines, every one there is
 * wherever OpenCode runs, cut to `FLEETWRIGHT_API_PROVIDERS` where named; on
 * an image of the operator's own, or wherever `FLEETWRIGHT_ENGINES` is set
 * (a box set up before protocol 25), only the ones that variable names, none
 * when it names none. Less, on either, what is turned off.
 *
 *   engines          what runs now, Claude Code first, or NULL when what
 *                    is turned off, or which image it is, cannot be read:
 *                    cannot tell, never "only Claude Code"
 *   enginesImage     what the image can run, Claude Code first, or null for
 *                    an image of the operator's own
 *   enginesOff       what the box's admins turned off ([] for nothing)
 *   apiProviders     the providers a key may be handed out for here ([]
 *                    for none, and while `engines` is null)
 *   apiProvidersOff  what the box's admins turned off of those
 *
 * @param {{ stateDir?: string, sandbox?: boolean, sandboxHookSocket?: boolean, engines?: string[], apiProviders?: string[], sandboxImage?: string, sandboxImagePinned?: boolean }} cfg
 * @returns {{ engines: string[]|null, enginesImage: string[]|null, enginesOff: string[]|null, apiProviders: string[], apiProvidersOff: string[]|null }}
 */
export function engineReport(cfg) {
  const image = imageEngines(/** @type {any} */ (cfg));
  const operator = named(cfg.engines, OFFABLE_ENGINES);
  // NOT ON AN IMAGE OF THE OPERATOR'S OWN: there its engines are the
  // operator's word alone, and no switch is drawn for them (docs/engines.md),
  // so a list left from when the box was on a published image does not
  // quietly narrow what the operator named.
  const enginesOff = image === null ? [] : offList(cfg, ENGINES_OFF_FILE, OFFABLE_ENGINES);
  const apiProvidersOff = offList(cfg, PROVIDERS_OFF_FILE, API_PROVIDER_IDS);
  const carried = image === null || image === undefined ? operator : image.filter((e) => !operator.length || operator.includes(e));
  /** @type {string[]|null} */
  let engines = null;
  if (enginesOff !== null && image !== undefined) {
    const more = cfg.sandbox && cfg.sandboxHookSocket ? carried.filter((e) => !enginesOff.includes(e)) : [];
    engines = [DEFAULT_ENGINE, ...more];
  }
  // THE OPERATOR'S WORD DECIDES THE PROVIDERS OF AN IMAGE OF THEIR OWN, as
  // it decides its engines: there, naming none is none, as it always was, so
  // a key is asked of no vault and handed to no session until they say so.
  // On a published image every provider is on and the list narrows it.
  //
  // AND OF A BOX SET UP BEFORE PROTOCOL 25, on a published image or not. The
  // docs then said to name the engines (FLEETWRIGHT_ENGINES) and, for a key,
  // the providers too; nothing set the first without meaning the second. So
  // where FLEETWRIGHT_ENGINES is set, naming no provider still means none,
  // and such a box asks no vault for anybody's keys. Only a box that names
  // neither is one where the image decides everything.
  const operatorProviders = named(cfg.apiProviders, API_PROVIDER_IDS);
  const operatorsWord = image === null || operator.length > 0;
  const listed = (/** @type {string} */ p) => (operatorsWord ? operatorProviders.includes(p) : !operatorProviders.length || operatorProviders.includes(p));
  const apiProviders = engines?.includes('opencode') && apiProvidersOff !== null
    ? API_PROVIDER_IDS.filter((p) => listed(p) && !apiProvidersOff.includes(p))
    : [];
  return {
    engines,
    enginesImage: image === null || image === undefined ? null : [DEFAULT_ENGINE, ...image],
    enginesOff,
    apiProviders,
    apiProvidersOff,
  };
}

/**
 * The engines this box runs, Claude Code first (engineReport).
 *
 * FOR RUNNING ONE, NOT FOR SAYING WHAT RUNS: where what is turned off cannot
 * be read this is Claude Code alone, because an engine its admins may have
 * turned off is not run on a guess. What the box REPORTS then is null
 * (engineReport), so nobody is told the others are not there.
 *
 * @param {Parameters<typeof engineReport>[0]} cfg
 * @returns {string[]}
 */
export function boxEngines(cfg) {
  return engineReport(cfg).engines ?? [DEFAULT_ENGINE];
}

/**
 * The metered API providers an engine on this box may bill to
 * (docs/api-engines.md, engineReport): every one wherever OpenCode runs,
 * cut to what the operator named and less what the box's admins turned off.
 *
 * @param {Parameters<typeof engineReport>[0]} cfg
 * @returns {string[]}
 */
export function boxApiProviders(cfg) {
  return engineReport(cfg).apiProviders;
}

/**
 * Turn engines and API providers off on this box, or back on (`boxengines`,
 * v25): each list given replaces what is off of its kind, `""` turning
 * nothing off, and a list left out (undefined) is left as it was. Written
 * beside `sandbox-variant`, 0644, and renamed into place, so a box that loses
 * power mid-write has the old list or the new one.
 *
 * Held to the protocol's own patterns (engines.js ENGINES_OFF_RE,
 * PROVIDERS_OFF_RE) here too: the command line is reachable from more than
 * the sidecar.
 *
 * @param {{ stateDir?: string }} cfg
 * @param {{ engines?: string, providers?: string }} lists
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
export function writeOffLists(cfg, lists) {
  for (const [given, re, file, kind] of /** @type {const} */ ([
    [lists.engines, ENGINES_OFF_RE, ENGINES_OFF_FILE, 'codex and opencode'],
    [lists.providers, PROVIDERS_OFF_RE, PROVIDERS_OFF_FILE, API_PROVIDER_IDS.join(' and ')],
  ])) {
    if (given === undefined) continue;
    if (typeof given !== 'string' || !re.test(given)) return { ok: false, message: `"${String(given).slice(0, 40)}" is not a comma list of ${kind}, or nothing.` };
    if (!cfg.stateDir) return { ok: false, message: 'this machine has no state directory to keep the setting in.' };
    const at = path.join(cfg.stateDir, file);
    const tmp = `${at}.tmp`;
    try {
      writeFileSync(tmp, given ? `${given}\n` : '', { mode: 0o644 });
      renameSync(tmp, at);
    } catch (e) {
      try { unlinkSync(tmp); } catch { /* nothing to clean up */ }
      return { ok: false, message: `could not write ${at}: ${/** @type {Error} */ (e).message}` };
    }
  }
  return { ok: true };
}

/**
 * Where a box's own admins keep what sessions started by sessions run on when
 * they land here (`boxengines.spawnEngines`, protocol 26), beside the two
 * lists above and written the same way.
 */
export const SPAWN_ENGINES_FILE = 'spawn-engines';

/**
 * What this box's admins set for sessions started by sessions
 * (docs/session-trees.md): an engines line in a member's form, `""` when
 * they set nothing here and the fleet's setting applies, and NULL WHEN IT
 * CANNOT BE READ. A child is never run on a guess at what the admins meant
 * (C-5): a file that cannot be read, or holds a line that does not read as
 * engines, is null, and the box starts no child until it can tell (H10), as
 * the coordinator places none here while health says null.
 *
 * @param {{ stateDir?: string }} cfg
 * @returns {string|null}
 */
export function spawnEnginesSetting(cfg) {
  let text;
  try {
    if (!cfg.stateDir) return null;
    text = readFileSync(path.join(cfg.stateDir, SPAWN_ENGINES_FILE), 'utf8');
  } catch (e) {
    return /** @type {any} */ (e)?.code === 'ENOENT' ? '' : null;
  }
  const line = String(text).trim();
  if (!line) return '';
  return ENGINES_PARAM_RE.test(line) && decodeEngines(line).ok ? line : null;
}

/**
 * Set what sessions started by sessions run on here, or clear it with `""`
 * (`/boxengines --spawn-engines=`). Held to checkEngines before anything is
 * written, because the command line is reachable from more than the
 * sidecar; written 0644 and renamed into place, like the lists above.
 *
 * @param {{ stateDir?: string }} cfg @param {string} line
 * @returns {{ ok: true } | { ok: false, message: string, bad?: boolean }}
 *   `bad`, for a line that is not engines: the message is checkEngines' own sentence
 */
export function writeSpawnEngines(cfg, line) {
  if (line !== '') {
    const read = decodeEngines(line);
    if (!read.ok) return { ok: false, bad: true, message: read.text };
    if (!ENGINES_PARAM_RE.test(line)) return { ok: false, bad: true, message: 'That is longer than an engines line may be.' };
  }
  if (!cfg.stateDir) return { ok: false, message: 'this machine has no state directory to keep the setting in.' };
  const at = path.join(cfg.stateDir, SPAWN_ENGINES_FILE);
  const tmp = `${at}.tmp`;
  try {
    writeFileSync(tmp, line ? `${line}\n` : '', { mode: 0o644 });
    renameSync(tmp, at);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* nothing to clean up */ }
    return { ok: false, message: `could not write ${at}: ${/** @type {Error} */ (e).message}` };
  }
  return { ok: true };
}

/**
 * Why this box does not run an engine, as the end of a sentence that begins
 * "<machine> does not run <engine>": what keeps it off, said as the image or
 * the machine's own setting and what turns it on, never as a variable name a
 * person on a phone cannot reach. Null when it does run it.
 *
 * In the order a person would have to undo them: sessions out of a container
 * run Claude Code alone whatever the image; an image without the engine has
 * nothing to turn on; and only then is it a setting.
 *
 * @param {Parameters<typeof engineReport>[0]} cfg @param {string} engine
 * @returns {string|null}
 */
export function whyNotRun(cfg, engine) {
  const r = engineReport(cfg);
  if (r.engines?.includes(engine)) return null;
  if (!(cfg.sandbox && cfg.sandboxHookSocket)) return ': it runs Claude Code alone, because its sessions are not in a container';
  if (r.engines === null) return ': it cannot read which engines its admins turned off, so it runs Claude Code alone until it can';
  if (r.enginesOff?.includes(engine)) return ': a machine admin turned it off, and turns it back on from the machine’s page in the Fleetwright app';
  if (r.enginesImage && !r.enginesImage.includes(engine)) return ': its session image does not have it, and a machine admin switches to the image with engines from the machine’s page in the Fleetwright app';
  if (r.enginesImage) return ': the machine’s own settings leave it out';
  return ': its operator’s own session image is not set up to run it';
}

/**
 * Which of a session's engines takes over from the one whose turn just
 * ended, as its place in the member's list, or -1 for none.
 *
 * Only for the endings another provider is the answer to (HANDS_ON): a
 * limit, a missing sign-in, the wrong model. Only from the engine the pane
 * is on now, so a late or repeated report of an earlier engine's ending
 * moves nothing. And only to an engine this box runs.
 *
 * @param {{ engines?: Array<{ engine: string, model?: string }>|null, engineAt?: number }|null|undefined} rec
 * @param {{ engine: string, reason: string }} turn
 * @param {string[]} runs  what this box runs (boxEngines)
 * @param {string[]} [providers]  the API providers it may bill to (boxApiProviders)
 */
export function nextEngine(rec, turn, runs, providers = []) {
  if (!rec?.engines || !HANDS_ON.includes(turn.reason)) return -1;
  const from = rec.engineAt ?? 0;
  if (rec.engines[from]?.engine !== turn.engine) return -1;
  return rec.engines.findIndex((e, i) => {
    const provider = providerOf(e);
    return i > from && runs.includes(e.engine) && (provider === null || providers.includes(provider));
  });
}

/**
 * An engine's runner asking the session's socket for its sign-in, or handing
 * a renewed one back.
 *
 * THE GRANT IS THE RECORD. A session is answered for a kind only when its
 * own record names an engine that runs on that kind, and always from the
 * vault of whoever the session runs as. So a Claude Code session cannot ask
 * for its member's Codex sign-in out of curiosity, and nothing a session
 * says chooses whose vault is read.
 *
 * @param {{ stateDir: string, sandbox?: boolean, sandboxHookSocket?: boolean, engines?: string[], apiProviders?: string[] }} cfg
 * @param {{ createdBy?: string|null, engines?: Array<{ engine: string, model?: string }>|null }|null|undefined} rec  the session's record
 * @param {string} kind
 * @param {string|null} value  null to ask; text to hand back a renewed sign-in
 * @returns {{ ok: true, kind: string, value?: string } | { ok: false, error: string, message: string }}
 */
export function answerEngineCredential(cfg, rec, kind, value = null) {
  if (!rec) return { ok: false, error: 'no_session', message: 'This machine has no record of this session.' };
  // WHAT ITS MEMBER'S ENGINES RUN ON: each engine's own item, or the key of
  // the provider its model names (docs/api-engines.md).
  const granted = (rec.engines ?? []).map((e) => credentialOf(e));
  if (!ENGINE_ITEMS.includes(kind) || !granted.includes(kind)) {
    return { ok: false, error: 'not_granted', message: 'This session’s member names no engine that runs on that sign-in.' };
  }
  // ONLY FOR AN ENGINE THIS BOX STILL RUNS. One its admins turned off, or
  // that its image no longer carries, is handed nothing, so a session that
  // began on it stops being able to use it. In plain characters, under 200:
  // the runner keeps nothing more of a turn's detail.
  const runs = boxEngines(cfg);
  if (!(rec.engines ?? []).some((e) => credentialOf(e) === kind && runs.includes(e.engine))) {
    const engine = (rec.engines ?? []).find((e) => credentialOf(e) === kind)?.engine ?? '';
    const says = ENGINES[/** @type {keyof typeof ENGINES} */ (engine)]?.says ?? 'That engine';
    return { ok: false, error: 'engine_off', message: `This machine does not run ${says} now, so no session here is handed what it runs on.` };
  }
  // A KEY, only for a provider this box's operator turned on. A box that was
  // told to stop billing a provider stops handing its key out, whatever the
  // vault left here before.
  //
  // SAID AS WHAT IT IS, with the provider's name and what turns it on. It
  // was "not granted" and "that API provider", which reached a person as
  // the turn's reason with nothing in it to act on. It has a code of its
  // own because nothing about the session is wrong: the box's operator has
  // a line to add.
  const provider = API_KEY_ITEMS.includes(kind) ? API_PROVIDER_IDS.find((id) => API_PROVIDERS[/** @type {keyof typeof API_PROVIDERS} */ (id)].item === kind) : undefined;
  const key = provider ? `${API_PROVIDERS[/** @type {keyof typeof API_PROVIDERS} */ (provider)].says} API key` : null;
  //
  // WHICH OF TWO WAYS IT IS OFF, because each has a different way back on: a
  // machine admin turned it off from the app (`boxengines`), or the
  // operator's own list on the machine leaves it out.
  if (API_KEY_ITEMS.includes(kind) && (!provider || !boxApiProviders(cfg).includes(provider))) {
    const says = provider ? API_PROVIDERS[/** @type {keyof typeof API_PROVIDERS} */ (provider)].says : 'that API provider';
    if (provider && engineReport(cfg).apiProvidersOff?.includes(provider)) {
      return { ok: false, error: 'provider_off', message: `${says} is turned off on this machine, so no session here runs on its API key. A machine admin turns it back on from this machine's page in the Fleetwright app.` };
    }
    return { ok: false, error: 'provider_off', message: `The operator of this machine has not turned ${says} on, so no session here runs on its API key. It is turned on in FLEETWRIGHT_API_PROVIDERS on this machine.` };
  }
  const who = emailFromActor(rec.createdBy ?? null) ?? String(rec.createdBy || '').toLowerCase();
  if (!who) return { ok: false, error: 'no_owner', message: 'Nobody was identified as this session’s owner, so there is no vault to read.' };
  if (value === null) {
    const held = vaultEngineItem(cfg, who, kind);
    if (!held) {
      // A KEY IS NOT A SIGN-IN, and its item's name is the vault's and nobody
      // else's: "holds no apikey:openrouter sign-in" was what a person read
      // on the session. So a key is called a key, by its provider's name,
      // with where one is kept, since the runner adds its "To sign it in"
      // only for an engine on a sign-in. What this box knows is what it
      // holds; whether the vault keeps a key this box was not handed is not
      // something it can say. In plain characters and under 200 of them:
      // the runner keeps nothing else of a turn's detail (engine.mjs, line).
      return key
        ? { ok: false, error: 'not_held', message: `This machine holds no ${key} for this member. To keep one: this member's Credentials in the Fleetwright app, ${key}.` }
        : { ok: false, error: 'not_held', message: `this machine holds no ${kind} sign-in for this member` };
    }
    return { ok: true, kind, value: held };
  }
  return keepEngineItem(cfg, who, kind, value)
    ? { ok: true, kind }
    : { ok: false, error: 'not_kept', message: 'That does not read as a newer copy of the sign-in this machine holds, so it was not kept.' };
}

/**
 * The note a box writes when one engine stops and another takes over
 * (docs/engines.md, "At a limit").
 *
 * MECHANICAL, AND IT SAYS SO. An engine at its limit cannot be asked to
 * summarize, so this is what the box can see: which engine stopped and why,
 * what the checkout says, and the last of the pane. It is a place to start
 * reading and not an account of the work.
 *
 * WHAT THE SESSION WAS ASKED IS NOT IN IT. The note is a file in the
 * workspace, committed on the task's branch, and it carried the session's
 * first message word for word: the words of a task, which this box keeps in
 * memory only and never on its disk (sessions.js, firstMessages). The next
 * engine is given them again as its own first message, so the note says
 * that, and where the brief is kept, and holds none of it.
 *
 * WHAT IT QUOTES CANNOT END THE QUOTE. The pane's tail and git's output are
 * somebody else's text inside a code fence, and a line of three backticks in
 * either closed the fence and made the rest of the note theirs to write, in
 * a file the next engine is told to read first. Each fence is one backtick
 * longer than the longest run inside it.
 *
 * @param {{
 *   turn: import('../fleet/protocol/engines.js').TurnEnded,
 *   next: { engine: string, model?: string },
 *   taskId?: string|null, taskBranch?: string|null,
 *   firstMessageHeld?: boolean,
 *   checkout?: { where: string, branch: string, status: string, log: string }|null,
 *   pane?: string|null,
 *   at: number,
 * }} facts
 *   `firstMessageHeld` is whether this box still has the session's first message to hand the next engine
 */
export function handoffNote({ turn, next, taskId = null, taskBranch = null, firstMessageHeld = false, checkout = null, pane = null, at }) {
  const says = (/** @type {string} */ id) => ENGINES[/** @type {keyof typeof ENGINES} */ (id)]?.says ?? id;
  const when = new Date(at).toISOString().replace('T', ' ').slice(0, 16);
  const tail = String(pane ?? '').replace(/\s+$/, '');
  /** Text in a code fence it cannot close. */
  const fenced = (/** @type {string} */ text) => {
    const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
    const fence = '`'.repeat(Math.max(3, longest + 1));
    return [fence, text, fence];
  };
  const brief = taskId ? ` The brief is on task ${taskId}’s page.` : '';
  const lines = [
    `# Handoff: ${says(turn.engine)} to ${says(next.engine)}`,
    '',
    `Written by this machine at ${when} UTC, not by either engine. It is what the machine could see, and a place to start reading.`,
    '',
    `- **Why:** ${turnWords(turn)}${turn.detail && turn.reason !== 'error' ? ` Its own words: ${turn.detail}` : ''}`,
    `- **Continuing on:** ${says(next.engine)}${next.model ? ` (${next.model})` : ''}`,
    ...(taskId ? [`- **Task:** ${taskId}${taskBranch ? `, on the branch ${taskBranch}` : ''}. Write ${RESULT_FILE} at the top of the workspace when you stop, as the first message says.`] : []),
    '',
    '## What was asked',
    '',
    firstMessageHeld
      ? `Not written here: the words a session is given are kept in no file on this machine. The engine that takes over is given them again as its own first message.${brief}`
      : `This machine no longer holds the first message of this session (it was restarted since), so the engine that takes over is given this note and no first message.${brief}`,
    '',
    '## The checkout',
    '',
    ...(checkout
      ? [
          `In \`${checkout.where}\`, on the branch \`${checkout.branch}\`.`,
          '',
          'Uncommitted changes (`git status --short`):',
          '',
          ...fenced(checkout.status.replace(/^\n+|\s+$/g, '') || '(none)'),
          '',
          'Last commits (`git log -5 --oneline`):',
          '',
          ...fenced(checkout.log.trim() || '(none)'),
        ]
      : ['No git checkout was found at the top of the workspace or one directory down.']),
    '',
    `## The last of what ${says(turn.engine)} printed`,
    '',
    ...fenced(tail ? tail.slice(-HANDOFF_TAIL) : '(nothing could be read off the pane)'),
    '',
  ];
  return lines.join('\n');
}

/** The line added to a session's first message for the engine that takes over. */
export function continuationMessage(/** @type {string|null} */ firstMessage, /** @type {string} */ from) {
  const lead = `You are continuing work that ${ENGINES[/** @type {keyof typeof ENGINES} */ (from)]?.says ?? from} began in this workspace and could not finish. Read ${HANDOFF_FILE} at the top of the workspace first: it says why it stopped and what the checkout looked like.`;
  return firstMessage ? `${firstMessage}\n\n----------\n\n${lead}` : lead;
}
