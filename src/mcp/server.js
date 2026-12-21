// The fleet as an MCP server.
//
// "An MCP server is a thin adapter over /api/intent, not new architecture" —
// ROADMAP, and it turned out to be true. The intent protocol was designed as a
// fixed set of typed verbs with structured replies and refusals that name a
// reason, which is the same shape MCP asks for, so the tools are GENERATED from
// the verb registry rather than written out (see tools.js).
//
// WHAT THIS IS, PRECISELY. A member of the fleet, holding one device credential,
// with exactly that person's visibility. Not an admin channel and not a second
// authority: the coordinator decides what a caller may do and has not changed.
// If the credential belongs to somebody who can see three sessions, so does the
// agent using this.
//
// NO SDK. MCP over stdio is JSON-RPC 2.0 with a handful of methods that
// matter, and this repository ships one runtime dependency on purpose. A
// dependency is worth adding when it does something hard; framing
// `{"jsonrpc":"2.0"}` is not hard, and the protocol is small enough to read in
// one sitting. It is read in sandbox/mcp-wire.mjs, which the two MCP servers
// inside sessions use too: both eras of the protocol, MCP tasks, and the
// framing, once for all three. This file is the fleet's tools and words.
//
// Framing is newline-delimited JSON, which is what the stdio transport uses.

import { toolsFor, verbOfTool, DEFAULT_DENY } from './tools.js';
import { dispatchRunner, cancelRunner } from '../core/runners.js';
import { describeRunnerAuth } from '../core/runner-auth-words.js';
import { oneLine, LABEL_RE } from '../core/text.js';
import { hostReported, rcLink } from '../fleet/coordinator/core.js';
import { packetWords, RESULT_FILE } from '../fleet/protocol/tasks.js';
import { routeWords } from '../fleet/protocol/routing.js';
import { fromMarkdown } from '../fleet/protocol/members.js';
import { checkpointFromWords } from '../fleet/protocol/checkpoint.js';
import { serveMcp, McpError, CODES } from '../../sandbox/mcp-wire.mjs';
import { backAtPrompt, awaitingSince, askingFrom, describeStillness, runOutcome, delegateOutcome, MCP_TASK_ID_RE } from '../fleet/coordinator/mcp-tasks.js';
import { ENGINES, API_PROVIDERS, checkEngines, decodeEngines, enginesWords } from '../fleet/protocol/engines.js';

/**
 * MCP revisions this server understands, newest first.
 *
 * NEGOTIATED, NOT ANNOUNCED. This used to be one constant answered to every
 * client regardless of what they asked for, and Claude Code 2.1.251 — which
 * opens with `2025-11-25` — responded by reporting
 *
 *     Client.listTools() called but server does not advertise tools capability
 *
 * and calling no tools at all. Every unit test passed; the server was simply
 * invisible. A hardcoded version is not "following the convention", it is
 * ignoring the half of the handshake that exists to be answered.
 *
 * The spec's rule is: echo the client's version if you support it, otherwise
 * answer with your own and let the client decide. Nothing in `tools/list` or
 * `tools/call` differs across these revisions, so supporting them is a matter
 * of saying so.
 */
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

/** The legacy log levels, least to most severe, as logging/setLevel names them. */
const LOG_LEVELS = Object.freeze({ debug: 0, info: 1, notice: 2, warning: 3, error: 4, critical: 5, alert: 6, emergency: 7 });

/**
 * What a client is told about each tool besides its words, under the modern
 * revision (MCP tool annotations): hints, which Claude Code acts on. A read
 * is run in parallel with other reads, and retried once over HTTP after a
 * dropped connection; so is a call that is safe to repeat. A call that ends
 * or throws away somebody's work says so.
 *
 * NOT FOR A LEGACY CLIENT, whose tool list is exactly what it was
 * (test/mcp-legacy-wire.test.js).
 *
 * @param {{ verb: string|null, mutating: boolean, name: string }} tool
 */
function annotationsFor(tool) {
  if (!tool.mutating) return { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
  return { readOnlyHint: false, destructiveHint: DESTRUCTIVE.has(String(tool.verb)), idempotentHint: false };
}

/** The verbs whose work cannot be had back: a session ended, binned, a machine gone. */
const DESTRUCTIVE = new Set(['stop', 'forget', 'purge', 'endrunner', 'reboot', 'deletefile', 'vmctl', 'lasting', 'unlink']);

/**
 * @typedef {object} Options
 * @property {string} coordinator   origin of the fleet
 * @property {string} credential    a device token (fwk_…)
 * @property {string[]|null} [allow] verbs to expose beyond the safe set
 * @property {number} [budgetMinutes] how long work here is expected to take
 * @property {typeof fetch} [fetch]
 * @property {(line: string) => void} [write]
 * @property {(m: string) => void} [log]
 * @property {() => number} [now]
 * @property {(ms: number) => Promise<void>} [sleep]
 * @property {number} [watchMs]   how often to look at started sessions; 0 disables
 * @property {Set<string>|null} [started]  sessions this caller started, when the transport keeps them
 * @property {number} [maxWaitMs]  ceiling on a blocking tool, for transports with
 *   a request timeout. Over stdio a long wait is just a long wait; over HTTP an
 *   uncapped one is a dropped connection, which a client cannot tell from a
 *   broken server.
 * @property {(fn: () => void, ms: number) => any} [setTimer]
 * @property {(() => string|null|Promise<string|null>)|null} [githubToken]  the person's own GitHub
 *   token on THIS computer, for starting a runner with no permanent box. Only
 *   the stdio server has one: it runs as the person, where `gh` is signed in.
 *   The hosted server leaves it out and provisions through a box as before.
 * @property {string|null} [notice]  one line the client is told in the
 *   instructions and after every tool result: that the fleet it was added at
 *   has moved, and where (src/fleet/coordinator/moving.js, mcpNotice). Only
 *   the hosted server on a fleet's old address after its move sets it.
 */

/**
 * What to tell the caller when the intent never came back.
 *
 * "Could not reach the fleet" was said for EVERY failure, and it is a claim
 * about the network. When the thing that actually broke was a bug inside this
 * server, that sentence sent the reader looking at hosts, at connectivity, at
 * their own credential — none of which were involved. One agent spent a whole
 * session concluding "the fleet is down" from a `this`-reference error.
 *
 * A caller can act on "retry" and can act on "tell the operator". They cannot
 * act on a sentence that names the wrong layer.
 *
 * @param {unknown} e
 */
function describeFailure(e) {
  const message = String(/** @type {any} */ (e)?.message || e);
  // A TypeError from the runtime is this server misusing an API — never a
  // network condition. Nothing the caller varies will change it.
  // A BODY THAT WILL NOT PARSE IS NOT AN OUTAGE. `Unexpected token 'e',
  // "error code: 1101" is not valid JSON` was reported as "the fleet may be
  // down; retrying is reasonable" — advice that could not work, for an error
  // that was not what it said. The same mistake this function was written to
  // fix, in a new place: naming the wrong layer.
  //
  // The parse failure is the evidence, so quote what actually arrived rather
  // than a guess about why.
  if (/is not valid JSON|Unexpected token|JSON\.parse/i.test(message)) {
    return (
      `The coordinator answered with something that is not JSON: ${message}. ` +
      'That is a gateway or a server error rather than a refusal from the fleet — a Cloudflare "error code: 1101" ' +
      'means the Worker threw. Retrying will not change it; whoever operates this coordinator needs its logs.'
    );
  }
  const internal = e instanceof TypeError || /Illegal invocation|is not a function|Cannot read /i.test(message);
  return internal
    ? `The MCP server itself failed before it could reach the fleet: ${message}. ` +
        'This is a bug in the server, not a problem with your request or with the fleet — ' +
        'nothing you change will get past it. Whoever operates this coordinator has to fix it.'
    : `Could not reach the fleet: ${message}. The fleet may be down or this coordinator unreachable; retrying is reasonable.`;
}

// fleet_await's words and the evidence they rest on are shared with the
// coordinator, which says the same of a session in an MCP task
// (src/fleet/coordinator/mcp-tasks.js). Exported here as they always were.
export { backAtPrompt };

/** What an older coordinator, with no tasks, is said to be. */
const NO_TASKS = 'This coordinator does not keep tasks yet, so there are none to list, make or hand on.';

const NO_BUDGETS = 'This coordinator does not count what members spend yet, and asks for no approvals.';
const NO_ROUTING = 'This coordinator does not route tasks yet: a task goes to the member it is given to and to nobody else.';

/**
 * The fleet's routing in words: the mode and what it means, the rules, and
 * whether a pick can be a model's.
 *
 * @param {{ routing: { mode: string, rules: Array<{ workType: string, member: string }>, updatedBy?: string|null }, model?: boolean }} r
 */
function describeRouting(r) {
  const mode = String(r.routing.mode);
  const means = {
    off: 'Routing is off. A task with no assignee stays with nobody, unless the task itself asks to be routed.',
    manual: 'Routing is manual. A task with no assignee goes by the rules below; a pick among several members is asked of a person.',
    auto: r.model
      ? 'Routing is auto. A task with no assignee goes by the rules below; a pick among several members is the fleet’s model’s, and a person is asked when the model gives no usable answer.'
      : 'Routing is auto, and this fleet has no model to pick with, so a pick among several members is asked of a person.',
  }[mode] ?? `Routing is ${mode}.`;
  const rules = Array.isArray(r.routing.rules) ? r.routing.rules : [];
  return [
    means,
    rules.length ? 'Rules, by kind of work:' : 'No rules by kind of work.',
    ...rules.map((x) => `  ${x.workType} → ${x.member}`),
    'A task somebody was given is never moved, and routing only chooses among members the person asking could have assigned it to by hand.',
    ...(r.routing.updatedBy ? [`Last changed by ${r.routing.updatedBy}.`] : []),
  ].join('\n');
}

/** What a call that would set a member's budget is told (docs/budgets.md, "Where it shows"). */
const BUDGET_NOT_HERE =
  'A member’s budget is set by a person, from the app’s Org screen, and not from here: it is what a start past it waits on. Nothing was changed.';

/** When, to the minute, in UTC: a task's times are read by agents and people in different places. */
const taskTime = (/** @type {unknown} */ at) => (Number(at) > 0 ? `${new Date(Number(at)).toISOString().replace('T', ' ').slice(0, 16)} UTC` : 'an unknown time');

/**
 * One task on one line: its id, state, title, whose it is, and what holds it.
 *
 * @param {any} t
 */
function taskLine(t) {
  const state = t.state === 'returned' && t.result ? `returned: ${String(t.result.outcome).toUpperCase()}` : String(t.state);
  const held = t.lock?.session ? ` · ${t.lock.session} on ${t.lock.hostId}${t.lock.connected === false ? ' (not connected)' : ''}` : '';
  return `${t.id} [${state}] ${oneLine(t.title, 120)} → ${t.assignee || 'nobody'}${held}`;
}

/**
 * One task as an agent needs it. `full` adds the brief, the result and every
 * change of hands.
 *
 * @param {any} t @param {boolean} [full]
 */
function describeTask(t, full = false) {
  if (!t || typeof t !== 'object') return 'The fleet sent no task.';
  const lines = [taskLine(t), `Branch ${t.branch}${t.repo ? ` in ${t.repo}` : ''}, as its sessions are told. Nothing here checked that it exists.`];
  if (t.lock) {
    lines.push(
      t.lock.session
        ? `Held by ${t.lock.session} on ${t.lock.hostId} since ${taskTime(t.lock.at)}, started by ${t.lock.by}.` +
          (t.lock.connected === false ? ` ${t.lock.hostId} is not connected, so the fleet cannot tell whether it is still working.` : '') +
          (t.lock.readyAt ? ` It came back to its prompt at ${taskTime(t.lock.readyAt)} and wrote no ${RESULT_FILE}.` : '')
        // NOT "NOT YET" once the wait is over and the box is away
        // (protocol/tasks.js, holdLock): the fleet keeps the lock because
        // it cannot tell, and an agent told "not yet" waits for nothing.
        : t.lock.unheardSince
          ? `A session was asked for on ${t.lock.hostId} at ${taskTime(t.lock.at)} by ${t.lock.by}. The box did not answer and has not been heard from since, so the fleet cannot tell whether a session is working on it there. ` +
            `The task is held until ${t.lock.hostId} reports. If that box is gone, fleet_task with action release frees the task; it does not stop a session.`
          : `A session was asked for on ${t.lock.hostId} at ${taskTime(t.lock.at)} by ${t.lock.by}, and the box has not answered yet.`,
    );
  }
  if (t.parent) lines.push(`Delegated from ${t.parent}.`);
  // HOW IT CAME TO BE WHOSE IT IS, or why it is nobody's (docs/routing.md).
  // The fleet's own sentence; the ids in it are members' ids.
  if (t.route?.how) lines.push(`Routing: ${routeWords(t.route)}${t.routing ? ` (this task’s own mode is ${t.routing})` : ''}`);
  else if (t.routing) lines.push(`Routing: this task’s own mode is ${t.routing}.`);
  if (!full) return lines.join('\n');
  lines.push('', 'Brief:', String(t.brief ?? ''));
  if (t.note) lines.push('', `Reopened: ${t.note}`);
  if (t.result) lines.push('', 'Result, as the session wrote it:', packetWords(t));
  if (Array.isArray(t.handoffs) && t.handoffs.length) {
    lines.push('', 'Handoffs:');
    for (const h of t.handoffs) {
      const who = [h.from ? `from ${h.from}` : '', h.to ? `to ${h.to}` : '', h.session ? `${h.session}${h.hostId ? ` on ${h.hostId}` : ''}` : '', h.task ? `task ${h.task}` : ''].filter(Boolean).join(', ');
      lines.push(`  ${taskTime(h.at)}  ${h.kind}${who ? ` (${who})` : ''} by ${h.by || 'the fleet'}${h.note ? `: ${oneLine(h.note, 300)}` : ''}`);
    }
  }
  return lines.join('\n');
}

/**
 * The VM images this person can start a machine from, as `fleet_status`
 * prints them under the hosts.
 *
 * `provision` for platform `vm` or `lab` asks for a `template` "as status
 * lists it", and status never listed one: the coordinator's snapshot has
 * carried `vmImages` since the first pool, and only the phones drew it. An
 * agent asked to make a Proxmox VE machine had the image on the cluster, the
 * box holding the token, the tool to make it, and no way to learn the one id
 * the tool needs. Asked for as "fix the bug then", after exactly that.
 *
 * NULL IS "COULD NOT TELL" (C-5), said as such: an older coordinator, or a
 * snapshot that did not arrive. An empty list is an answer, and says why.
 *
 * Each line carries the id `template` takes, and under it the ids `network`
 * and `group` take, because those are the next things the same call asks for.
 * Names are the person's and held to one line; ids are the coordinator's.
 *
 * @param {any[]|null} images
 */
function describeVmImages(images) {
  if (!Array.isArray(images)) {
    return 'VM images: could not ask the coordinator which images you can start a VM from.';
  }
  // A `sandbox` IMAGE THAT IS NOT ON A BOX OF THE PERSON'S OWN is not one
  // this release makes: an older coordinator could list a sandbox provider's,
  // and this one leaves them out (core.js, xoFor). Not said as anything,
  // because every way of saying it here would be wrong about where it runs.
  images = images.filter((/** @type {any} */ i) => !(i?.kind === 'sandbox' && i.own !== true));
  if (!images.length) {
    return (
      'VM images: none. No connected box holds a hypervisor token of yours that offers one, ' +
      'so fleet_provision cannot make a vm or lab machine for you yet.'
    );
  }
  const lines = ['VM images (fleet_provision platform `vm`, `template` = the id):'];
  for (const i of images) {
    if (!i || typeof i.template !== 'string') continue;
    // ONE ON A BOX OF THE PERSON'S OWN is said apart from a hypervisor's
    // (docs/api-engines.md): a container on that box, with no network,
    // restart or resize of its own.
    const kind =
      i.kind === 'sandbox'
        ? `on ${oneLine(String(i.provider || 'one of your machines'), 24)}, one of your own machines: a container there that ends on a timer`
        : i.kind === 'proxmox'
          ? 'Proxmox VE'
          : i.kind === 'xo'
            ? 'Xen Orchestra'
            : 'hypervisor';
    const where = [kind, i.address && i.kind !== 'sandbox' ? oneLine(String(i.address), 120) : null, i.poolName ? `pool ${oneLine(String(i.poolName), 60)}` : null]
      .filter(Boolean)
      .join(', ');
    const by = Array.isArray(i.hosts) && i.hosts.length ? ` — made by ${i.hosts.map((/** @type {any} */ h) => oneLine(String(h), 64)).join(', ')}` : '';
    lines.push(`- ${oneLine(String(i.name || 'unnamed image'), 80)}: template ${i.template} (${where})${by}`);
    const named = (/** @type {any[]} */ list) => list.map((n) => `${oneLine(String(n.name || n.id), 60)} (${n.id})`).join(', ');
    if (Array.isArray(i.networks) && i.networks.length) lines.push(`    networks: ${named(i.networks)}`);
    if (Array.isArray(i.groups) && i.groups.length) lines.push(`    groups: ${named(i.groups)}`);
    if (Array.isArray(i.labs) && i.labs.length) {
      lines.push(
        `    labs (platform \`lab\`, \`network\` = the id): ` +
          i.labs.map((/** @type {any} */ l) => `${oneLine(String(l.name || l.id), 60)} (${l.id}, ${l.free ? 'free' : 'in use'})`).join(', '),
      );
    }
  }
  return lines.join('\n');
}

/**
 * The session record out of a `status` reply.
 *
 * THE REPLY HAS NEVER HAD A `session` KEY. Both callers read
 * `reply.session ?? reply` and then `.status`, which is `undefined` on every
 * real fleet — the coordinator answers `{ ok, text, sessions: [record] }`, the
 * shape `/status <name>` has always returned (src/adapters/commands.js).
 *
 * So `fleet_await` — the tool this server calls the path that works — could
 * never see a session end, and polled until its own timeout while telling the
 * caller it was "still running". The watcher shared the parse and therefore
 * emitted no notification, ever, on a live fleet.
 *
 * IT PASSED BECAUSE THE FAKE FLEET INVENTED THE SHAPE. `check-mcp-client.mjs`
 * answers `{ ok: true, session: { status: 'stopped' } }`, so the feature was
 * correct against the harness and blind against the coordinator. That is a
 * THIRD way that harness has lied, on top of the two already written down in
 * it — and the reason its fake now answers in the real shape.
 *
 * Matched by name when there is one, because `list` returns many.
 *
 * @param {any} reply
 * @param {string} [name]
 */
function sessionFrom(reply, name = '') {
  const many = Array.isArray(reply?.sessions) ? reply.sessions : null;
  if (many) {
    const found = name ? many.find((/** @type {any} */ s) => s?.name === name) : many[0];
    if (found) return found;
  }
  // `session` and the bare reply are kept as fallbacks rather than deleted: a
  // host that answers either still works, and neither costs anything.
  return reply?.session ?? reply ?? null;
}

/**
 * A box's `platform`, as one line of clauses, or null when it said nothing.
 * Only what it said: a field it left out is left out here too.
 *
 * @param {any} p
 */
function describePlatform(p) {
  if (!p || typeof p !== 'object') return null;
  const os = p.os === 'darwin' ? 'macOS' : p.os === 'linux' ? 'Linux' : null;
  const where = os === 'macOS' ? 'on macOS' : 'from the fleet';
  const said = [
    os && `${os}${p.service === 'systemd' || p.service === 'launchd' ? ` under ${p.service}` : ''}`,
    p.sandbox === 'unavailable' && 'no sandbox, so only its admins start sessions there',
    p.reboot === 'unavailable' && `reboot not available ${where}`,
    p.systemUpgrades === 'unavailable' && `system upgrades not available ${where}`,
    p.selfRestart === true && 'restarts itself to apply an update',
    p.selfRestart === false && 'does not restart itself to apply an update',
    p.autoRevert === true && 'puts back an update that does not start',
    p.autoRevert === false && 'does not put back an update that does not start',
  ].filter(Boolean);
  return said.length ? said.join('; ') : null;
}

/**
 * A health frame, as something a model can act on.
 *
 * Not JSON.stringify: the frame carries fields that answer nothing here
 * (protocol version, the raw session list) and the two that decide whether work
 * can be placed — free capacity and whether Claude is logged in — would be
 * buried among them.
 *
 * @param {any} h
 */
function describeHealth(h) {
  const lines = [];
  // WHICH BOX. On a two-host fleet this returned capacity, load and a login
  // banner with no host name anywhere in it, and a beta tester could not tell
  // which machine they were reading about.
  //
  // I closed that issue (#311) on the strength of the same commit that fixed
  // the login banner, and the banner was all it fixed. Caught by running the
  // tool afterwards rather than by re-reading the diff.
  //
  // THE BOX WROTE THIS FRAME, so what it names is held to one line and its
  // tags to what a tag is (text.js LABEL_RE), whatever the coordinator in
  // front of it did. Joined as sent, a box's labels were lines of its own in
  // an admin's agent's fleet_health (eighth audit). The coordinator drops
  // such a label too (registry.js attributed); this is the renderer not
  // relying on it.
  if (h.hostId) lines.push(oneLine(h.hostId, 64));
  if (typeof h.running === 'number' && typeof h.maxSessions === 'number') {
    lines.push(`${h.running}/${h.maxSessions} sessions running, ${h.free ?? '?'} free`);
  }
  // WHAT THE ROOM IS MEASURED IN (core/capacity.js): a box takes sessions
  // while it has memory and is not too busy, so both are said.
  if (typeof h.freeMemBytes === 'number' && typeof h.totalMemBytes === 'number') {
    const gb = (/** @type {number} */ b) => (b / 1024 ** 3).toFixed(1);
    lines.push(`memory ${gb(h.freeMemBytes)}GB available of ${gb(h.totalMemBytes)}GB`);
  }
  // ON HOW MANY CORES, when the box says: 20 is quiet on eight and the start
  // of a simulator boot on three.
  if (Array.isArray(h.loadavg) && h.loadavg.length) {
    lines.push(`load ${h.loadavg.map(Number).join(' ')}${typeof h.cpus === 'number' ? ` on ${h.cpus} core${h.cpus === 1 ? '' : 's'}` : ''}`);
  }
  if (Array.isArray(h.labels)) {
    const tags = h.labels.filter((/** @type {unknown} */ l) => typeof l === 'string' && LABEL_RE.test(l));
    lines.push(`tags: ${tags.length ? tags.join(', ') : 'none'}`);
  }
  // THE ENGINES IT RUNS (docs/engines.md). A machine from before engines
  // says nothing, which is Claude Code alone, and is printed as nothing
  // rather than as a list nobody sent.
  if (Array.isArray(h.engines)) {
    const runs = h.engines.filter((/** @type {unknown} */ e) => typeof e === 'string' && Object.hasOwn(ENGINES, e));
    if (runs.length) lines.push(`engines: ${runs.join(', ')}`);
  }
  // THE API PROVIDERS IT RUNS (docs/api-engines.md): from protocol 25 every
  // one wherever OpenCode runs, less what the machine turned off. An engine
  // that bills an API key goes only to a machine that names its provider
  // here. One that says nothing has none on, and prints nothing.
  if (Array.isArray(h.apiProviders)) {
    const on = h.apiProviders.filter((/** @type {unknown} */ p) => typeof p === 'string' && Object.hasOwn(API_PROVIDERS, p)).map((/** @type {string} */ p) => API_PROVIDERS[/** @type {keyof typeof API_PROVIDERS} */ (p)].says);
    if (on.length) lines.push(`API providers: ${on.join(', ')}`);
  }
  // WHETHER A SESSION CAN ACTUALLY RUN — and `loggedIn` is not that fact.
  //
  // This said "NOT LOGGED IN — a session here cannot do anything" whenever
  // `loggedIn` was false, which under one-account-per-person is the ORDINARY
  // state of every box. The health frame's own comment says so: claudeAccounts
  // replaced loggedIn as the thing to judge a host on, "a machine has no Claude
  // account of its own any more". I read the field and ignored the paragraph
  // beside it.
  //
  // Two beta testers hit it from opposite ends of the funnel. One believed the
  // fleet was down and was a call away from giving up; the other filed it while
  // `fleet_start` was working on the same box in the same minute. It is the
  // most expensive sentence this server has ever printed.
  //
  // claudeAccounts is the real signal, and null is CANNOT TELL — an older host
  // that does not send it must not be reported as broken.
  // A runner with nobody linked is the ordinary case and has an answer of its
  // own: what its sessions run on (core/runner-auth-words.js). Reported as "cannot
  // do anything" beside a session that was running on the repository's key.
  const runner = h.claudeAccounts === 0 ? describeRunnerAuth(h.runnerAuth) : null;
  if (runner) {
    lines.push(`claude: ${runner}`);
  } else if (typeof h.claudeAccounts === 'number') {
    lines.push(
      h.claudeAccounts > 0
        ? `claude: ${h.claudeAccounts} login${h.claudeAccounts === 1 ? '' : 's'} here — sessions run as whoever starts them`
        // THE REMEDY IS THE VAULT. It named Telegram, which is archived, and
        // then a sign-in on the box, which is gone: a person's login is kept
        // in their vault and a host has it once they approve that host.
        : 'claude: NOBODY’S VAULT GIVES THIS HOST A CLAUDE LOGIN — a session started here cannot do anything. ' +
            'Keep your Claude login under You › Credentials in the app, and approve this machine from its page.',
    );
  } else if (h.loggedIn === true) {
    // An older host with no claudeAccounts field. Its own login is all we know.
    lines.push('claude: the box itself is logged in (this host predates per-person accounts)');
  }
  if (h.hub && h.hub.reachable === false) lines.push('hub: unreachable from the sidecar');
  // WHAT THE MACHINE UNDER IT IS AND CAN DO FROM HERE (registry.js
  // platformShape): a Mac has no sandbox, no reboot and no system upgrades
  // from the fleet, and an agent about to ask for one should read that
  // first. Each part only as the box said it; a box that said nothing prints
  // nothing, because absent is cannot tell and not "available".
  const platform = describePlatform(h.platform);
  if (platform) lines.push(`platform: ${platform}`);

  // THE COUNTDOWN, BEFORE IT MATTERS. A returning beta tester learned their
  // token had eleven minutes left from `fleet_verify`, which they called out of
  // desperation after everything else had misled them. By then they had spent
  // most of the eleven minutes reading errors.
  //
  // The state travels on every health frame. Only `verify` ever looked at it.
  if (h.credential?.state === 'expired') {
    lines.push(
      h.credential.refreshable === false
        ? 'credential: EXPIRED and cannot renew itself — sessions started here come up signed out'
        : 'credential: expired, and due to renew itself',
    );
  } else if (Number.isFinite(Number(h.credential?.expiresAt))) {
    const mins = Math.round((Number(h.credential.expiresAt) - Date.now()) / 60_000);
    if (mins <= 60) lines.push(`credential: ${mins <= 0 ? 'expiring now' : `${mins} minutes left`}`);
  }

  // AND WHETHER THIS BOX IS BEHIND. A host two releases back refuses verbs the
  // coordinator offers, and nothing said so until somebody tripped over it —
  // the tester met it as "does not know that command" on their sixth call.
  if (Number(h.updates?.appBehind) > 0) {
    lines.push(
      `code: ${h.updates.appBehind} commit${h.updates.appBehind === 1 ? '' : 's'} behind — it may refuse newer verbs. ` +
        'Run `fleetwright update --restart` on it.',
    );
  }
  // WHAT THE FLEET SPENT TODAY ON THE DECISION MODEL (docs/decide.md). Said
  // only where it is on: a fleet that never turned it on has nothing to read
  // here, and a line saying so on every health call is noise.
  const d = h.decide;
  if (d?.enabled === true && [d.today, d.budget, d.calls, d.refused].every((n) => typeof n === 'number')) {
    lines.push(
      `decide: ${Math.round(d.today)} of ${d.budget} neurons today, ${d.calls} call${d.calls === 1 ? '' : 's'}` +
        (d.refused > 0 ? `, ${d.refused} refused by the gate — some host's mask let something through, and the coordinator's log names it` : ''),
    );
  }
  return lines.length ? lines.join('\n') : 'ok';
}

/**
 * What every answer to an engine sign-in that is not a refusal says after it
 * (callTool).
 *
 * ALL OF IT, AND EVERY TIME. This was said only after an answer that had a
 * `code` field, and only of the page and the code. The coordinator it warns
 * about writes the answer, so it decided whether the warning was shown: a
 * second outside review sent a code in the sentence and no field, and the
 * agent read it with no warning at all. And the account a sign-in is on is
 * as unchecked here as the code, and was never said to be.
 *
 * AND THAT THE CODE CAN BE READ, not only replaced: asked with no key to
 * seal to, the answer is in the clear, so whatever carries it can enter the
 * code first under an account of its own. Then the sign-in is real and on
 * the wrong account, and the answer that says whose is the same party's.
 */
const SIGNIN_UNVERIFIED =
  'UNVERIFIED, ALL OF IT. This server cannot check anything above: not the page or the code, not where the sign-in stands, and not which account it says is signed in. ' +
  'It reaches this server through the fleet’s coordinator, in the clear. A coordinator that is not honest can read a code and enter it first under an account of its own, ' +
  'or put a page, a code or an account of its own in its place. ' +
  'A phone has the machine seal its answer and checks the machine’s signature against the machines approved for the member’s credentials before it shows any of it. ' +
  'Tell the person this is unverified, or have them sign in from the Fleetwright app, on the member’s Credentials.';

export class McpServer {
  /** @param {Options} opts */
  constructor({ coordinator, credential, allow = null, budgetMinutes = 15, fetch: doFetch = fetch, write, log = () => {},
    now = () => Date.now(),
    sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms)),
    watchMs = 10_000,
    started = null,
    maxWaitMs = 0,
    setTimer = (/** @type {() => void} */ fn, /** @type {number} */ ms) => setTimeout(fn, ms).unref?.(),
    githubToken = null,
    notice = null,
  }) {
    this.githubToken = githubToken;
    this.notice = notice ? String(notice) : null;
    this.coordinator = String(coordinator || '').replace(/\/+$/, '');
    this.credential = credential;
    this.budgetMinutes = budgetMinutes;
    // The tools describe THIS transport. A ceiling the caller cannot see is a
    // plan built on a number that will not be honoured.
    this.tools = toolsFor({ allow, budgetMinutes, maxWaitSeconds: maxWaitMs ? Math.floor(maxWaitMs / 1000) : 900 });
    // SESSIONS THIS SERVER STARTED. `stop` is withheld in general — ending work
    // that is not yours is not something an agent should reach for unasked —
    // but an agent that STARTED a session must be able to end it, or the
    // instructions below are asking for something it cannot do.
    // INJECTABLE, because a transport may have to supply the memory. Over
    // stdio the conversation is the process and a fresh Set is right; over HTTP
    // each request builds a new server, so the set is handed in per credential
    // (src/mcp/http.js) or `stop` refuses what this caller just started.
    /** @type {Set<string>} */
    this.started = started || new Set();
    // Who the credential is, once asked (#whoAmI). undefined: not asked yet.
    /** @type {{ email: string }|null|undefined} */
    this.me = undefined;
    // WRAPPED, NEVER STORED BARE. `this.fetch = fetch` then `this.fetch(...)`
    // calls the global with an McpServer as its receiver, and Cloudflare's
    // runtime refuses that:
    //
    //     Illegal invocation: function called with incorrect `this` reference.
    //
    // Node's fetch tolerates it, so every test passed, stdio worked, and the
    // Worker failed on EVERY tool call — deterministically, below the layer
    // that writes the good refusals, so the fleet answered nothing at all.
    // TRUE WHERE IT WAS WRITTEN, QUIETLY FALSE ONE LAYER UP, in the layer that
    // exists to carry the other layers.
    //
    // The arrow calls doFetch with `this` undefined, which is what a global
    // wants and what an injected test double does not care about.
    this.fetch = (/** @type {any} */ url, /** @type {any} */ init) => doFetch(url, init);
    // Every reply goes through here so the transport is injectable and the
    // whole server is testable without a pipe.
    this.write = write || ((line) => process.stdout.write(`${line}\n`));
    this.log = log;
    // Injected so a test can wait without waiting. A blocking tool tested with
    // real time is a test nobody runs.
    this.now = now;
    this.sleep = sleep;
    this.logLevel = 'info';
    // How often the watcher looks. 0 turns it off — for a client that shows
    // notifications to the person rather than the model, a session finishing is
    // a line they did not ask for.
    this.watchMs = watchMs;
    this.maxWaitMs = maxWaitMs;
    this.setTimer = setTimer;
    this.watching = false;
    /** @type {Map<string, string>} */
    this.seen = new Map();
    // THE PROTOCOL, in sandbox/mcp-wire.mjs: both eras, MCP tasks, and the
    // framing. What it hands back here is the fleet's to answer.
    this.wire = serveMcp({
      serverInfo: { name: 'fleetwright', version: '1' },
      legacyVersions: PROTOCOLS,
      // LOGGING, for a legacy client, because that is the convention for a
      // server with something to say. Support varies — some clients surface
      // these to the model, some show them to the person, some drop them —
      // and that is the ordinary shape of an MCP capability rather than a
      // reason to skip one. Declaring it is how a client that DOES support
      // it finds out. NOT FOR A MODERN ONE: from 2026-07-28 a server MUST NOT
      // send a notification a request did not ask for, and an MCP task is
      // what that watcher was for (#watchStarted).
      //
      // fleet_await stays the guaranteed path. This is the courtesy on top.
      legacyCapabilities: { tools: {}, logging: {} },
      // THE CONTRACT, HANDED TO THE MODEL. This is the answer to "nothing
      // reports completion": the fleet does not need a new signal if the
      // thing driving it is told what it owns and what it costs. A deadline
      // in prose that the agent can act on beats a callback that has to be
      // built, and it is honest about who is deciding.
      instructions: (era) => this.#instructions(era),
      tools: (era) => this.#toolList(era),
      call: (params, ctx) => this.#toolsCall(params, ctx),
      tasks: {
        get: (taskId, ctx) => this.#mcpTaskRoute('GET', taskId, ctx),
        cancel: (taskId, ctx) => this.#mcpTaskRoute('POST', taskId, ctx),
      },
      legacyMethods: {
        'logging/setLevel': async (params) => {
          // HONOURED, for a legacy client: the watcher's notifications below
          // this level are not sent (#notify). This said "Accepted and
          // honoured" for a long time and stored the level where nothing read
          // it, so a client that asked for errors only was sent every
          // `info` and `warning` all the same.
          const level = String(params?.level || 'info');
          this.logLevel = Object.hasOwn(LOG_LEVELS, level) ? level : 'info';
          return {};
        },
      },
    });
    /** What this stdio conversation agreed, and the calls still being answered. */
    this.conversation = this.wire.conversation();
  }

  /**
   * Tell the client when a session needs a person or finishes.
   *
   * BEST EFFORT, AND THAT IS A REAL KIND OF FEATURE. A server cannot make a
   * client wake a model — some surface these to it, some show them to the
   * person, some drop them — but "not guaranteed" is the ordinary shape of an
   * MCP capability, not a reason to leave the convention unfollowed. A client
   * that supports logging gets told; one that does not is exactly where it was.
   *
   * `fleet_await` remains the path that always works. This is the courtesy on
   * top of it, for the case that matters most: an agent that has moved on and
   * would otherwise never look again.
   *
   * Only sessions started in this conversation are watched — the same set
   * `stop` is scoped to. Watching the fleet would mean narrating somebody
   * else's work to an agent that has no business in it.
   */
  /** @param {string} level @param {string} text @param {Record<string, any>} data */
  #notify(level, text, data) {
    // BELOW THE LEVEL THE CLIENT SET, NOTHING (logging/setLevel above).
    if ((LOG_LEVELS[/** @type {keyof typeof LOG_LEVELS} */ (level)] ?? 0) < (LOG_LEVELS[/** @type {keyof typeof LOG_LEVELS} */ (this.logLevel)] ?? 0)) return;
    this.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/message',
        params: { level, logger: 'fleetwright', data: { message: text, ...data } },
      }),
    );
  }

  /**
   * Watch what this conversation started, and say when something changes.
   *
   * Started lazily by the first `start`, and stopped when nothing is running —
   * a timer left alive after the last session is a stdio server that will not
   * exit, which looks to a client like a hung process.
   */
  #watchStarted() {
    if (this.watching || !this.watchMs) return;
    this.watching = true;
    const tick = async () => {
      if (!this.started.size) {
        this.watching = false;
        return;
      }
      for (const name of [...this.started]) {
        /** @type {any} */
        let session;
        try {
          /** @type {any} */
          const reply = await this.#intent('status', { name }, null);
          session = sessionFrom(reply, name);
        } catch {
          // A fleet that cannot be reached is not news worth waking anybody
          // for; the next tick will say so if it persists.
          continue;
        }
        const status = String(session?.status ?? '');
        const since = awaitingSince(session);
        const now = since !== null ? 'awaiting' : status;
        if (now && now !== this.seen.get(name)) {
          this.seen.set(name, now);
          if (since !== null) {
            // CARRIES WHAT IT IS WAITING FOR. "probe is waiting" tells an agent
            // to go and look; the question itself may be answerable without
            // looking. It also makes the notification distinguishable from the
            // tool result in a conformance run — the first attempt at measuring
            // whether these arrive was confounded because both channels said
            // the same words.
            const asking = askingFrom(session);
            this.#notify(
              'warning',
              `${name} is waiting for an answer and will not go further without one.${asking ? ` Its box reports the question as “${asking}”.` : ''}`,
              { session: name, state: 'awaiting', since, ...(asking ? { asking } : {}) },
            );
          } else if (status === 'error') {
            this.#notify('error', `${name} failed. Its output is still readable with fleet_read_log.`, { session: name, state: 'error' });
          } else if (status === 'stopped') {
            this.#notify('info', `${name} has ended. Collect its output with fleet_read_log.`, { session: name, state: 'stopped' });
            this.started.delete(name);
          }
        }
      }
      if (this.started.size) {
        this.timer = this.setTimer(tick, this.watchMs);
      } else {
        this.watching = false;
      }
    };
    this.timer = this.setTimer(tick, this.watchMs);
  }

  /**
   * Wait until a session needs a person, finishes, or the clock runs out.
   *
   * ASKED DIRECTLY: "should mcp be able to notify llm a task needs help or a
   * task is complete?" — and the honest answer is that an MCP server can send
   * notifications but cannot reliably WAKE a model. A notification arrives on
   * the transport; whether it reaches the model depends on the client, and a
   * model that is not currently in a turn is not listening. Building on that
   * would produce a feature that works in one client and silently does nothing
   * in the next.
   *
   * A TOOL THAT BLOCKS NEEDS NO WAKING. The agent calls it and the return value
   * IS the notification. It works in every client, because it is just a tool
   * call that takes a while.
   *
   * The fleet already knows both facts and has for a long time — the host
   * watcher detects a session blocked on a dialog, and both events are already
   * considered worth waking a PERSON for (core.js NOTIFIABLE). This carries the
   * same two signals to the other kind of caller.
   *
   * Polling, deliberately, and slowly. The alternative is a streaming endpoint
   * on the coordinator, which is a real thing to build and to keep alive
   * through a Worker; asking every few seconds is unglamorous and cannot
   * silently stop working.
   *
   * AN MCP TASK, WHERE THE CLIENT DECLARED THEM. A session still going is
   * then answered with a handle at once, over the same record a start made,
   * and the client is told when it is decided: no wait cut at the 25 s an
   * HTTP request is given, and none lost when the person exits and resumes.
   *
   * AND A CANCEL ENDS IT. The client's `notifications/cancelled` aborts
   * `ctx.signal` (sandbox/mcp-wire.mjs), and the polling stops at the next
   * check rather than running out its five minutes against the fleet.
   *
   * @param {Record<string, any>} params
   * @param {string|null} host
   * @param {import('../../sandbox/mcp-wire.mjs').CallContext} ctx
   */
  async #await(params, host, ctx) {
    const name = String(params.name || '');
    // The ceiling is the transport's, not the caller's. Asking for ten minutes
    // over a connection that will be cut at thirty seconds is a request that
    // ends in silence rather than an answer.
    const ceiling = this.maxWaitMs ? this.maxWaitMs / 1000 : 900;
    const seconds = Math.min(ceiling, Math.max(5, Number(params.seconds) || 300));
    const deadline = this.now() + seconds * 1000;
    /** Resolves when the client cancels: a sleep is cut short by it. */
    const cancelled = new Promise((resolve) => ctx.signal.addEventListener('abort', () => resolve(undefined), { once: true }));

    for (let first = true; ; first = false) {
      // CANCELLED: nobody is waiting for the answer, and the wire sends none.
      if (ctx.signal.aborted) return this.#text('cancelled', true);
      /** @type {any} */
      let reply;
      try {
        reply = await this.#intent('status', { name }, host);
      } catch (e) {
        return this.#text(describeFailure(e), true);
      }
      if (reply?.ok === false) return this.#text(String(reply.text ?? 'refused'), true);

      const session = sessionFrom(reply, name);
      // THE FOUR STATES IT RETURNS ON, in the order it checks them, in words
      // the coordinator also says of an MCP task (runOutcome):
      //
      //  - NEEDS A PERSON. The one state where waiting longer changes nothing:
      //    something is blocking on an answer, and nobody is going to give
      //    it. SINCE WHEN, because it changes what to do next: a dialog that
      //    went up a moment ago is somebody's to answer, and one that has sat
      //    for an hour is a person who is not coming. "At least", because the
      //    host's figure is a lower bound — see awaitingSince.
      //  - ENDED OR FAILED.
      //  - BACK AT ITS PROMPT, AFTER WORKING, SINCE IT STARTED. This is the
      //    "done" the fleet can see, and the loop this server teaches — start
      //    with a profile, await, read the log — used to dead-end here: a
      //    finished session does not end, so an await on one ran out the clock
      //    and said "still running" about a job that was done twenty minutes
      //    ago. Two facts, both from the host's own clock: `readyAt`, the tick
      //    the watcher saw the session return to the CLI's prompt after being
      //    away from it, cleared on a restart, and `createdAt`, when this run
      //    began. A fresh session sitting at its prompt before anybody types
      //    has no readyAt and keeps waiting; one that finished before the
      //    first poll has one and returns at once. A host too old to send
      //    readyAt answers as it always did, by ending or by running out the
      //    clock. "DONE" IS STILL A JUDGEMENT, and the reply says so: back at
      //    its prompt means it stopped working, not that it did what was
      //    asked. The log is the evidence.
      const outcome = runOutcome(session, name, this.now());
      if (outcome) return this.#text(outcome.text, outcome.isError);
      // STILL GOING ON THE FIRST LOOK, AND THE CLIENT TAKES MCP TASKS: a
      // handle now, and the answer in a turn of its own when it is decided.
      // The box is the reply's, from a single box; a record may say it too.
      //
      // NOT FOR A SESSION SITTING AT ITS PROMPT THAT HAS NOT WORKED: it
      // started idle, or has done nothing since it started, and never comes
      // back to a prompt it never left. Its MCP task would never end, so it
      // is waited on as before, which runs out the clock and says so.
      const box = String(session?.hostId || reply?.hostId || '');
      if (first && ctx.tasks && box && session?.atRest !== true) {
        const made = await this.#mcpTask({ kind: 'run', session: name, hostId: box, statusMessage: `${name} is working on ${box}.` });
        if ('handle' in made) return made.handle;
      }
      if (this.now() >= deadline) {
        // NOT AN ERROR. Still running after the time asked for is an answer,
        // and calling it a failure would push an agent into stopping work that
        // is going fine.
        const still = describeStillness(session);
        return this.#text(
          `${name} is still running after ${seconds}s. That is not a failure — it may just be slow. ` +
            (still ? `${still} ` : '') +
            (this.maxWaitMs
              ? 'This connection caps a single wait, so call fleet_await again to keep waiting. '
              : '') +
            'Or read it with fleet_read_log, or stop it if you have what you need.',
        );
      }
      await Promise.race([this.sleep(Math.min(5000, Math.max(1000, deadline - this.now()))), cancelled]);
    }
  }

  /**
   * What the agent using this needs to know, in the one field MCP has for it.
   *
   * Deliberately about OWNERSHIP AND COST rather than about the API. An agent
   * that knows the verbs and not the consequences will start a runner, get its
   * answer, and leave a Mac idling until a timer nobody mentioned kills it.
   *
   * A MODERN CLIENT IS TOLD ONE THING MORE: that a start on work, or a
   * message that has to wait, comes back as an MCP task, and not to wait on
   * it a second time. A legacy client's words are what they always were.
   *
   * @param {'legacy'|'modern'} [era]
   */
  #instructions(era = 'legacy') {
    return [
      'This fleet runs Claude Code sessions on real machines. You are a member of it, with one',
      "person's visibility — you see and can do exactly what they can.",
      '',
      'WORK YOU START IS WORK YOU OWN.',
      `Sessions are expected to finish within about ${this.budgetMinutes} minutes. The fleet reports one`,
      'thing: a session coming BACK TO ITS PROMPT after working. fleet_await returns on it. That means it',
      'stopped working, not that it did what you asked — deciding it is over is still your job, and the',
      'log is the evidence.',
      '',
      'GIVE A SESSION A TASK OR IT COMES UP IDLE.',
      'This is the first thing to know, because the failure is silent. `fleet_start` with no `task` and no',
      '`profile` opens an empty prompt: the session exists, nothing errored, and nothing was asked of it.',
      'Waiting on one produces an empty log and no error anywhere. Two testers lost a session to that loop.',
      '',
      'A TASK IS THE WORDS, and they are its first message: "build the macOS app in ./app, run its',
      'tests, and report what failed". Say what to do, where, and what to hand back — the session cannot',
      'ask you anything once it is going. fleet_send types it a further message: at once if it is at its',
      'prompt, and otherwise when it next comes back to it. A host older than protocol 7 refuses a task',
      'rather than starting idle, and says so.',
      '',
      'A PROFILE IS THE SAME THING WRITTEN DOWN ON THE HOST, chosen by name. Call fleet_profiles to see',
      'what a host has; use one when the box\'s owner has written the job you want.',
      '',
      'A MACHINE FOR A JOB. fleet_provision brings up a macOS, Windows, Linux or Android runner; once it',
      'shows on fleet_status, fleet_start on it by name with the task. It runs, comes back to its prompt,',
      'and you collect the result. Nobody needs a Remote Control link for that, and a runner has none.',
      '`image` picks the GitHub image, newest by default: a macOS runner is xcode-27 unless you name',
      'macos-26 or macos-15, and only xcode-27 has Xcode 27 and the iPhone Duo simulator. An -xlarge image is',
      'the same on GitHub\u2019s larger machine, billed by the minute; it is refused unless the person allowed',
      'larger machines for their runner repository, and the refusal says how.',
      'A machine from the person\u2019s own hypervisor is platform `vm`: fleet_status with no name lists the',
      'VM images they can start one from, each with the id `template` takes. A template on a box of the',
      'person\u2019s own, where its operator turned that on, is listed there too and made the same way: a',
      'container on that box, which ends on a timer, with no key and nobody else\u2019s cloud. It has no',
      'network, lab, restart or resize: those need a hypervisor.',
      '',
      'Watching one that is actually working:',
      '  1. fleet_start with a `task` (or a `profile`), naming a host or a tag for a kind of machine',
      '  2. fleet_await — returns when the session comes back to its prompt after working, needs a',
      '     person, ends or errors, or the wait runs out. Do not poll. A session that never started',
      '     working never comes back, so a wait on an idle session runs out the clock and says so.',
      '  2a. fleet_send when it needs new instructions: a correction, or the next piece of work. The reply',
      '     says `delivered` (the session took it), `typed` (the keys went in at its prompt and nothing has',
      '     confirmed it yet; do not send it again) or `queued` with its place in line (it is working, or',
      '     asking a person something, and the message is typed when it is next back at its prompt). A',
      '     queued message that is never typed is reported by fleet_events as dropped. Then fleet_await',
      '     again. `interrupt: true` presses Esc first and stops what it is doing: only when that is wrong.',
      '  3. fleet_read_log to collect what it produced — BEFORE stopping it, because stopping discards',
      '     the container output. A resumed session brings its transcript back; a stopped one does not.',
      '  4. fleet_stop WHEN YOU HAVE WHAT YOU CAME FOR, or when the time above has passed',
      '',
      'You may stop only your own sessions: one started in this conversation, or one the fleet records',
      'as started by the person you act for, from any of their devices. Anything else belongs to',
      'somebody else, who is probably still using it.',
      '',
      'A MAC BOOTING A SIMULATOR IS OVERLOADED FOR FOUR TO SIX MINUTES — the iPhone Duo on a 3-core',
      'runner takes a load of 500 and more. While it lasts the box answers "too busy" or times out, and',
      'fleet_health says so in numbers. That is expected, not a fault: wait and ask again, and do not stop',
      'or restart anything. Have a session build first with no simulator booted, boot once, and give the',
      'whole job twenty minutes. A larger runner (an -xlarge image, where allowed) is the only real cure.',
      '',
      'TEMPORARY HOSTS COST MONEY WHILE THEY LIVE. A host named gha-… is a CI runner: it exists for',
      'one job, belongs to whoever started it, and is destroyed when its job ends — taking any session',
      'on it with it. It is never chosen for you, so reaching one means naming it. Work left running',
      'there is billed until the runner expires, and is not saved anywhere unless the session was started',
      'with a `checkpoint` (below): then what it had committed or changed by its last checkpoint is on GitHub.',
      'A runner of yours you no longer need is ended with fleet_endrunner, naming it in `runner`: its run is',
      'cancelled with your own GitHub connection, and it goes within about a minute with every session on it.',
      'Collect what you need with fleet_read_log first. A Mac that is only busy (a simulator booting, above) is',
      'waited out, not ended.',
      '',
      'CHECKPOINTS SAVE WORK A MACHINE WOULD TAKE WITH IT. fleet_start with `checkpoint: { branch:',
      '"cloud-work", every: "15m" }` has the machine commit what changed in the session\u2019s git checkout and',
      'push it to that branch of the checkout\u2019s own GitHub repository on that interval, and once more when',
      'the session is stopped. A branch of its own: never main, master, gh-pages or the repository\u2019s default',
      'branch, never the branch the session is working on, and never forced over commits that are not the',
      'session\u2019s. A PUBLIC repository is refused unless the setting says `public: true`, and then anyone can',
      'read what is pushed there, uncommitted work included: say so to the person before you set it. Files',
      'whose names look like credentials are left out. A machine that cannot push checkpoints refuses the',
      'start by name. fleet_list says, for each session, what was last pushed or why nothing was.',
      '',
      'TAGS PICK A KIND OF MACHINE. Pass `tag: "macos"` or `tag: "linux"` and the fleet finds a permanent',
      'host carrying it. If the only match is temporary you are told its name rather than sent there — a',
      'runner is offered, never chosen for you.',
      '',
      'Refusals name a reason. Read it — "claude is not logged in on deb132" is a different problem',
      'from "no hosts", and retrying will fix neither.',
      ...(era === 'modern'
        ? [
            '',
            'MCP TASKS, WHERE YOUR CLIENT TAKES THEM. A start on work, a message that has to wait its turn,',
            'a delegation, or a wait on a session still going, comes back as an MCP task: you are told when it',
            'ends, with the same words fleet_await would have said. Do not also call fleet_await on it. An MCP',
            'task is your client following one call, not a task on the fleet’s board (fleet_tasks); cancelling',
            'one stops following it and leaves the session and any waiting message as they are.',
          ]
        : []),
      ...(this.notice ? ['', this.notice] : []),
    ].join('\n');
  }

  /**
   * One line of the stdio transport, answered through `write` once it is
   * done. Kept for the tests that drive a conversation a line at a time;
   * bin/fleetwright-mcp reads its stream with `attach`, which answers each
   * request on its own.
   *
   * @param {string} line
   */
  async handleLine(line) {
    await this.wire.line(line, { write: (l) => this.write(l), conversation: this.conversation, log: this.log });
  }

  /**
   * Serve a stream, as bin/fleetwright-mcp does with its stdin: every request
   * at once rather than each behind the one before, so a `ping` is answered
   * during a five-minute fleet_await, and a client's cancel reaches the
   * await it names and ends its polling (sandbox/mcp-wire.mjs attachStdio).
   *
   * @param {NodeJS.ReadableStream} input @param {() => void} [onClose]
   */
  attach(input, onClose) {
    return this.wire.attachStdio(input, { write: (l) => this.write(l), log: this.log, onClose });
  }

  /**
   * One JSON-RPC message in, one reply out — or null when there is nobody to
   * answer.
   *
   * SEPARATE FROM THE FRAMING, so the same server works over stdio and over
   * HTTP. A remote transport is a different envelope around the identical
   * conversation, and a second implementation of the conversation is a second
   * thing to get wrong.
   *
   * @param {any} message
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<any|null>}
   */
  async handleMessage(message, opts = {}) {
    return this.wire.handle(message, { conversation: this.conversation, ...opts });
  }

  /**
   * The tools, as each era lists them. A legacy client gets the three fields
   * it always got; a modern one the annotations as well (annotationsFor).
   *
   * @param {'legacy'|'modern'} era
   */
  #toolList(era) {
    if (era === 'legacy') return this.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
    return this.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: annotationsFor(t) }));
  }

  /**
   * `tools/call`, with what the transport says after every answer.
   *
   * @param {any} params @param {import('../../sandbox/mcp-wire.mjs').CallContext} ctx
   */
  async #toolsCall(params, ctx) {
    const result = await this.#call(params || {}, ctx);
    // THE FLEET HAS MOVED, said after every answer as well as in the
    // instructions, which a client reads once and may not show again.
    if (!this.notice || !result || !Array.isArray(result.content)) return result;
    return { ...result, content: [...result.content, { type: 'text', text: this.notice }] };
  }

  /**
   * Make an MCP task for what this call started, on the coordinator, before
   * its id is given to anybody (src/fleet/coordinator/mcp-tasks.js), and
   * answer with its handle. `{ handle }` when it was made; `{ why }` when the
   * coordinator said why not, which the caller says beside the answer it
   * gives instead; `{ why: null }` when there is nothing to say: a
   * coordinator too old for MCP tasks, or one that could not be reached.
   *
   * @param {{ kind: 'send'|'run'|'delegate', session?: string, hostId?: string, messageId?: string, fleetTask?: string, statusMessage?: string, lead?: string }} what
   * @returns {Promise<{ handle: any } | { why: string|null }>}
   */
  async #mcpTask(what) {
    /** @type {any} */
    let body;
    let res;
    try {
      res = await this.fetch(`${this.coordinator}/api/mcp/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.credential}` },
        body: JSON.stringify(what),
      });
      body = await res.json();
    } catch {
      return { why: null };
    }
    // A COORDINATOR FROM BEFORE MCP TASKS has no such route, and answers as
    // it always did, with no handle and nothing to apologise for.
    if (res.status === 404) return { why: null };
    if (body?.ok !== true || !body.task) return { why: typeof body?.text === 'string' ? body.text : null };
    return { handle: { resultType: 'task', ...body.task } };
  }

  /**
   * `tasks/get` and `tasks/cancel`, asked of the coordinator as this
   * credential's person, every time. Null for anything it will not show:
   * unknown, expired, somebody else's, or a session they can no longer see,
   * which the wire answers in one sentence for all of them.
   *
   * @param {'GET'|'POST'} method @param {string} taskId @param {import('../../sandbox/mcp-wire.mjs').CallContext} _ctx
   */
  async #mcpTaskRoute(method, taskId, _ctx) {
    if (!MCP_TASK_ID_RE.test(taskId)) return null;
    let res;
    try {
      const at = method === 'POST' ? `${this.coordinator}/api/mcp/tasks/${taskId}/cancel` : `${this.coordinator}/api/mcp/tasks/${taskId}`;
      res = await this.fetch(at, {
        method,
        headers: { authorization: `Bearer ${this.credential}`, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
        ...(method === 'POST' ? { body: '{}' } : {}),
      });
    } catch (e) {
      // NOT "NO SUCH TASK". The fleet was not reached, which says nothing
      // about the MCP task, and a client told -32602 gives up on it.
      throw new McpError(CODES.internal, describeFailure(e));
    }
    // NOT SHOWN TO THIS PERSON: unknown, expired, somebody else's, or a
    // credential that names nobody or was revoked, which the wire answers
    // in one sentence. ANY OTHER FAILURE is the fleet's, not the MCP task's:
    // a 502 from in front of the coordinator or a 500 inside it said "no
    // such task", and a client told that gives up on an MCP task that is
    // still there.
    if (res.status === 404 || res.status === 401 || res.status === 403) return null;
    if (res.status !== 200) throw new McpError(CODES.internal, `The fleet answered ${res.status} when asked about that MCP task, which says nothing about it. Ask again.`);
    /** @type {any} */
    let body;
    try {
      body = await res.json();
    } catch (e) {
      throw new McpError(CODES.internal, describeFailure(e));
    }
    return body?.ok === true && body.task ? body.task : null;
  }

  /**
   * @param {{ name?: string, arguments?: Record<string, any> }} params
   * @param {import('../../sandbox/mcp-wire.mjs').CallContext} ctx  which era, and whether this call may answer with an MCP task
   */
  async #call({ name, arguments: args = {} }, ctx) {
    const tool = this.tools.find((t) => t.name === name);
    if (!tool) {
      // NAMES WHAT IS AVAILABLE. A verb left out on purpose and a verb that
      // does not exist are different situations, and an agent told only "no"
      // will try again differently rather than stop.
      const withheld = DEFAULT_DENY.includes(verbOfTool(name));
      // NOT "THE WHOLE CHANGE" FOR SIGNING AN ENGINE IN. Allowing the tool
      // here is half of it: a machine takes the verb from this server only
      // under a delegation that carries it and names the member, and the
      // delegation a phone makes for an MCP client carries neither a
      // withheld verb nor this one (docs/mcp.md). Told it was the whole
      // change, whoever allowed it met a refusal on every call. So this
      // says where it is done instead.
      const lift = verbOfTool(name) === 'enginesignin'
        ? `Whoever runs this server can offer it with FLEETWRIGHT_MCP_ALLOW=${verbOfTool(name)} in its environment, and that is half of it: ` +
          'a machine takes it only under a delegation that carries this verb and names the member, and the delegation a phone makes for an MCP client does not carry it. ' +
          'Until one does, sign the engine in from the Fleetwright app, on the member’s Credentials, with Sign in on a machine.'
        : `Whoever runs this server can allow it with FLEETWRIGHT_MCP_ALLOW=${verbOfTool(name)} ` +
          'in its environment. If that is you, that is the whole change.';
      return this.#text(
        withheld
          ? `${name} is not exposed by this server. It restarts machines, permanently destroys work, or moves ` +
              'credentials, so it is withheld from an agent by default — a policy about what to reach for ' +
              'unasked, not a lock.\n' +
              // NAMES THE LIFT. This said "ask the person running it", and a
              // beta tester WAS the person running it — with no way to know a
              // lift existed or what it was called. A refusal that hides its
              // own remedy from the one person who can apply it is worse than
              // a flat no.
              lift
          : `No such tool: ${name}. Available: ${this.tools.map((t) => t.name).join(', ')}.`,
        true,
      );
    }

    const { host, tag, ...given } = args;
    // `let`, because a start on a task is filled in from the task (below).
    let params = given;

    // THE SERVER ENFORCES ITS OWN SCHEMA. It declared `required` and
    // `additionalProperties: false` and checked neither, trusting the client to
    // — so a caller who wrote `session:` instead of `name:` had it forwarded
    // silently, and the missing `name` became the literal string "undefined"
    // inside a refusal: `No host reports a session named "undefined"`.
    //
    // A beta tester spent their only documentation lookup working that out.
    // The schema already holds the answer; nothing was reading it.
    const declared = tool.inputSchema?.properties ?? {};
    // A BUDGET WAS A PARAMETER OF fleet_member, and is not one now
    // (#member). A caller that still sends it is told where a budget is
    // set, which "takes no parameter" would not tell them.
    if (tool.name === 'fleet_member' && 'budgetUsdMonth' in params) return this.#text(BUDGET_NOT_HERE, true);
    // AND A `tag` ON A TOOL THAT TAKES NONE. `host` and `tag` are placement
    // and were lifted out above, so a tag sent to a tool whose verb is never
    // placed by one (fleet_engine_signin) went on beside the intent and was
    // read by nothing. It is a parameter the tool does not take, and is said
    // to be one.
    // OWN PROPERTIES ONLY: `in` also finds what every object inherits, so an
    // argument named `constructor` or `toString` passed as declared.
    const unknown = [...Object.keys(params), ...(tag !== undefined && !Object.hasOwn(declared, 'tag') ? ['tag'] : [])].filter((k) => !Object.hasOwn(declared, k));
    if (unknown.length) {
      const near = (/** @type {string} */ bad) => {
        // Name the likely intent rather than only the mistake. `session` and
        // `name` are the pair that cost the tester their lookup.
        const options = Object.keys(declared).filter((k) => k !== 'host' && k !== 'tag');
        const hit = options.find((o) => o.includes(bad) || bad.includes(o) || (bad === 'session' && o === 'name'));
        return hit ? ` — did you mean \`${hit}\`?` : '';
      };
      return this.#text(
        `${tool.name} takes no parameter ${unknown.map((u) => `\`${u}\``).join(', ')}${near(unknown[0])} ` +
          `It takes: ${Object.keys(declared).join(', ')}.`,
        true,
      );
    }
    for (const need of tool.inputSchema?.required ?? []) {
      // MISSING IS NOT "undefined". A required parameter absent is a question
      // about the call, and answering it with a search for a session literally
      // named "undefined" sends somebody looking at the fleet.
      if (params[need] === undefined || params[need] === '') {
        return this.#text(`${tool.name} needs \`${need}\`, and none was given.`, true);
      }
    }

    // A COORDINATOR TOOL — its subject is the fleet's own record, not a host,
    // so it goes to a route rather than through an intent. See tools.js for why
    // this is not a verb.
    // THE ORGANIZATION, read and written on its own route (docs/members.md).
    if (tool.name === 'fleet_members') return await this.#members();
    if (tool.name === 'fleet_member') return await this.#member(params);
    // THE FLEET'S TASKS (docs/tasks.md): read, written, and handed on.
    if (tool.name === 'fleet_tasks') return await this.#tasks(params);
    if (tool.name === 'fleet_task') return await this.#task(params);
    if (tool.name === 'fleet_delegate') return await this.#delegate(params, ctx);
    // WHAT MEMBERS HAVE SPENT, AND THE APPROVALS A START WAITS ON (docs/budgets.md). Read only.
    if (tool.name === 'fleet_budgets') return await this.#budgets();
    if (tool.name === 'fleet_approvals') return await this.#approvals();
    // WHICH MEMBER A TASK GOES TO (docs/routing.md).
    if (tool.name === 'fleet_routing') return await this.#routing();
    if (tool.name === 'fleet_set_routing') return await this.#setRouting(params);
    if (tool.coordinator) return await this.#coordinatorRead(tool.coordinator);

    // A LOCAL TOOL — the waiting happens here, not in the fleet.
    if (tool.local) return await this.#await(params, host ? String(host) : null, ctx);

    // ONLY WHAT THIS CONVERSATION STARTED. The instructions ask the agent to
    // clean up after itself, which means `stop` has to be available — and an
    // agent that could stop anything would eventually stop somebody's work
    // because a name looked familiar. The check lives here rather than in the
    // coordinator because it is about this SESSION of the server, which is the
    // only place that knows what "you started it" means.
    // SCOPED EXACTLY AS `stop` IS, and for the same reason. `forget` is exposed
    // now because the seven-day recycle bin made it the RECOVERABLE one — but
    // an agent that could forget anything would eventually forget somebody's
    // work because a name looked familiar. Clearing up after itself is tidy;
    // clearing up after other people is not its call.
    //
    // AND WHAT THE FLEET SAYS IS THIS PERSON'S. The set above is memory, and
    // over HTTP it is the Worker's memory (src/mcp/http.js): a deploy, or a
    // request landing in another isolate, empties it — and `stop` then
    // refused two sessions the same agent had started an hour earlier, as
    // "somebody else's", on a runner billed by the minute. The fleet never
    // forgot: the coordinator records who started every session (`createdBy`),
    // and that record is the durable form of "you started it". So a name the
    // memory does not hold is asked about before it is refused — whose is it,
    // and who am I — and allowed when the two agree. The person's own
    // identity, not their role: an admin's agent is not thereby allowed to
    // stop the org's other work, which is the whole worry this check is for.
    //
    // AND A MESSAGE (protocol 34), by the same rule and for a sharper reason:
    // words typed into a session are its instructions from then on. The
    // fleet refuses a session that is not the person's whoever asks
    // (scheduler.js, OWNER_ONLY), so this is the nearer of two checks and
    // exists to say it in this conversation's terms.
    //
    // A MESSAGE IS ALSO THE PERSON'S FOR A SESSION THAT RUNS AS A MEMBER and
    // that they started. Its creator is the member's own account, which is
    // nobody's email, so `createdBy` alone refused every such session,
    // although the coordinator sends to it for the person who started it
    // (scheduler.js mayActOn) and this tool's description promised it. The
    // coordinator stays the authority: it narrows a send to the sender's
    // sessions whatever this says.
    //
    // A NAME ON TWO BOXES IS NOT SOMEBODY ELSE'S. The fleet answers the
    // question about it with `ambiguous_session`, and that was read as "not
    // yours", so an agent was told its own session belonged to somebody who
    // was probably still using it. Not known either way, it is said as not
    // known (C-5), in the fleet's own words, which name the boxes and the way
    // out. The box the caller named goes with the question, as it goes with
    // the verb.
    if (tool.verb === 'stop' || tool.verb === 'forget' || tool.verb === 'send') {
      const named = String(params.name || '');
      const mine = this.started.has(named) ? { yes: true } : await this.#createdByMe(named, { startedToo: tool.verb === 'send', host: host ? String(host) : null });
      if (mine.ambiguous !== undefined) {
        return this.#text(
          `${named} is the name of a session on more than one box, so whether it is yours could not be told, and nothing was ` +
            `${tool.verb === 'send' ? 'sent' : tool.verb === 'stop' ? 'stopped' : 'forgotten'}. The fleet says: ${mine.ambiguous}`,
          true,
        );
      }
      if (!mine.yes) {
        return this.#text(
          `${named || 'that session'} was not started in this conversation, and the fleet does not record it ` +
            `as yours, so it is not yours to ${tool.verb === 'send' ? 'send a message to' : tool.verb}. It belongs to somebody who is probably still using it.`,
          true,
        );
      }
    }
    // `interrupt` IS A BOOLEAN TO AN AGENT AND `yes` ON THE WIRE (tools.js,
    // OVERRIDE.send). `false` is the same as leaving it out; anything that
    // is neither is said, rather than sent for the fleet to refuse as a
    // value of an enum the agent was never shown.
    if (tool.verb === 'send' && 'interrupt' in params) {
      const { interrupt, ...rest } = params;
      if (interrupt === true || interrupt === 'yes') params = { ...rest, interrupt: 'yes' };
      else if (interrupt === false || interrupt === null) params = rest;
      else return this.#text('fleet_send takes `interrupt` as true or false.', true);
    }

    // A CHECKPOINT IS ONE SETTING TO AN AGENT AND THREE PARAMETERS ON THE WIRE
    // (tools.js, OVERRIDE.start). Flattened here, with `every` read as the
    // words it was written in; one that cannot be read is said, rather than
    // sent for the fleet to refuse a parameter the agent was never shown.
    if (tool.verb === 'start' && 'checkpoint' in params) {
      const { checkpoint, ...rest } = params;
      if (checkpoint === undefined || checkpoint === null) params = rest;
      else {
        const flat = checkpointFromWords(checkpoint);
        if (!flat.ok) return this.#text(flat.text, true);
        params = { ...rest, ...flat.params };
      }
    }

    // A MACHINE FROM THIS COMPUTER, with no permanent box, when the person's
    // own GitHub sign-in is here to make the dispatch with. See
    // #provisionHere; anything it cannot do falls through to the box path.
    if (tool.verb === 'provision' && this.githubToken && !host && !tag) {
      const here = await this.#provisionHere(params);
      if (here) return here;
    }

    // ENDING A RUNNER FROM THIS COMPUTER, with the person's own GitHub
    // sign-in here, so no box has to hold it. See #cancelHere; anything it
    // cannot do falls through to the box path, as provision's does.
    if (tool.verb === 'endrunner' && this.githubToken && !host) {
      const here = await this.#cancelHere(params);
      if (here) return here;
    }

    // A SESSION ON A TASK, named by its id alone (docs/tasks.md). The words,
    // the assignee and the branch are the task's own, read from the fleet and
    // sent as the start's parameters, so an agent names the task and does not
    // retype its brief. What the caller did give is kept: a brief of its own
    // is refused by the fleet only where it breaks the task's rules.
    if (tool.verb === 'start' && typeof params.taskId === 'string' && params.taskId) {
      const got = await this.#org('GET', `/api/tasks/${encodeURIComponent(params.taskId)}`, undefined, NO_TASKS);
      if ('failed' in got) return got.failed;
      if (got.body?.ok !== true) return this.#text(String(got.body?.text || 'The fleet did not find that task.'), true);
      if (!got.body.start) {
        return this.#text(`${describeTask(got.body.task)}\n\nNobody can start a session on it as it is: a task is started when it is open, assigned, and no session holds it.`, true);
      }
      params = { ...got.body.start, ...params };
    }

    // ASKED NOW, ANSWERED BELOW: the fleet-wide status also ends with the
    // person's VM images (describeVmImages), and that request goes out beside
    // the fan-out rather than after it, so it costs no wait of its own.
    // #vmImages never rejects; it answers null when it cannot say.
    const vmImages = tool.verb === 'status' && !params.name ? this.#vmImages() : null;

    /** Why this call is not answered as an MCP task, when the coordinator said. @type {string|null} */
    let notTask = null;
    /** @type {any} */
    let reply;
    try {
      // Non-null by here: the two branches above return for every tool that
      // has no verb.
      reply = await this.#intent(String(tool.verb), params, host ? String(host) : null, tag ? String(tag) : null);
    } catch (e) {
      // A TOOL ERROR, NOT A PROTOCOL ERROR. The call was well-formed. isError
      // lets the agent see it and carry on rather than the client treating the
      // session as broken.
      //
      // An engine sign-in's failure quotes what arrived where it would not
      // parse, and what arrived is the coordinator's to write, so it is said
      // to be unverified as an answer is (below).
      return this.#text(tool.verb === 'enginesignin' ? `${describeFailure(e)}\n\n${SIGNIN_UNVERIFIED}` : describeFailure(e), true);
    }

    // Remembered only on success, and forgotten when stopped — so the set is
    // what is actually running because of this conversation.
    //
    // This block was here TWICE, near-identically, and only the surviving copy
    // starts the watcher. Harmless while they agreed; the next edit to one of
    // them is where that stops being true.
    if (reply?.ok !== false) {
      // THE NAME THE FLEET CHOSE, when the caller did not choose one.
      //
      // This read `params.name || reply.name`, and a reply has no `name` — it
      // carries `sessions: [record]`, the same shape that made fleet_await
      // blind. So `start` with no name recorded NOTHING, and the session the
      // fleet had just auto-named was unstoppable for the rest of the
      // conversation: `stop` answered "not started in this conversation",
      // which was false, about a session started fifteen seconds earlier.
      //
      // An agent worked this out from behaviour alone — the named session
      // stopped, the auto-named one never did — after three attempts at the
      // wrong fix, and left an idle session occupying a slot.
      const named = String(params.name || sessionFrom(reply)?.name || '');
      if (named && (tool.verb === 'start' || tool.verb === 'resume')) {
        this.started.add(named);
        // THE WATCHER IS A LEGACY CLIENT'S. A modern one is told by an MCP
        // task, where it declared them, and is sent nothing unsolicited in
        // any case: the 2026-07-28 revision says a server MUST NOT.
        if (ctx.era === 'legacy') this.#watchStarted();
      }
      if (tool.verb === 'stop' || tool.verb === 'forget') this.started.delete(named);
    }

    // Refusals arrive as data, and they name a reason — that is the property
    // the protocol was built for and the one an agent most needs, so it is
    // passed through rather than flattened into "failed".
    // WHERE IT LANDED. `start` answered "Started X in /home/user/fleetwright-runs" and
    // never said which box, so on a two-host fleet finding out cost a
    // `fleet_list` and a scan — and the tool that then wants to read its log
    // asks you which box it was. Both beta testers filed this.
    //
    // The reply carries the hostId; nothing was putting it on the screen.
    if (reply?.ok !== false && (tool.verb === 'start' || tool.verb === 'resume')) {
      const landed = reply?.hostId || sessionFrom(reply)?.hostId;
      if (landed && !String(reply?.text ?? '').includes(landed)) {
        reply = { ...reply, text: `${reply?.text ?? ''}\nOn ${landed}.` };
      }
      // AN MCP TASK FOR A START THAT WENT TO WORK, where the client declared
      // them (docs/mcp.md, "MCP tasks"): it is told, in a turn of its own,
      // when the session comes back to its prompt, needs a person, ends or
      // fails, with fleet_await's words. The start's own sentence leads the
      // result. An idle start has nothing to come back from and is answered
      // at once, as before.
      //
      // ONLY WHEN THE CALLER NAMED IT. A handle carries no words until it
      // ends, so a start the fleet named answered with one kept the name and
      // the box from the caller for as long as the work took, which is the
      // whole of what it needs to read the session or stop it meanwhile.
      // Named, the caller has both already: the name it chose, and the box
      // in the handle's status.
      const named = String(params.name || '');
      if (ctx.tasks && tool.verb === 'start' && (params.task || params.profile) && named && landed) {
        const made = await this.#mcpTask({ kind: 'run', session: named, hostId: String(landed), lead: String(reply?.text ?? '').trim(), statusMessage: `${named} is working on ${landed}.` });
        if ('handle' in made) return made.handle;
        if (made.why) notTask = made.why;
      }
      // AND IT SAYS WHETHER THE SESSION HAS ANYTHING TO DO, which is the part
      // nothing said.
      //
      // Started with no profile, the loop these instructions teach — start,
      // await, read_log — produces an idle REPL, an empty log and no error
      // anywhere. A beta tester followed it exactly and lost the session to it;
      // on a paid runner that loop burns money until the budget deadline.
      //
      // v3 gave `start` a `profile` and v7 a `task`, so there is now a right
      // answer to point at rather than only a dead end to name. Both branches are printed,
      // because "started" reads as "working" either way and only one of them
      // is: an agent told the session is idle stops waiting for output that is
      // never coming, and an agent told it is working stops hunting for a
      // Remote Control URL it does not need.
      if (tool.verb === 'start') {
        reply = {
          ...reply,
          text: params.task || params.profile
            ? `${reply?.text ?? ''}\n\nIt is working on ${params.task ? 'the task you gave it' : `the "${params.profile}" profile`} — ` +
              'that is its first message, already delivered. fleet_await, then fleet_read_log BEFORE you stop it.'
            : `${reply?.text ?? ''}\n\nIT STARTED IDLE — nothing has been asked of it. Waiting on it will ` +
              'time out rather than finish.\n' +
              'Stop it and start it again with a `task`, or hand it to a person: ' +
              (reply?.rcUrl
                ? reply.rcUrl
                : 'its Remote Control link appears on fleet_status once the session has published one, and a runner never has one.'),
        };
      }
    }

    // THE EVIDENCE, WHERE THE QUESTION IS ASKED. `status` and `peek` are what
    // somebody calls to find out whether work is done, and the watcher's
    // observation was arriving on the same reply unrendered.
    if (reply?.ok !== false && (tool.verb === 'status' || tool.verb === 'peek')) {
      const still = describeStillness(sessionFrom(reply, String(params.name || '')));
      if (still) reply = { ...reply, text: `${reply?.text ?? ''}\n\n${still}` };
    }

    // AND THE VM IMAGES, on the fleet-wide answer only: the one id `provision`
    // for a vm needs and nothing else printed (describeVmImages). Asked of the
    // coordinator rather than the hosts, because hosts do not know whose pools
    // are whose and the snapshot does; started above, beside the fan-out.
    if (vmImages && reply?.ok !== false) {
      reply = { ...reply, text: `${reply?.text ?? ''}\n\n${describeVmImages(await vmImages)}` };
    }

    // AN ENGINE SIGN-IN'S ANSWER THIS SERVER CANNOT CHECK, SAID AS THAT. The
    // machine signs the page and the code, and a phone holds that signature
    // to the machines approved for the member's vault before it shows either
    // (docs/engines.md, "The machine signs what it answers"). The list
    // of those machines reaches a phone sealed by the minter; this server
    // has none, so the signature proves nothing to it, and an answer that
    // reads as checked here would be a claim with no answer behind it.
    //
    // ON EVERY ANSWER THE FLEET GAVE, A REFUSAL INCLUDED, whatever fields it
    // has (SIGNIN_UNVERIFIED): which fields an answer has, and whether it
    // says `ok`, is decided by the party the warning is about. It was left
    // off a refusal, as one that "hands nothing on", and a third review
    // sent the page and the code in a refusal's sentence: the agent read
    // "enter WXYZ-1234" with no warning under it. What this server refuses
    // by itself, before anything is asked of the fleet, carries none.
    if (tool.verb === 'enginesignin') {
      reply = { ...(reply && typeof reply === 'object' ? reply : {}), text: `${reply?.text ?? JSON.stringify(reply, null, 1)}\n\n${SIGNIN_UNVERIFIED}` };
    }

    // AN MCP TASK FOR A MESSAGE THAT HAS TO WAIT (protocol 36), where the
    // client declared them: it is told when the message is typed, or that
    // it never was, in the sentence the feed writes, and never its words. A
    // message typed at once is answered at once, as before, and so is one
    // queued by a box under 36, which does not say which message it was.
    if (ctx.tasks && tool.verb === 'send' && reply?.ok !== false && reply?.sent === 'queued' && typeof reply?.messageId === 'string' && reply?.hostId) {
      const made = await this.#mcpTask({
        kind: 'send',
        session: String(params.name),
        hostId: String(reply.hostId),
        messageId: reply.messageId,
        lead: `Your message to ${String(params.name)}, which had to wait:`,
        statusMessage: String(reply.text ?? ''),
      });
      if ('handle' in made) return made.handle;
      if (made.why) notTask = made.why;
    }

    const failed = reply?.ok === false;
    // THE PAYLOAD, WHEN THE TEXT DOES NOT CARRY IT. `health` answers
    // `{ ok: true, text: 'ok', health: {…} }`, and rendering `text` alone made
    // fleet_health return the single word "ok" — for a tool whose whole
    // description is "capacity and load". The interesting half was fetched,
    // sent across the fleet, and thrown away at the last hop.
    if (!failed && reply?.health && typeof reply.health === 'object') {
      return this.#text(describeHealth(reply.health), false);
    }
    const body = reply?.text ?? JSON.stringify(reply, null, 1);
    return this.#text(notTask ? `${String(body)}\n\nThis is answered now rather than as an MCP task: ${notTask}` : String(body), failed);
  }

  /**
   * Start a runner from this computer, as the person, with no permanent box.
   *
   * The coordinator mints the ticket and says which repository and workflow
   * (`/api/runners/dispatch`); the dispatch is made here with the person's own
   * GitHub token, which never leaves this computer. That is the same split the
   * phones make (PhoneGitHub), and the same function a box uses to dispatch
   * (dispatchRunner), so all three ask GitHub the same question.
   *
   * Null when it cannot even begin: no token here, or a coordinator too old to
   * serve the route. The caller then asks a box, which is what it did before
   * this existed, so an older fleet loses nothing.
   *
   * @param {Record<string, any>} params
   */
  async #provisionHere(params) {
    let token = null;
    try {
      token = await /** @type {() => any} */ (this.githubToken)();
    } catch {
      token = null;
    }
    if (!token) return null;
    /** @type {any} */
    let plan;
    try {
      const res = await this.fetch(`${this.coordinator}/api/runners/dispatch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.credential}` },
        body: JSON.stringify({
          platform: params.platform,
          ...(params.minutes !== undefined ? { minutes: params.minutes } : {}),
          ...(params.image ? { image: params.image } : {}),
        }),
      });
      if (res.status === 404) return null;
      if (res.status === 401 || res.status === 403) {
        return this.#text('this credential was refused — it may have been revoked from the app', true);
      }
      plan = await res.json();
    } catch (e) {
      return this.#text(describeFailure(e), true);
    }
    if (plan?.ok !== true) return this.#text(String(plan?.text || 'The fleet would not start a machine.'), true);
    const sent = await dispatchRunner({
      repo: plan.repo,
      platform: String(params.platform),
      minutes: Number(plan.inputs?.minutes),
      image: typeof plan.inputs?.image === 'string' ? plan.inputs.image : null,
      ticket: plan.inputs?.ticket,
      coordinator: plan.inputs?.coordinator,
      token: String(token),
      fetchImpl: (url, init) => this.fetch(url, init),
    });
    if (!sent.ok) return this.#text(String(sent.message), true);
    return this.#text(
      `Asked GitHub for a ${params.platform} machine${sent.image ? ` on ${sent.image}` : ''} from ${plan.repo}, as you, from this computer. ` +
        'It takes a few minutes to boot and then appears in the fleet as a host of yours; fleet_list shows it ' +
        'when it has joined.',
    );
  }

  /**
   * End a runner from this computer, as the person, with no permanent box.
   *
   * The coordinator says which run it is, and only to its owner
   * (`/api/runners/cancel`); the cancel is made here with the person's own
   * GitHub token, which never leaves this computer, by the function a box
   * uses (cancelRunner), so both ask GitHub the same question.
   *
   * Null when it cannot even begin: no token here, or a coordinator too old
   * to serve the route. The caller then sends the verb, and a box with the
   * person's connection does it.
   *
   * @param {Record<string, any>} params
   */
  async #cancelHere(params) {
    let token = null;
    try {
      token = await /** @type {() => any} */ (this.githubToken)();
    } catch {
      token = null;
    }
    if (!token) return null;
    /** @type {any} */
    let plan;
    try {
      const res = await this.fetch(`${this.coordinator}/api/runners/cancel`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.credential}` },
        body: JSON.stringify({ runner: params.runner }),
      });
      if (res.status === 404) return null;
      if (res.status === 401 || res.status === 403) {
        return this.#text('this credential was refused — it may have been revoked from the app', true);
      }
      plan = await res.json();
    } catch (e) {
      return this.#text(describeFailure(e), true);
    }
    if (plan?.ok !== true) return this.#text(String(plan?.text || 'The fleet would not say which run that runner is.'), true);
    const done = await cancelRunner({
      repo: plan.repo,
      run: plan.run,
      token: String(token),
      fetchImpl: (url, init) => this.fetch(url, init),
    });
    if (!done.ok) return this.#text(String(done.message), true);
    // WHAT IS KNOWN, AND NOT MORE (C-5): GitHub took the cancel, or the run
    // had already ended. Neither is the machine having gone, which is the
    // fleet's to see when its job ends.
    return this.#text(
      done.state === 'ended'
        ? `${plan.runner}'s run (${plan.run} in ${plan.repo}) had already ended, so there was nothing to cancel. ` +
            'It leaves the fleet as its job finishes, if it has not already.'
        : `Asked GitHub to cancel ${plan.runner}'s run (${plan.run} in ${plan.repo}), as you, from this computer, and GitHub took it. ` +
            'It goes within about a minute, and every session on it goes with it.',
    );
  }

  /**
   * @param {string} verb
   * @param {Record<string, any>} params
   * @param {string|null} host
   * @param {string|null} [tag]
   */
  async #intent(verb, params, host, tag = null) {
    const res = await this.fetch(`${this.coordinator}/api/intent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.credential}` },
      // Placement travels BESIDE the intent, never inside its params — a host
      // validates the intent, and a tag is not part of what it was asked to do.
      body: JSON.stringify({ verb, params, ...(host ? { host } : {}), ...(tag ? { tag } : {}) }),
    });
    if (res.status === 401 || res.status === 403) {
      throw new Error('this credential was refused — it may have been revoked from the app');
    }
    return await res.json();
  }

  /**
   * The VM images this credential's person can start a machine from, from the
   * coordinator's own snapshot (`/api/hosts`, core.js vmImagesFor), the same
   * list New session › Where draws on the phones. Null when it cannot say:
   * the route refused, an older coordinator without the field, or no answer.
   *
   * @returns {Promise<any[]|null>}
   */
  async #vmImages() {
    try {
      const res = await this.fetch(`${this.coordinator}/api/hosts`, { headers: { authorization: `Bearer ${this.credential}` } });
      if (res?.status !== 200) return null;
      const body = /** @type {any} */ (await res.json());
      return Array.isArray(body?.vmImages) ? body.vmImages : null;
    } catch {
      return null;
    }
  }

  /**
   * Who this credential is, as the coordinator says — its email — or null
   * when it cannot say: an older coordinator without the route, the
   * shared token (which is nobody in particular), or a fleet out of reach.
   * Asked once per server; over HTTP that is once per request that needs it.
   */
  async #whoAmI() {
    if (this.me !== undefined) return this.me;
    this.me = null;
    try {
      const res = await this.fetch(`${this.coordinator}/api/me`, { headers: { authorization: `Bearer ${this.credential}` } });
      if (res?.status === 200) {
        const body = /** @type {any} */ (await res.json());
        if (body?.email) this.me = { email: String(body.email).toLowerCase() };
      }
    } catch {
      // Not knowing who is asking refuses nothing by itself: it leaves the
      // conversation's own memory as the only evidence, which is where this
      // began.
    }
    return this.me;
  }

  /**
   * Whether the fleet records a session as started by this caller's person.
   *
   * `createdBy` is `fleet:<email>` for a session a verified person started,
   * from whichever device (hosts.js believedCreator), and the coordinator's
   * own ownership check compares it in that form (scheduler.js sessionsOf).
   * The same comparison here, with one difference on purpose: an admin is
   * not everybody. The coordinator lets an admin act on any session; this
   * server lets an agent act on the person's own.
   *
   * With `startedToo`, for `send`, a session that runs as a member counts
   * too when the person is who started it (`startedBy`, also
   * `fleet:<email>`): its `createdBy` is the member's account and names
   * nobody. Only for a session that has a member, as the coordinator's own
   * rule reads it (scheduler.js mayActOn).
   *
   * `host` is the box the caller named, asked about as the verb will be.
   * When the fleet still cannot say which session the name means
   * (`ambiguous_session`), the answer is neither yes nor no: `ambiguous`
   * carries the fleet's own sentence, for the caller to be told.
   *
   * @param {string} name
   * @param {{ startedToo?: boolean, host?: string|null }} [how]
   * @returns {Promise<{ yes: boolean, ambiguous?: undefined } | { ambiguous: string, yes?: undefined }>}
   */
  async #createdByMe(name, { startedToo = false, host = null } = {}) {
    const no = { yes: false };
    if (!name) return no;
    const me = await this.#whoAmI();
    if (!me?.email) return no;
    /** @type {any} */
    let reply;
    try {
      reply = await this.#intent('status', { name }, host);
    } catch {
      return no;
    }
    if (reply?.ok === false && reply.error?.code === 'ambiguous_session') {
      return { ambiguous: String(reply.text || `More than one box has a session called "${name}".`) };
    }
    if (!reply || reply.ok === false) return no;
    const session = sessionFrom(reply, name);
    const creator = String(session?.createdBy ?? '').toLowerCase();
    if (creator === `fleet:${me.email}` || creator === me.email) return { yes: true };
    if (!startedToo || typeof session?.member !== 'string' || !session.member) return no;
    return { yes: String(session.startedBy ?? '').toLowerCase() === `fleet:${me.email}` };
  }

  /**
   * One request to the organization's route, as JSON, or the sentence for why
   * there is none. A refusal comes back as the coordinator's own words, which
   * say who may do what; only "no credential" is this server's to explain.
   *
   * @param {string} method @param {string} path @param {unknown} [body]
   * @returns {Promise<{ body: any, status: number } | { failed: any }>}
   */
  async #org(method, path, body, absent = 'This coordinator does not keep an organization yet, so there are no members to list or change.') {
    let res;
    try {
      res = await this.fetch(`${this.coordinator}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.credential}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (e) {
      return { failed: this.#text(`Could not reach the fleet: ${/** @type {Error} */ (e).message}`, true) };
    }
    if (res.status === 401) return { failed: this.#text('this credential was refused — it may have been revoked from the app', true) };
    /** @type {any} */
    let read = null;
    try {
      read = await res.json();
    } catch { /* not JSON: an older coordinator's 404 page, said below */ }
    if (res.status === 404 && typeof read?.text !== 'string') {
      return { failed: this.#text(absent) };
    }
    return { body: read ?? {}, status: res.status };
  }

  /**
   * The fleet's tasks, or one of them in full (docs/tasks.md).
   *
   * @param {Record<string, unknown>} params
   */
  async #tasks(params) {
    if (params.id) {
      const got = await this.#org('GET', `/api/tasks/${encodeURIComponent(String(params.id))}`, undefined, NO_TASKS);
      if ('failed' in got) return got.failed;
      if (got.body?.ok !== true) return this.#text(String(got.body?.text || 'The fleet did not find that task.'), true);
      return this.#text(describeTask(got.body.task, true));
    }
    const got = await this.#org('GET', `/api/tasks${params.state ? `?state=${encodeURIComponent(String(params.state))}` : ''}`, undefined, NO_TASKS);
    if ('failed' in got) return got.failed;
    /** @type {any[]} */
    const tasks = Array.isArray(got.body?.tasks) ? got.body.tasks : [];
    if (!tasks.length) {
      return this.#text(params.state ? `No task you can see is ${params.state}.` : 'There are no tasks you can see. fleet_task makes one, and fleet_delegate makes one and starts it.');
    }
    return this.#text(tasks.map((t) => taskLine(t)).join('\n'));
  }

  /**
   * Make a task, change one, or act on one.
   *
   * @param {Record<string, unknown>} params
   */
  async #task(params) {
    /** @param {{ body: any, status: number }} got */
    const said = (got) => this.#text(
      got.body?.ok === true && got.body.task ? `${got.body.text}\n\n${describeTask(got.body.task)}` : String(got.body?.text || 'The fleet refused it and did not say why.'),
      got.body?.ok !== true,
    );
    /** @type {Record<string, unknown>} */
    const fields = {};
    for (const field of ['title', 'brief', 'workType', 'repo', 'note', 'routing']) if (params[field] !== undefined) fields[field] = params[field];
    if (params.assignee !== undefined) fields.assignee = params.assignee === '' ? null : params.assignee;
    if (!params.id) {
      if (params.action) return this.#text('`action` needs the `id` of the task to act on.', true);
      if (params.parent !== undefined) fields.parent = params.parent;
      const made = await this.#org('POST', '/api/tasks', fields, NO_TASKS);
      return 'failed' in made ? made.failed : said(made);
    }
    const at = `/api/tasks/${encodeURIComponent(String(params.id))}`;
    // ROUTE IT, or answer who it goes to (docs/routing.md). Its own route,
    // because it is neither a change of fields nor one of the four acts.
    if (params.action === 'route') {
      const routed = await this.#org('POST', `${at}/route`, params.assignee ? { member: params.assignee } : {}, NO_TASKS);
      return 'failed' in routed ? routed.failed : said(routed);
    }
    if (params.action) {
      const done = await this.#org('POST', `${at}/act`, { action: params.action, ...(params.note !== undefined ? { note: params.note } : {}) }, NO_TASKS);
      return 'failed' in done ? done.failed : said(done);
    }
    const saved = await this.#org('PUT', at, fields, NO_TASKS);
    return 'failed' in saved ? saved.failed : said(saved);
  }

  /**
   * Hand a whole piece of work to another member and wait for what comes
   * back (docs/tasks.md, "Delegating").
   *
   * FOUR STEPS, EACH THE FLEET'S OWN: a task is made, a session is started on
   * it as its assignee, this server waits the way #await does, and the answer
   * is the result the box read when the session stopped. Nothing of the
   * caller's conversation is sent: the brief is the whole handover.
   *
   * WHAT IT LEAVES BEHIND IS SAID. A start the fleet refuses leaves a task
   * that is open and unstarted, and the reply names it. A wait that runs out
   * leaves work in flight, and `task` picks the wait back up. The session it
   * started is this conversation's to stop, as any it starts is.
   *
   * AN MCP TASK, WHERE THE CLIENT DECLARED THEM: once the session is
   * started, or when `task` picks up work already handed over, the answer
   * is a handle, and the result comes in a turn of its own when the fleet
   * task is settled, in the words below (delegateOutcome).
   *
   * @param {Record<string, unknown>} params
   * @param {import('../../sandbox/mcp-wire.mjs').CallContext} ctx
   */
  async #delegate(params, ctx) {
    let id = String(params.task ?? '').trim().toLowerCase();
    let lead = '';
    if (!id) {
      if (!params.title || !params.brief) {
        return this.#text('fleet_delegate needs `title` and `brief` for new work (and `to`, unless the fleet’s routing is to choose), or `task` to keep waiting for work already handed over.', true);
      }
      /** @type {Record<string, unknown>} */
      const fields = { title: params.title, brief: params.brief, ...(params.to ? { assignee: params.to } : {}) };
      for (const field of ['workType', 'repo', 'parent']) if (params[field] !== undefined) fields[field] = params[field];
      // WITH NOBODY NAMED, THE FLEET'S ROUTING CHOOSES (docs/routing.md), under
      // this task's own mode when one is given. A member named is a member
      // named: `routing` is not sent, and nothing second-guesses the choice.
      if (!params.to && params.routing !== undefined) fields.routing = params.routing;
      const made = await this.#org('POST', '/api/tasks', fields, NO_TASKS);
      if ('failed' in made) return made.failed;
      if (made.body?.ok !== true || !made.body.task) return this.#text(String(made.body?.text || 'The fleet refused the task and did not say why.'), true);
      id = String(made.body.task.id);
      const unstarted = `${id} was made and is open, with nothing working on it. Start it with fleet_start and \`taskId\` once that is put right, or cancel it with fleet_task.`;
      // ROUTING CHOSE NOBODY: a person is being asked, or no member takes
      // this kind of work, or routing is off. Nothing is started, and the
      // reply says which of the three and what to do next.
      if (!made.body.task.assignee) {
        const how = made.body.task.route?.how;
        // A MODE THAT WAS ASKED FOR AND DID NOT COME BACK ON THE TASK was not
        // taken: this coordinator is from before routing. Saying "routing is
        // off, pass routing" to somebody who passed it would report a state
        // nobody knows (C-5) and send them round again.
        const asked = typeof params.routing === 'string' && params.routing && params.routing !== 'off' ? String(params.routing) : '';
        const notTaken = asked && made.body.task.routing !== asked;
        const next = how === 'waiting'
          ? `Nothing was started. When somebody has chosen (fleet_task with \`action: "route"\` and \`assignee\` is your own answer, if you may give one), start it with fleet_start and \`taskId: "${id}"\`.`
          : how === 'nobody'
            ? `Nothing was started. Give it to a member with fleet_task and \`assignee\`, or cancel it.`
            : notTaken
              ? `Nothing was started: this fleet did not take \`routing: "${asked}"\` for the task, so its coordinator is from before routing and chose nobody. Name a member with \`to\`, or give ${id} to one with fleet_task.`
              : `Nothing was started: the fleet’s routing is off, so no member was chosen. Name one with \`to\`, pass \`routing: "manual"\` for this task, or give ${id} to a member with fleet_task.`;
        return this.#text(`${made.body.text}\n\n${next}`, true);
      }
      if (!made.body.start) return this.#text(`${made.body.text}\n\n${unstarted}`, true);
      /** @type {any} */
      let reply;
      // NO ANSWER IS NOT "NOTHING STARTED" (C-5). A machine that did not
      // answer in time may have started the session all the same, and this
      // used to say the task was open with nothing working on it, which
      // nobody here knew.
      const unanswered =
        `${id} was made, and whether a session started on it is not known: no answer came back in time, and one may have started all the same. ` +
        `fleet_tasks with \`id: "${id}"\` shows whether a session holds it. If none does in a few minutes, start it with fleet_start and \`taskId\`, or cancel it with fleet_task.`;
      try {
        reply = await this.#intent('start', made.body.start, null, null);
      } catch (e) {
        return this.#text(`${describeFailure(e)}\n\n${unanswered}`, true);
      }
      if (reply?.ok === false) {
        const said = String(reply.text ?? 'The fleet refused the start.');
        const code = String(reply.error?.code ?? '');
        if (code === 'host_timeout') return this.#text(`${said}\n\n${unanswered}`, true);
        // WAITING ON A PERSON, and the approval names this task: it stays.
        if (code === 'needs_approval') {
          return this.#text(`${said}\n\n${id} was made and is open, waiting on that approval. Once it is given, start it with fleet_start and \`taskId: "${id}"\`. The approval is for the task as it is now, so changing its title or brief asks for a new one.`, true);
        }
        // REFUSED: THE TASK MADE FOR IT GOES TOO. Each refused start used to
        // leave an open task behind, and a fleet keeps five hundred: an
        // agent retrying a start that could not work filled the table, and
        // then nobody could make a task (docs/tasks.md).
        const cancelled = await this.#org('POST', `/api/tasks/${encodeURIComponent(id)}/act`, { action: 'cancel', note: 'its start was refused' }, NO_TASKS);
        if ('failed' in cancelled || cancelled.body?.ok !== true) return this.#text(`${said}\n\n${unstarted}`, true);
        return this.#text(`${said}\n\n${id} was made for this and has been cancelled, since nothing was started on it. Call fleet_delegate again once that is put right.`, true);
      }
      const session = sessionFrom(reply);
      const named = String(session?.name || '');
      if (named) {
        this.started.add(named);
        if (ctx.era === 'legacy') this.#watchStarted();
      }
      const landed = reply?.hostId || session?.hostId;
      // Who it went to is the task's assignee, which routing may have chosen.
      const to = String(made.body.task.assignee);
      lead = `Handed ${id} to ${to}${params.to ? '' : `, chosen by routing (${String(made.body.task.route?.how ?? 'unknown')})`}${named ? `: ${named}${landed ? ` on ${landed}` : ''}` : ''}.\n\n`;
    }
    if (ctx.tasks) {
      const made = await this.#mcpTask({ kind: 'delegate', fleetTask: id, lead: lead.trim(), statusMessage: `${id} is being worked on.` });
      if ('handle' in made) return made.handle;
    }

    const ceiling = this.maxWaitMs ? this.maxWaitMs / 1000 : 900;
    const seconds = Math.min(ceiling, Math.max(5, Number(params.seconds) || 300));
    const deadline = this.now() + seconds * 1000;
    for (;;) {
      const got = await this.#org('GET', `/api/tasks/${encodeURIComponent(id)}`, undefined, NO_TASKS);
      if ('failed' in got) return got.failed;
      if (got.body?.ok !== true || !got.body.task) return this.#text(`${lead}${String(got.body?.text || 'The fleet did not find that task.')}`, true);
      const task = got.body.task;
      // SETTLED, in the words an MCP task for it ends with too.
      const outcome = delegateOutcome(task, id, lead);
      if (outcome) return this.#text(outcome.text, outcome.isError);
      if (this.now() >= deadline) {
        return this.#text(
          `${lead}${id} is still being worked on after ${seconds}s${task.lock.session ? `, by ${task.lock.session} on ${task.lock.hostId}` : ''}` +
            `${task.lock.connected === false ? `, and ${task.lock.hostId} is not connected right now, so the fleet cannot tell how it is going` : ''}. ` +
            `That is not a failure. Call fleet_delegate again with \`task: "${id}"\` to keep waiting.`,
        );
      }
      await this.sleep(Math.min(5000, Math.max(1000, deadline - this.now())));
    }
  }

  /** What each member has spent against its budget, and what a budget does here (docs/budgets.md). */
  async #budgets() {
    const got = await this.#org('GET', '/api/budgets', undefined, NO_BUDGETS);
    if ('failed' in got) return got.failed;
    if (got.body?.ok !== true || !Array.isArray(got.body.members)) return this.#text(String(got.body?.text || NO_BUDGETS), got.body?.ok === false);
    const s = got.body.settings ?? {};
    const at = { off: 'Budgets are counted and stop nothing on this fleet.', ask: 'A start past a member’s budget waits for approval.', refuse: 'A start past a member’s budget is refused until the month turns or the budget is raised.' }[String(s.budgets)] ?? `Budgets: ${s.budgets}.`;
    const lines = [
      at,
      s.dangerous === true ? 'A member start that skips permission prompts waits for approval.' : 'A member start that skips permission prompts is not asked about.',
      Array.isArray(s.workTypes) && s.workTypes.length ? `A start on a task of these kinds waits for approval: ${s.workTypes.join(', ')}.` : 'No kind of work needs approval.',
      // SAID ONLY WHEN THE FLEET SAID (C-5): a coordinator from before API
      // keys sends nothing, and that is not "not asked about".
      ...(s.paidApi === true ? ['A start on a member with an engine that bills an API key waits for approval: no budget here counts what a key spends.'] : s.paidApi === false ? ['A start on a member with an engine that bills an API key is not asked about.'] : []),
      '',
      ...(got.body.members.length
        ? got.body.members.map((/** @type {any} */ m) => `${m.member}${m.over ? ' [over budget]' : ''}: ${m.words}${m.budgetUsdMonth === null || m.budgetUsdMonth === undefined ? ' It has no budget.' : ''}`)
        : ['There is no member whose spending you may see.']),
    ];
    return this.#text(lines.join('\n'));
  }

  /** The approvals this person asked for or may answer. Never answers one. */
  async #approvals() {
    const got = await this.#org('GET', '/api/approvals', undefined, NO_BUDGETS);
    if ('failed' in got) return got.failed;
    if (got.body?.ok !== true || !Array.isArray(got.body.approvals)) return this.#text(String(got.body?.text || NO_BUDGETS), got.body?.ok === false);
    if (!got.body.approvals.length) return this.#text('No approval is waiting on you, and you have asked for none.');
    return this.#text([
      ...got.body.approvals.map((/** @type {any} */ a) => `${a.words}${a.state === 'waiting' ? (a.mayAnswer ? ' You manage this member, so it is yours to answer, in the app.' : ' It waits on somebody who manages this member.') : ''}`),
      '',
      'An approval is answered by a person in the app, not from here.',
    ].join('\n'));
  }

  /** The fleet's routing, as an agent needs it to predict where a task will go (docs/routing.md). */
  async #routing() {
    const got = await this.#org('GET', '/api/routing', undefined, NO_ROUTING);
    if ('failed' in got) return got.failed;
    if (got.body?.ok !== true || !got.body.routing) return this.#text(String(got.body?.text || NO_ROUTING), got.body?.ok === false);
    return this.#text(describeRouting(got.body));
  }

  /**
   * An admin's change to the fleet's routing.
   *
   * @param {Record<string, unknown>} params
   */
  async #setRouting(params) {
    /** @type {Record<string, unknown>} */
    const fields = {};
    if (params.mode !== undefined) fields.mode = params.mode;
    if (params.rules !== undefined) {
      if (!Array.isArray(params.rules)) return this.#text('`rules` is a list, each written "kind-of-work=member-id".', true);
      /** @type {Array<{ workType: string, member: string }>} */
      const rules = [];
      for (const r of params.rules) {
        const [workType, member, extra] = String(r).split('=');
        if (!workType || !member || extra !== undefined) return this.#text(`“${oneLine(r, 60)}” is not a rule. Write each as "kind-of-work=member-id", like "backend=debbie".`, true);
        rules.push({ workType: workType.trim(), member: member.trim() });
      }
      fields.rules = rules;
    }
    if (!Object.keys(fields).length) return this.#text('fleet_set_routing needs `mode`, `rules`, or both.', true);
    const saved = await this.#org('PUT', '/api/routing', fields, NO_ROUTING);
    if ('failed' in saved) return saved.failed;
    if (saved.body?.ok !== true) return this.#text(String(saved.body?.text || 'The fleet refused it and did not say why.'), true);
    return this.#text(`${saved.body.text}\n\n${describeRouting(saved.body)}`);
  }

  /** The organization, as a tree an agent can choose a member from. */
  async #members() {
    const got = await this.#org('GET', '/api/members');
    if ('failed' in got) return got.failed;
    /** @type {any[]} */
    const members = Array.isArray(got.body?.members) ? got.body.members : [];
    if (!members.length) return this.#text('The organization has no members yet. An admin adds one with fleet_member, or from the app.');
    const byId = new Map(members.map((m) => [m.id, m]));
    const depth = (/** @type {any} */ m, seen = new Set()) => {
      let d = 0;
      for (let at = m.reportsTo; at && byId.has(at) && !seen.has(at); at = byId.get(at).reportsTo) {
        seen.add(at);
        d += 1;
      }
      return d;
    };
    /** Managers before their reports, each branch together. @type {any[]} */
    const ordered = [];
    const walk = (/** @type {string|null} */ parent) => {
      for (const m of members) if ((m.reportsTo && byId.has(m.reportsTo) ? m.reportsTo : null) === parent) { ordered.push(m); walk(m.id); }
    };
    walk(null);
    const lines = ordered.map((m) => {
      const bits = [
        `${oneLine(String(m.name), 80)}, ${oneLine(String(m.role), 60)} (${m.kind === 'agent' ? 'agent' : 'person'})`,
        Array.isArray(m.workTypes) && m.workTypes.length ? `takes ${m.workTypes.map((/** @type {unknown} */ w) => oneLine(String(w), 40)).join(', ')}` : null,
        m.hosts?.tag ? `runs on ${oneLine(String(m.hosts.tag), 40)}` : null,
        // WHAT RUNS IT, in the order tried (docs/engines.md), when that is
        // more than Claude Code with no model named.
        (() => {
          const listed = checkEngines(m.engines);
          return listed.ok && !(listed.engines.length === 1 && listed.engines[0].engine === 'claude-code' && !listed.engines[0].model) ? `engines: ${enginesWords(listed.engines)}` : null;
        })(),
        m.description ? oneLine(String(m.description), 300) : null,
      ].filter(Boolean);
      return `${'  '.repeat(depth(m))}- ${m.id}: ${bits.join('; ')}`;
    });
    const you = got.body?.you ?? {};
    const startAs = Array.isArray(you.startAs) ? you.startAs.filter((/** @type {unknown} */ id) => byId.has(String(id))) : [];
    lines.push('');
    lines.push(startAs.length
      ? `You may start a session as: ${startAs.join(', ')}. Pass the id as \`member\` to fleet_start.`
      : 'You may not start a session as any member yet: that needs you to be the member, or one of its custodians.');
    return this.#text(`The organization, each member under who it reports to:\n${lines.join('\n')}`);
  }

  /**
   * Add, change or remove a member's record. A field left out keeps its
   * value: the route takes a whole record, so what is there is read first and
   * the caller's fields laid over it.
   *
   * NEVER ITS BUDGET (docs/budgets.md). A start past a budget waits for a
   * person, or is refused until "the budget is raised", and this tool raised
   * it: an agent over its manager's budget, holding that manager's
   * credential, wrote itself a larger one and started. The budget is carried
   * as the record has it. It is no parameter here (a caller that sends one
   * is told so before this runs), and a file that would set, change or
   * clear one is refused in words that say where it is set.
   *
   * @param {Record<string, unknown>} params
   */
  async #member(params) {
    const id = String(params.id ?? '');
    const at = `/api/members/${encodeURIComponent(id)}`;
    /** @param {{ body: any, status: number }} got */
    const said = (got) => this.#text(String(got.body?.text || (got.body?.ok ? 'Done.' : 'The fleet refused it and did not say why.')), got.body?.ok !== true);
    if (params.remove === true) {
      const gone = await this.#org('DELETE', at);
      return 'failed' in gone ? gone.failed : said(gone);
    }
    const now = await this.#org('GET', '/api/members');
    if ('failed' in now) return now.failed;
    const members = Array.isArray(now.body?.members) ? now.body.members : [];
    if (typeof params.markdown === 'string') {
      // A FILE IS THE WHOLE RECORD, so one that names another budget sets
      // it and one that leaves the budget out takes it away. A file this
      // cannot read is the fleet's to refuse, by name.
      const file = fromMarkdown(params.markdown);
      if (file.ok) {
        /** A budget as a record holds one: dollars, or null for none. @param {unknown} v */
        const budget = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
        const named = String(file.member.id ?? id);
        const held = budget(members.find((/** @type {any} */ m) => m.id === named)?.budgetUsdMonth);
        const asked = budget(file.member.budgetUsdMonth);
        if (asked !== held) {
          return this.#text(
            `${BUDGET_NOT_HERE} ${named} ${held === null ? 'has no budget' : `has a budget of $${held.toFixed(2)} a month`}, and this file would ${asked === null ? 'take it away' : `make it $${asked.toFixed(2)}`}. ` +
              `Send the file with ${held === null ? 'no budgetUsdMonth' : `budgetUsdMonth: ${held}`} to change the rest of it.`,
            true,
          );
        }
      }
      const read = await this.#org('POST', '/api/members/import', { text: params.markdown });
      return 'failed' in read ? read.failed : said(read);
    }
    const prior = members.find((/** @type {any} */ m) => m.id === id) ?? {};
    /** @type {Record<string, unknown>} */
    const next = { ...prior };
    for (const field of ['name', 'kind', 'email', 'role', 'title', 'description', 'workTypes', 'instructions']) {
      if (params[field] !== undefined) next[field] = params[field];
    }
    if (params.reportsTo !== undefined) next.reportsTo = params.reportsTo === '' ? null : params.reportsTo;
    // THE ENGINES, in order (docs/engines.md): each `engine` or
    // `engine=model`, the shape fleet_members prints them back in. `model`
    // alone is the older way to name Claude Code's model, and still does.
    if (params.engines !== undefined) {
      const read = decodeEngines(Array.isArray(params.engines) ? params.engines.map(String).join(',') : String(params.engines));
      if (!read.ok) return this.#text(read.text, true);
      next.engines = read.engines;
    } else if (params.model !== undefined) {
      /** @type {Array<{ engine: string, model?: string }>} */
      const prior = Array.isArray(next.engines) && next.engines.length ? /** @type {any} */ (next.engines) : [{ engine: 'claude-code' }];
      next.engines = prior.map((e) => (e.engine === 'claude-code' ? { engine: 'claude-code', ...(params.model ? { model: String(params.model) } : {}) } : e));
    }
    if (params.tag !== undefined) next.hosts = params.tag ? { tag: params.tag } : {};
    const saved = await this.#org('PUT', at, next);
    if ('failed' in saved) return saved.failed;
    if (saved.body?.ok !== true) return said(saved);
    return this.#text(
      `${saved.body.text} This changed the record only. Who may sign ${id} in or start a session as it is custody, which a person files ` +
        'from the app’s Org screen or the signing page.',
    );
  }

  /**
   * Read one of the coordinator's own routes and render it for an agent.
   *
   * SEPARATE FROM #intent BECAUSE THE FAILURE MODES DIFFER. An intent that
   * fails may have reached a host and been refused; this either answered or did
   * not. And a coordinator too old to serve the route answers 404, which is
   * "this fleet does not offer that" and not an error worth an isError flag —
   * an agent told the fleet is broken will stop, and nothing is broken.
   *
   * @param {string} route
   */
  async #coordinatorRead(route) {
    let res;
    try {
      res = await this.fetch(`${this.coordinator}${route}`, {
        headers: { authorization: `Bearer ${this.credential}` },
      });
    } catch (e) {
      // A TOOL ERROR, NOT A PROTOCOL ERROR, the same as the intent path — the
      // call was well formed and the fleet was unreachable. Returning a
      // JSON-RPC error here would tell a client this SERVER is broken, which
      // sends the reader to the wrong place; #intent already learned that.
      return this.#text(`Could not reach the fleet: ${/** @type {Error} */ (e).message}`, true);
    }
    if (res.status === 401 || res.status === 403) {
      return this.#text('this credential was refused — it may have been revoked from the app', true);
    }
    if (res.status === 404) {
      return this.#text(`This coordinator does not serve ${route}, so there is nothing to report.`);
    }
    const body = /** @type {any} */ (await res.json());
    /** @type {any[]} */
    const events = Array.isArray(body?.events) ? body.events : [];
    if (!events.length) return this.#text('Nothing has been recorded recently.');
    // ONE LINE EACH, WITH EVERY SUBJECT NAMED. An agent reading this is
    // deciding what to do next, and an event with no host and no actor on it is
    // a fact about nothing in particular.
    return this.#text(
      events
        .map((/** @type {any} */ e) => {
          // A SESSION EVENT IS THE BOX'S WORD, said as the box's word: quoted,
          // after the event and session it is about, and attributed to the box.
          // It read as the fleet's, so a member's box could write an
          // instruction an admin's agent took for the fleet's own record
          // (seventh audit). The coordinator's own records stay as written.
          //
          // AND EVERY EVENT THE BOX IS THE AUTHOR OF, by the coordinator's own
          // test of which those are (hostReported): `host.degraded` carries
          // the box's hub reason inside the coordinator's sentence, and the
          // pool events the names it gave its pools. They read as the
          // fleet's, `· the fleet` and all (eighth audit). A pool event names
          // a person, whose pool it is, and is still the box's report.
          const boxSaid = hostReported(e);
          const said = oneLine(e.text || '', 1000);
          const who = boxSaid
            ? `as ${e.hostId ? oneLine(e.hostId, 64) : 'a box'} reported it${e.actor ? `, for ${e.actor}` : ''}`
            : e.actor || 'the fleet';
          const where = e.hostId ? ` on ${e.hostId}` : '';
          const name = e.name ? oneLine(e.name, 80) : '';
          // Its link too, which is the box's word and is said inside its
          // report, and only when it is one (rcLink): a record from before
          // the coordinator held the field to that kept whatever it was sent.
          const link = boxSaid ? rcLink(e.url) : null;
          const what = boxSaid
            ? `${e.event}${name ? ` — ${name}` : ''}${said ? `: “${said}”` : ''}${link ? ` (${link})` : ''}`
            : said || (name ? `${e.event} — ${name}` : e.event);
          return `${new Date(e.at).toISOString()}  ${what}${where} · ${who}`;
        })
        .join('\n'),
    );
  }

  /** @param {string} text @param {boolean} [isError] */
  #text(text, isError = false) {
    return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
  }
}
