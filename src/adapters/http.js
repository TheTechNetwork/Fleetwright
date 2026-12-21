// HTTP adapter: the browser UI, a JSON API, and the endpoint the Claude Code
// SessionStart hook posts conversation uuids to.
//
// The server is ALWAYS started, even with the web UI turned off, because the
// hook needs somewhere to report. What varies is the bind address:
// 127.0.0.1 by default, and anything wider requires a token to be configured
// (enforced in config.js). THE TOKEN IS REQUIRED ON LOOPBACK TOO. This header
// used to say reaching the port "already means shell access", and that was
// wrong by every other account on the box — see #authorised below and
// docs/security.md G6. When none is configured one is generated into the state
// directory, and the sidecar reads it from there.
//
// To expose the UI: point a Cloudflare Tunnel at 127.0.0.1:8790 and leave the
// bind loopback. That way the port is never listening on a routable interface,
// and Cloudflare Access can gate it in front of the token.

import { roomOf } from '../core/capacity.js';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';

import { cleanText, messageProblem, TITLE_MAX, BRIEF_MAX, TASK_MAX, MESSAGE_MAX } from '../core/text.js';
import { engineReport, spawnEnginesSetting } from '../core/engine-box.js';
import { TREE_ID_RE, TREE_PARENT_RE, SPAWN_MAX_DEPTH } from '../fleet/protocol/spawn.js';
import { ENGINES_PARAM_RE } from '../fleet/protocol/engines.js';
import { MAX_WRITE_BYTES } from '../core/files.js';
import { dispatch, parse, canonicalCommand } from './commands.js';
import { sidecarMayRun } from '../core/sidecar-scope.js';
import { describe } from '../core/login.js';
import { log } from '../log.js';
import { checkpointsFact } from '../core/checkpoint.js';
import { redactCommandLine } from '../core/redact.js';
import { readCredentialState, describeCredential } from '../core/claude-credential.js';
import { Accounts } from '../core/accounts.js';
import { pickCredentialSource } from '../core/podman.js';
import { apiTokenFile } from '../core/api-token.js';
import { resource } from '../core/resources.js';
import { readLabels } from '../core/labels.js';
import { readChannel, pinnedByEnv as channelPinnedByEnv } from '../core/channel.js';
import { readVariant, sessionImage, pinnedByEnv as sandboxPinnedByEnv } from '../core/sandbox-variant.js';
import { readHouseRules } from '../core/rules.js';
import { unsafeSandboxArgs } from '../core/sandbox-args.js';
import { noteHealth } from '../core/update-confirm.js';
import { hostOs, platformFacts } from '../core/platform.js';
import { kvmNow } from '../core/kvm.js';
import { egressFact, proxied } from '../core/egress.js';
import { EgressSeen } from '../core/egress-seen.js';
import { renewProviderTokens } from '../core/keepalive.js';
import { Machines } from '../core/machines.js';
import { runnerAuthKind, saveRunnerLogin } from '../core/runner-login.js';
import { applyVault, vaultClaudePeople, vaultBox } from '../core/vault-store.js';
import { refreshVaultSessions } from '../core/vault-sessions.js';
import { forgetPerson } from '../core/forget-person.js';
import { allowedReport, lanReport } from '../core/egress-allowed.js';
import { EngineSignins } from '../core/engine-signin.js';
import { autoLabels } from '../fleet/host/auto-labels.js';
import { readMarker } from '../core/restart-watch.js';
import { answerSessionPort, isSessionPortUpgrade } from '../core/session-port.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** @typedef {'platform'|'off'|'unsafe_args'|'userns_root'|'userns_docker'|'userns_host'} UncontainedWhy */

/**
 * Why a session on this box is not contained: every reason, or none when it is.
 *
 * In the order an operator would fix them: no sandbox at all; a
 * FLEETWRIGHT_SANDBOX_ARGS the operator let through that ends it
 * (sandbox-args.js), because a `--privileged` sandbox is not one; and a
 * sandbox in the host user namespace. Under `host` container root is this
 * process's uid, which owns the credentials and the loopback token, or is
 * real root on a root-run hub. config.js resolveUserns downgrades a root
 * service and a docker engine to it, and an operator can ask for it. Which
 * it was is kept apart because each is opened differently. A namespace that
 * is not `nomap`, set or not, has not said nomap, so it is not contained
 * either.
 *
 * EVERY REASON, NOT THE FIRST. With one, the fleet told a root-run box with
 * its sandbox off that turning it on would open it, and once on, the box
 * said root. So the later reasons are read even while an earlier one holds:
 * the arguments and the namespace are known with the sandbox off, and
 * `host` asked for still meets whatever would downgrade nomap here
 * (`sandboxUsernsBlockedBy`), so a root box that asked for `host` says both.
 * The list is empty exactly when the box is contained, as before.
 *
 * @param {import('../config.js').Config} cfg
 * @returns {UncontainedWhy[]}
 */
function uncontained(cfg) {
  // `platform` FIRST AND ALONE, ON A MAC. "This operating system has no
  // sandbox here" is a different fact from `off`, which is an operator's
  // choice and answered by the coordinator with "turn it on": on a Mac there
  // is nothing to turn on (podman there is a Linux VM, with no Xcode in it),
  // so the fleet names no fix for it, and the settings the other reasons are
  // about do not apply to a sandbox that does not exist. Admins only, as for
  // every box that is not contained.
  if (hostOs() === 'darwin') return ['platform'];
  /** @type {UncontainedWhy[]} */
  const why = [];
  if (!cfg.sandbox) why.push('off');
  if (unsafeSandboxArgs(cfg.sandboxExtraArgs ?? []).length) why.push('unsafe_args');
  if (cfg.sandboxUserns !== 'nomap') {
    const forced = cfg.sandboxUsernsForcedBy ?? null;
    // What forced it is always among them, so a config that carries only
    // that still says not contained.
    const blocked = new Set([...(cfg.sandboxUsernsBlockedBy ?? []), ...(forced ? [forced] : [])]);
    if (!forced) why.push('userns_host');
    if (blocked.has('root')) why.push('userns_root');
    if (blocked.has('docker')) why.push('userns_docker');
  }
  return why;
}

/**
 * Whether a session on this box may start sessions of its own
 * (docs/session-trees.md): its sessions run in a container that contains
 * them, each with its own hook socket. The socket is the only way such a
 * session asks the fleet, and the only thing that says which session asked;
 * containment is what keeps one session's socket out of another's reach.
 *
 * @param {import('../config.js').Config} cfg
 */
export function startsSessions(cfg) {
  return cfg.sandbox === true && cfg.sandboxHookSocket === true && uncontained(cfg).length === 0;
}

export class HttpAdapter {
  /**
   * @param {import('../config.js').Config} cfg
   * @param {{ sessions: import('../core/sessions.js').SessionManager, login: import('../core/login.js').LoginFlow, token?: string|null,
   *   sidecarToken?: string|null,
   *   usage?: (() => import('../core/usage.js').UsageSnapshot|null)|null }} deps
   */
  constructor(cfg, { sessions, login, token = null, sidecarToken = null, usage = null }) {
    this.cfg = cfg;
    this.sessions = sessions;
    this.login = login;
    // The engines signed in on this box (src/core/engine-signin.js). It does
    // nothing until the sidecar asks, and it is told when a session finds a
    // sign-in ended.
    this.engineSignins = new EngineSignins(cfg);
    this.sessions.engineSignins = this.engineSignins;
    // WHICH SITES EACH PERSON'S SESSIONS ASKED THEIR PROXY FOR
    // (src/core/egress-seen.js), reported below as `egressSeen`. It reads
    // nothing until index.js starts it, and only where sessions go through a
    // proxy; a session forgotten is taken out of it.
    this.egressSeen = new EgressSeen(cfg, sessions.registry);
    this.sessions.onForgotten = (name) => this.egressSeen.forgetSession(name);
    // The machines this box makes out of its own containers. It does nothing
    // until it is asked, and the sidecar asks only where its operator turned
    // that on (src/core/machines.js).
    this.machines = new Machines(cfg);
    // THE SIDECAR'S OWN CREDENTIAL, distinct from the operator's below. A
    // request carrying it reaches the routes the sidecar calls and, on
    // /api/command, the command shapes the sidecar builds — see
    // src/core/sidecar-scope.js. Null means no second token was minted (a
    // test, an older entrypoint) and the sidecar is whoever holds the
    // operator's, as it always was.
    this.sidecarToken = sidecarToken || null;
    // The last answer about each linked account's limits, from the monitor the
    // entrypoint runs — a function so this reads the current one on every ask.
    // Null when the check is off or not wired, which /api/state publishes as
    // null: CANNOT TELL, never "nothing used".
    /** @type {(() => import('../core/usage.js').UsageSnapshot|null)|null} */
    this.usage = usage;
    // RESOLVED, NOT READ FROM CONFIG. An unset FLEETWRIGHT_TOKEN used to mean "no
    // gate at all", which stopped being defensible when the credential verbs
    // landed on this endpoint — see src/core/api-token.js. The caller passes
    // the generated one; cfg.token is only the explicitly configured case.
    this.token = token ?? cfg.token ?? '';
    /** @type {import('node:http').Server|null} */
    this.server = null;
    // Read once at startup: the UI is a single static file and re-reading it
    // per request buys nothing.
    this.html = readFileSync(resource('src', 'web', 'index.html'), 'utf8');
    // The same, for the two versions of the page an unauthenticated browser
    // gets. Built at startup because building them per request would mean
    // reading the stylesheet on a path anybody can reach without a token.
    this.gatePage = gatePage(false);
    this.refusedPage = gatePage(true);
  }

  get name() {
    return 'http';
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = createServer((req, res) => {
        this.#route(req, res).catch((e) => {
          log.error('http: unhandled', e);
          json(res, 500, { error: 'internal error' });
        });
      });
      // ONE UPGRADE, AND ONLY ONE: a session's port for the sidecar, which a
      // phone's page through a machine asks for (src/core/session-port.js,
      // docs/browse.md). Anything else asking to upgrade is closed.
      this.server.on('upgrade', (req, socket, head) => {
        if (!isSessionPortUpgrade(req)) {
          socket.destroy();
          return;
        }
        const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
        answerSessionPort(req, socket, head, {
          principal: this.#principal(req, url),
          contained: this.cfg.sandbox === true && uncontained(this.cfg).length === 0,
          record: (name) => this.sessions.registry.get(name) ?? undefined,
          cfg: this.cfg,
          log,
        });
      });
      this.server.on('error', reject);
      this.server.listen(this.cfg.port, this.cfg.bind, () => {
        const gate = this.cfg.token ? 'token required' : `token required (${apiTokenFile(this.cfg.stateDir)})`;
        log.info(`http: listening on ${this.cfg.bind}:${this.cfg.port} · ${gate}`);
        resolve(true);
      });
    });
  }

  async stop() {
    // A sign-in that is waiting does not outlive the hub that is waiting on it.
    await this.engineSignins.close();
    this.egressSeen.stop();
    await new Promise((r) => (this.server ? this.server.close(() => r(null)) : r(null)));
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async #route(req, res) {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const method = req.method || 'GET';
    const p = url.pathname;

    if (p === '/healthz') return json(res, 200, { ok: true, host: this.cfg.hostname });

    // RFC 2324. Ungated, like /healthz, because it says nothing about the box
    // that the box's name does not; and not on any list, because a person who
    // asked this address for coffee was already looking for it.
    if (p === '/coffee') {
      return json(res, 418, {
        error: "I'm a teapot",
        text: 'This box is a teapot (RFC 2324). It brews sessions, not coffee: /new starts one.',
      });
    }

    // --- the SessionStart hook -------------------------------------------
    // Loopback only, and never token-gated: the hook runs as a child of a
    // claude process on this same box, and making it carry the operator token
    // would mean writing that token into a world-readable hook script.
    //
    // NOT FROM A BROWSER, and only about a session this box already has. Loopback
    // is every account on the box and any page a browser on it opens: a text/plain
    // POST from another origin rewrote a session's cwd and transcript path, which
    // its archive and its next resume then trusted, and made records for names
    // that did not exist (seventh audit). The hook is Node's fetch and sends
    // JSON, no Origin and no Sec-Fetch-Site; recordUuid keeps the record's own
    // cwd and takes a transcript only from inside the session's own directory.
    if (p === '/internal/session-start' && method === 'POST') {
      if (!isLoopback(req)) return json(res, 403, { error: 'loopback only' });
      if (fromABrowser(req) || !isJson(req)) return json(res, 403, { error: 'the session-start hook only' });
      const body = await readJson(req);
      const r = this.sessions.recordUuid({
        name: String(body.name || ''),
        cwd: body.cwd ? String(body.cwd) : null,
        uuid: String(body.uuid || ''),
        // What the person asked for, read out of the transcript by the hook.
        title: body.title ? String(body.title) : null,
        // Where that transcript is, so the hub can read how full the window
        // is for a session running on this box. Advisory, and checked for
        // shape where it is recorded.
        transcriptPath: body.transcriptPath ?? null,
      });
      return json(res, r.ok ? 200 : 400, r);
    }

    // --- everything below is operator surface ------------------------------
    // A CHANGE COMES AS JSON FROM THIS PAGE OR A CLIENT, never as a form from
    // another one. The token cookie is SameSite=Strict, and "same site" ignores
    // the port, so a page on any other port of this box, a dev server a session
    // started for one, rode it with a text/plain POST to /api/command (seventh
    // audit). Every real caller (this page, hub-client.js, the CLI) sends JSON.
    if (method === 'POST' && (!isJson(req) || crossSite(req))) {
      return json(res, 403, { error: 'A change to this box is sent as JSON from its own page or a client.' });
    }
    const principal = this.#principal(req, url);
    if (!principal) {
      if (p === '/' || p === '/index.html') {
        // A browser hitting the root without a token should get something it
        // can act on, not a bare 401 body — and "act on" is a field it can
        // type into, because the thing it would be told to do by hand is a
        // query parameter this same route reads twenty lines below.
        //
        // REFUSED IS NOT THE SAME SCREEN AS NOT ASKED. If a credential came
        // with the request it was wrong, and the page says so rather than
        // repeating the instructions at somebody who has already followed
        // them. That is docs/psychology.md §7 on the smallest surface in the
        // product: the difference between "you have not tried" and "that one
        // does not work" is the whole answer, and it is free to publish.
        res.writeHead(401, {
          'content-type': 'text/html; charset=utf-8',
          // A cached 401 outlives the token that would have fixed it.
          'cache-control': 'no-store',
        });
        return res.end(presentedCredential(req, url) ? this.refusedPage : this.gatePage);
      }
      return json(res, 401, { error: 'unauthorised' });
    }

    // THE WEB UI IS THE OPERATOR'S. The sidecar never opens it, so a request
    // for it on the sidecar's token is a token being used for something it
    // was not issued for — said so, rather than served.
    if (principal === 'sidecar' && (p === '/' || p === '/index.html')) {
      return json(res, 403, { error: "the sidecar's token does not open the web UI — use the operator's" });
    }

    if ((p === '/' || p === '/index.html') && method === 'GET') {
      // Setting the cookie here is what makes "?token=… once" work: the UI
      // then fetches its API without carrying the token in every URL.
      const token = url.searchParams.get('token');
      /** @type {Record<string,string>} */
      const headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' };
      if (token) {
        // `Secure` when the browser reached us over TLS — which behind the
        // Cloudflare Tunnel the comment at the top of this file recommends is
        // every time, and which the tunnel says so with x-forwarded-proto.
        // Not unconditionally: on the loopback default this is plain http,
        // and a Secure cookie there is one the browser never sends back, so
        // "?token= once" would silently stop working on the box itself.
        const tls = req.socket && /** @type {any} */ (req.socket).encrypted
          || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
        headers['set-cookie'] = `fleetwright_token=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000${tls ? '; Secure' : ''}`;
      }
      res.writeHead(200, headers);
      return res.end(this.html);
    }

    if (p === '/api/state' && method === 'GET') {
      const sessions = this.sessions.list();
      const running = sessions.filter((s) => s.status === 'running').length;
      // MEASURED, not configured (core/capacity.js). `maxSessions` stays the
      // field an older sidecar reads, and is what "n of limit" should say now:
      // running plus what the box would still admit, so an older sidecar's own
      // `maxSessions - running` comes out as the same `free`.
      const room = roomOf(this.sessions, this.cfg, running);
      return json(res, 200, {
        host: this.cfg.hostname,
        workdir: this.cfg.workdir,
        // The engines this box runs, Claude Code first (engine-box.js): what
        // the coordinator cuts a member's list to before it sends a start, or
        // null when it cannot tell. Beside it what the image can run
        // (`enginesImage`, null for an image of the operator's own), what the
        // box's admins turned off (`enginesOff`, `apiProvidersOff`), and the
        // metered API providers an engine may bill to (`apiProviders`,
        // docs/api-engines.md). One reading, so the five agree.
        ...engineReport(this.cfg),
        // WHETHER A SESSION HERE MAY START SESSIONS OF ITS OWN (protocol 26,
        // docs/session-trees.md): only where sessions run in a container,
        // contained, with their own hook socket, which is the one way such a
        // session asks and the one thing that says which session asked.
        // Read from configuration that cannot fail, so never null.
        // AND ONLY WITH A TOKEN OF THE SIDECAR'S OWN, which is the one thing
        // that may collect those sessions' asks or put a session in a tree.
        startsSessions: startsSessions(this.cfg) && Boolean(this.sidecarToken) && this.sidecarToken !== this.token,
        // WHETHER THIS MACHINE CAN PUSH CHECKPOINTS (protocol 35,
        // src/core/checkpoint.js), and why not when it cannot: a Windows
        // runner is given no repository tokens, and a machine that runs
        // sessions without a container needs git of its own. The fleet sends
        // a start with a checkpoint only where this is true.
        // Nothing where it could not be worked out: cannot tell is never no.
        ...(() => {
          const can = checkpointsFact(this.cfg);
          return can.checkpoints === null ? {} : { checkpoints: can.checkpoints, ...(can.checkpointsWhy ? { checkpointsWhy: can.checkpointsWhy } : {}) };
        })(),
        // AND WHAT ITS ADMINS SET FOR THOSE THAT LAND HERE: a line, `""` for
        // nothing set here, NULL WHEN IT CANNOT BE READ, which the fleet
        // reads as cannot tell and places no child here (C-5).
        spawnEngines: spawnEnginesSetting(this.cfg),
        // The engine sign-ins made on this box: how the last attempt for each
        // member and engine ended, and since when it is signed in. Ids, states
        // and times, and nothing an engine said (engine-signin.js, report).
        // Null when the record cannot be read: cannot tell, never nobody.
        engineSignins: this.engineSignins.report(),
        // THE SITES EACH PERSON'S SESSIONS ASKED THEIR PROXY FOR, per person
        // by tag, and whether every proxy here records (egress-seen.js).
        // Null on a box whose sessions go through no proxy. The sidecar sends
        // it only to a coordinator that filters it (protocol 30).
        egressSeen: this.egressSeen.report(),
        // WHAT A PHONE ALLOWED HERE (protocol 31, egress-allowed.js): for
        // everybody, and for each person. Null where no session goes through
        // a proxy, or where the machine's record cannot be read. The sidecar
        // sends it only to a coordinator that filters it.
        egressAllowed: allowedReport(this.cfg),
        // WHETHER SESSIONS HERE MAY REACH THIS MACHINE'S OWN NETWORK (protocol
        // 33): the switch, or null where it cannot be said. Only where
        // sessions go through a proxy, since nothing else keeps them off it;
        // left out elsewhere, so a phone shows no switch that turns nothing.
        ...(proxied(this.cfg) ? { egressLan: lanReport(this.cfg) } : {}),
        // AND WHICH SESSIONS WERE REFUSED A SITE THEIR LIST DOES NOT HOLD,
        // one notice each an hour at most, for the watcher to say to the
        // session's own person. Never in health (sidecar.js factsFrom).
        egressBlocked: this.egressSeen.blocked(),
        // WHAT BECAME OF EACH MESSAGE SENT TO A SESSION HERE (`send`,
        // protocol 34): queued, typed or dropped, with who sent it and how
        // many bytes, and never a word of it (core/messages.js). The watcher
        // reads this list and tells the fleet what is new, which is how a
        // send is in the session's events with its sender.
        messageEvents: this.sessions.messages?.events() ?? [],
        maxSessions: room.limit,
        free: room.free,
        capacity: { ceiling: room.ceiling, bound: room.bound, why: room.why },
        running,
        loginEnabled: this.cfg.loginEnabled,
        auth: { ...this.login.status(), summary: describe(this.login.status()) },
        // WHAT A SESSION WOULD GET, which is not the same question as `auth`
        // above. `auth` reports on the box's home directory; a sandboxed
        // session runs on a COPY taken at volume creation. The two answers
        // came apart in production — "logged in" on a box where every new
        // session came up logged out — so both are published and the client
        // decides which one it is asking about.
        //
        // Never the token, and nothing derived from it: an expiry, whether
        // there is something to renew with, and the account it names. All
        // three are already visible to anyone who can run `claude auth status`
        // on the box.
        credential: this.cfg.sandbox ? credentialSummary(this.cfg) : null,
        // HOW MANY PEOPLE CAN START A SESSION HERE. Zero is the only
        // Claude-shaped fault a HOST can have now that a machine has no
        // account of its own — whose account is missing is a per-session
        // question, answered by name at the point somebody asks.
        // NULL IS CANNOT TELL, and the health frame already treats it that way
        // — sidecar.js reads this as a number or null and both phones render
        // the null as "not reported" rather than as zero.
        //
        // It has to be caught HERE rather than swallowed in list(): a store
        // that refuses used to answer [] and this reported nobody linked, on a
        // box with people linked. Letting it throw instead would take the whole
        // of /api/state with it, which is a worse answer than an honest gap.
        //
        // WHOSE VAULTS GIVE THIS BOX A CLAUDE LOGIN, beside what is linked on
        // it for its own command line: a fleet person's session runs on their
        // vault's and nothing else (podman.js, pickCredentialSource), so a box
        // holding only vault logins counted nobody and was marked degraded.
        // On a vault box the linked ones are left out: nothing there runs on
        // them, the box's own command line included (accounts.js,
        // operatorAccount), so counting them said a session could start on an
        // account no session is given.
        claudeAccounts: (() => {
          try {
            return (vaultBox(this.cfg) ? 0 : new Accounts(this.cfg.stateDir).list().length) + vaultClaudePeople(this.cfg);
          } catch {
            return null;
          }
        })(),
        // ON A RUNNER, what a session with nobody linked runs on. See
        // runnerAuthKind: without it the fleet reads "nobody linked" on every
        // runner as "nothing can start here".
        runnerAuth: (() => {
          try {
            return runnerAuthKind(this.cfg);
          } catch {
            return null;
          }
        })(),
        loginPending: this.login.isPending() ? { url: this.login.pending?.url ?? null } : null,
        // HOW MUCH OF EACH LINKED ACCOUNT'S LIMIT IS USED, as the account's own
        // endpoint last said — one row per linked account, with the reason
        // when there is no answer. Null before the first check and when the
        // check is off. The hub's own publication, for its console and for
        // tests; the fleet reads it per PERSON, on the Claude row of the
        // connections listing, because an account is not a host's fact — see
        // connectionsPayload in commands.js and src/core/usage.js.
        usage: (() => {
          try {
            return this.usage?.() ?? null;
          } catch {
            return null;
          }
        })(),
        // WHAT THIS BOX IS, as far as fleetwright's own files say, published so
        // the sidecar can carry it on the health frame WITHOUT READING THOSE
        // FILES ITSELF. Until this shipped the sidecar opened `labels`,
        // `channel`, `variant` and the house-rules file in fleetwright's state
        // directory directly, which only works while the two services share a
        // user — and the sidecar is the process that holds the coordinator
        // socket, so it is the one that should not be able to read anything it
        // does not need (#270). Every field here is read on the request rather
        // than cached, because each one changes without a restart and the
        // health frame is how a phone learns that it has.
        //
        // Each field is one small read or stat. A caller that could not stand
        // them would be one that cannot stand /api/state at all.
        ...this.#hostFacts(),
        // WHEN AN UPDATE LAST ASKED EVERY SERVICE TO RESTART, or null. The
        // updater leaves a marker in this state directory after a complete new
        // tree is on disk, and the sidecar used to read that file itself —
        // which it cannot since it runs as its own user (#270), so a checkout
        // box's sidecar ran old code until somebody restarted it by hand. Now
        // it reads the time here and compares against its own start. The hub
        // itself needs no such hint: the updater restarts it directly. Caught
        // like claudeAccounts above: a state directory that cannot even be
        // named must not take /api/state down over a hint.
        restartRequestedAt: (() => {
          try {
            return readMarker(this.cfg.stateDir)?.at ?? null;
          } catch {
            return null;
          }
        })(),
        sessions,
        // What has been forgotten but not yet deleted. Additive: an older
        // sidecar or console ignores the field, and a newer one can offer the
        // undo — a bin nobody can see is not a bin, it is a delay.
        bin: this.sessions.binned(),
      });
    }

    // --- what the sidecar used to do to fleetwright's files ------------------
    //
    // Two writes into the state directory that the sidecar made itself, as the
    // same user, and now asks for. Both are token-gated like every other route
    // below the authorisation check: the sidecar holds the hub token already,
    // and neither is anything a caller without it should be able to do.

    // COMMIT-CONFIRM, THE SIDECAR'S HALF. Reaching the coordinator is the
    // box's proof that a release on trial did not sever it from the fleet, and
    // the evidence is a file next to the trial record (src/core/update-confirm.js).
    // Only that half is accepted here: the hub's half is "a session actually
    // started", which this process establishes for itself in src/index.js and
    // which nothing holding the token can attest to over HTTP. A caller that
    // could stamp `hub` from outside could confirm a release that cannot run a
    // session, which is the exact outage the trial exists to catch.
    if (p === '/api/update-evidence' && method === 'POST') {
      const body = await readJson(req);
      if (body.which !== 'coord') {
        return json(res, 400, { ok: false, text: 'only the coordinator half of the evidence is accepted here' });
      }
      const r = noteHealth(this.cfg, 'coord');
      return json(res, 200, { ok: true, ...r });
    }

    // PROVIDER TOKEN RENEWAL, on the sidecar's schedule and with the sidecar's
    // secrets. The refresh tokens are in fleetwright's connections store; the
    // client secrets that make them usable arrive on the coordinator's config
    // frame and live in the sidecar's memory (src/fleet/protocol/config-frame.js
    // says why they are never written down). So the sidecar sends them here
    // for the duration of one call, over the loopback it already sends the hub
    // token over, and fleetwright does the exchange against its own files.
    if (p === '/api/renew-providers' && method === 'POST') {
      const body = await readJson(req);
      const secrets = body.secrets;
      if (!secrets || typeof secrets !== 'object' || Array.isArray(secrets)
        || Object.values(secrets).some((v) => typeof v !== 'string')) {
        return json(res, 400, { ok: false, text: 'secrets must be an object of strings' });
      }
      try {
        const results = await renewProviderTokens(this.cfg, { secrets: /** @type {Record<string,string>} */ (secrets) });
        return json(res, 200, { ok: true, results });
      } catch (e) {
        // The store refusing to open is the one failure the helper does not
        // catch per row. Said rather than thrown: the sidecar is on a timer
        // and a 500 with a reason is what it can log.
        return json(res, 500, { ok: false, text: /** @type {Error} */ (e).message });
      }
    }

    // MACHINES ON THIS BOX: containers running the fleet's own host, which
    // the sidecar asks for because it never touches Podman itself
    // (src/core/machines.js; docs/api-engines.md, "A machine on a box of
    // your own"). Each answers 200 with `ok` and a sentence, so that what
    // Podman said reaches the person who asked and is not flattened into a
    // status. Making one never waits for the image to build: a build is
    // minutes, and the answer says it was started.
    if (p === '/api/machines' && method === 'GET') {
      return json(res, 200, await this.machines.list({ prepare: url.searchParams.get('prepare') === '1' }));
    }
    if (p === '/api/machines' && method === 'POST') {
      const body = await readJson(req);
      const text = (/** @type {unknown} */ v) => (typeof v === 'string' ? v : '');
      return json(res, 200, await this.machines.make({ owner: text(body.owner), ticket: text(body.ticket), coordinator: text(body.coordinator), minutes: typeof body.minutes === 'number' && Number.isFinite(body.minutes) ? body.minutes : null }));
    }
    if (p === '/api/machines/control' && method === 'POST') {
      const body = await readJson(req);
      const text = (/** @type {unknown} */ v) => (typeof v === 'string' ? v : '');
      return json(res, 200, await this.machines.control({ owner: text(body.owner), name: text(body.name), action: text(body.action), minutes: typeof body.minutes === 'number' && Number.isFinite(body.minutes) ? body.minutes : null }));
    }

    // A RUNNER'S CLAUDE LOGIN, from the sidecar that fetched it (src/core/
    // runner-login.js). Sent here rather than written by the sidecar for the
    // reason /api/renew-providers is: this process owns its state directory.
    // The body is the owner, the GitHub account the login was deposited
    // under, and the token or null — null meaning "a runner, and its owner has
    // none here", which is what lets its sessions use the API key.
    if (p === '/api/runner-login' && method === 'POST') {
      const body = await readJson(req);
      const r = saveRunnerLogin(this.cfg, { email: body.email, login: body.login, token: body.token });
      if (r.ok) log.info(`http: runner login: ${r.text}`);
      return json(res, r.ok ? 200 : 400, r);
    }

    // WHAT THIS BOX'S PEOPLE KEPT IN THEIR VAULTS, as the sidecar was just
    // given it: written whole, so a person who removed this box from their
    // phone is forgotten here on the same pass (vault-store.js). From the
    // sidecar because it is the process holding the box's key and the socket;
    // written here because these files are this process's to read.
    if (p === '/api/vault' && method === 'POST') {
      const r = applyVault(this.cfg, await readJson(req));
      if (r.ok) log.info(`http: vault: ${r.text}`);
      // AND THE SESSIONS ALREADY RUNNING on a login that changed, which would
      // otherwise stop when the access token they started with ran out
      // (vault-sessions.js). After the answer, so the sidecar is not held up
      // by a container being run to write a file.
      if (r.ok && r.claudeChanged?.length) {
        const changed = r.claudeChanged;
        setImmediate(() => {
          try {
            refreshVaultSessions(this.cfg, /** @type {any} */ (this.sessions), changed);
          } catch (e) {
            log.warn(`http: vault: could not give running sessions the new Claude login: ${/** @type {Error} */ (e).message}`);
          }
        });
      }
      return json(res, r.ok ? 200 : 400, { ok: r.ok, text: r.text });
    }

    // SOMEBODY REMOVED FROM THE FLEET, whose sessions and sign-ins here are
    // ended in one act (src/core/forget-person.js). From the sidecar, which
    // takes the address from an intent the coordinator sent on its socket and
    // has no other way to name one; done here because the sessions and every
    // store involved are this process's. A route of its own rather than a
    // command, so no surface that types commands can reach it.
    if (p === '/api/forget-person' && method === 'POST') {
      const r = await forgetPerson(this.cfg, this.sessions, (await readJson(req)).email, this.login, this.engineSignins);
      return json(res, r.ok ? 200 : 400, r);
    }

    // AN ENGINE SIGNED IN ON THIS BOX, for one member (docs/engines.md,
    // "Signing in on the machine"). From the sidecar, once it has checked the
    // asker against the list the minter signed, which this process does not
    // hold. A route of its own rather than a command, for the reason above:
    // a command is something every surface that types one can reach, and
    // who may sign a member's engine in is not decided here.
    //
    // 200 whatever the answer: a refusal is an answer, with its own code, and
    // the sidecar passes it on as it is.
    if (p === '/api/engine-signin' && method === 'POST') {
      return json(res, 200, await this.engineSignins.ask(await readJson(req)));
    }

    // WHO THE VAULT LISTS AS A MEMBER NOW, so that a member who has left the
    // list stops being reported as signed in here and its engine home goes
    // (engine-signin.js, keepMembers). From the sidecar, which holds the
    // list the minter signed and checks it; this process holds neither the
    // list nor the key it is checked with, so it is told the ids and nothing
    // else. A route of its own for the reason the two above have one. 200
    // whatever the answer, which says what went and what could not.
    if (p === '/api/engine-members' && method === 'POST') {
      return json(res, 200, await this.engineSignins.keepMembers((await readJson(req))?.members));
    }

    // A SESSION ASKING THE FLEET (docs/session-trees.md), collected by the
    // sidecar, which is the process holding the fleet's socket. The session
    // asked on its own hook socket (hook-socket.js, FleetAsks); this is where
    // the sidecar takes what is waiting, waiting up to `wait` ms for
    // something to be, and where it hands each answer back. On the loopback
    // the sidecar already holds a token for, so neither process opens a port.
    //
    // THE SIDECAR'S AND NOBODY ELSE'S. An ask can start a session, and
    // whoever collects it decides what the session is told: the operator's
    // token opens the web page, so a page any browser on this box opens could
    // otherwise drain a session's ask with the cookie (security review). So
    // the sidecar's own token, a bearer and never a cookie (#principal), and
    // a collection that carries what only a browser sends is refused.
    if (p === '/api/session-asks' && !this.sessions.fleetAsks) return json(res, 404, { ok: false, text: 'This hub takes no asks from its sessions.' });
    if (p === '/api/session-asks' && (principal !== 'sidecar' || req.headers['sec-fetch-site'] !== undefined || req.headers.origin !== undefined)) {
      return json(res, 403, { ok: false, text: 'A session’s asks are collected by this box’s sidecar, with its own token, and by nothing else.' });
    }
    if (p === '/api/session-asks' && method === 'GET') {
      const wait = Number(url.searchParams.get('wait') ?? 0);
      const asks = await this.sessions.fleetAsks.collect(Number.isFinite(wait) ? wait : 0);
      return json(res, 200, { ok: true, asks });
    }
    if (p === '/api/session-asks' && method === 'POST') {
      const body = await readJson(req);
      const taken = typeof body.id === 'string' && this.sessions.fleetAsks.answer(body.id, body.answer);
      return json(res, 200, { ok: taken });
    }

    // One command endpoint rather than a REST verb per action: the web UI and
    // the chat adapters then genuinely share a code path, so a command can
    // never work in one surface and be missing from the other.
    if (p === '/api/command' && method === 'POST') {
      const body = await readJson(req);
      const line = String(body.command || '');

      // Prose travels beside the command, never inside it. Everything in `line`
      // gets split on whitespace, so a title with spaces would arrive as
      // arguments — and a title containing something that looks like a flag
      // would arrive as a flag. Same reasoning as the ordinal in `answer`.
      //
      // Validated with the same cleanText the fleet protocol uses. Two doors
      // into one store must not disagree about what is acceptable, and this
      // door is reachable by anything holding the hub token, not only by the
      // sidecar that already validated.
      /** @type {Record<string, string>} */
      const meta = {};
      /** @type {Array<['title'|'brief'|'memberName'|'memberRole', number]>} */
      const FIELDS = [
        ['title', TITLE_MAX],
        ['brief', BRIEF_MAX],
        // A member's name and role, as the coordinator's record has them.
        ['memberName', 80],
        ['memberRole', 60],
      ];
      for (const [field, max] of FIELDS) {
        if (body[field] === undefined || body[field] === null) continue;
        const r = cleanText(body[field], { max, label: field });
        if (!r.ok) return json(res, 400, { ok: false, text: r.error });
        meta[field] = r.value;
      }

      // THE TASK, v7: a session's first message, from whoever starts it. Not
      // through cleanText, for the reason `content` is not — a task is often
      // several lines, and joining them changes what was asked. Bounded like
      // a profile file and refused with a NUL, which would make what was
      // checked and what is typed into the session two different strings.
      if (body.task !== undefined && body.task !== null) {
        if (typeof body.task !== 'string') return json(res, 400, { ok: false, text: 'task must be text' });
        if (Buffer.byteLength(body.task) > TASK_MAX) return json(res, 400, { ok: false, text: `task is longer than ${TASK_MAX} bytes` });
        if (body.task.includes('\0')) return json(res, 400, { ok: false, text: 'task contains a null byte' });
        if (body.task.trim()) meta.task = body.task;
      }

      // A MESSAGE FOR A RUNNING SESSION (`send`, protocol 34): the words that
      // will be TYPED INTO ITS PROMPT, beside the line for the reason a task
      // is and one more. Anything in `line` is split on spaces, so words there
      // could become a second flag; and the line is what every surface logs,
      // where a message has no business being. Held here to the same one
      // check the protocol ran (core/text.js messageProblem): this door is
      // reachable by anything holding the hub's token, and a message that
      // only its usual caller validated is validated only until there are
      // two. Bounded in bytes, as the terminal will receive it.
      if (body.message !== undefined && body.message !== null) {
        if (typeof body.message !== 'string') return json(res, 400, { ok: false, text: 'message must be text' });
        if (Buffer.byteLength(body.message) > MESSAGE_MAX) return json(res, 400, { ok: false, text: `message is longer than ${MESSAGE_MAX} bytes` });
        if (body.message.includes('\0')) return json(res, 400, { ok: false, text: 'message contains a null byte' });
        const problem = messageProblem(body.message);
        if (problem) return json(res, 400, { ok: false, text: problem });
        meta.message = body.message;
      }

      // WHICH TASK PROFILE, which is a NAME rather than prose and so does not
      // go through cleanText — that collapses whitespace and strips control
      // characters, which would silently turn a wrong name into a different
      // wrong name. A name is exactly right or it is refused.
      //
      // It is accepted as a field as well as on the command line so that the
      // web UI and the fleet do not have to spell it differently. Its content
      // is a file on this box; words of the caller's own come as `task`, above.
      if (body.profile !== undefined && body.profile !== null) {
        if (typeof body.profile !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(body.profile)) {
          return json(res, 400, { ok: false, text: 'profile must be a plain name — letters, digits, dash, underscore' });
        }
        meta.profile = body.profile;
      }

      // FILE CONTENT, WHICH DOES NOT GO THROUGH cleanText. That collapses runs
      // of whitespace and strips control characters — right for a title and
      // catastrophic for a file, which would come back reindented and with its
      // blank lines joined, reported as written. Bounded and otherwise
      // untouched, the same rule the protocol's `raw` type states.
      if (body.content !== undefined && body.content !== null) {
        if (typeof body.content !== 'string') {
          return json(res, 400, { ok: false, text: 'content must be text' });
        }
        if (Buffer.byteLength(body.content) > MAX_WRITE_BYTES) {
          return json(res, 400, { ok: false, text: 'content is larger than this will write' });
        }
        if (body.content.includes('\0')) {
          return json(res, 400, { ok: false, text: 'content contains a null byte' });
        }
        meta.content = body.content;
      }

      // WHAT A DISPATCH NEEDS AND THE COMMAND LINE MUST NOT CARRY.
      //
      // Three values, and each is here rather than in `line` for its own
      // reason. The TICKET is a credential: on the command line it would be in
      // the journal of every surface that logs one, which is the whole argument
      // src/core/redact.js is built around, and beside the command it is in
      // none of them. The REPOSITORY and the COORDINATOR are not secrets and
      // are still not arguments — they are context this box was given (one on
      // the coordinator's config frame, one from its own configuration), not
      // something the caller typed, and mixing the two on one line is how a
      // caller ends up able to supply either.
      //
      // Each is charset-checked here rather than trusted from the sidecar.
      // This endpoint is reachable by anything holding the hub token, so a
      // value that is only validated by its usual caller is validated only
      // until there are two.
      for (const [field, re] of /** @type {Array<[string, RegExp]>} */ ([
        // `fwt_<id>_<secret>`, and bounded well above it.
        ['ticket', /^[A-Za-z0-9_-]{1,128}$/],
        ['runnerRepo', /^[A-Za-z0-9._-]{1,80}\/[A-Za-z0-9._-]{1,80}$/],
        // An origin, not a URL with a path: this becomes a workflow input that
        // tells a machine which fleet to join.
        ['coordinator', /^https?:\/\/[A-Za-z0-9._-]{1,253}(:\d{1,5})?$/],
        // WHAT THE SIDECAR ALREADY KNOWS THIS BOX IS LABELLED, comma-joined.
        // fleetwright can derive the auto labels itself — it owns the config they
        // come from — but FLEETWRIGHT_LABELS is in the SIDECAR's env file and
        // nothing here can read it. Without this, `/labels -arm64` would say
        // "this box does not have that" about a label the app is displaying.
        //
        // Context and not an argument, by the same rule as the two above: it is
        // something this box was given rather than something a caller typed.
        // Charset-checked here rather than trusted from its usual caller,
        // because a value validated only by its usual caller is validated only
        // until there are two.
        ['hostLabels', /^[A-Za-z0-9][A-Za-z0-9_.,-]{0,1023}$/],
        // THE NAME THIS BOX HAS IN THE FLEET, which the sidecar says with a
        // reboot (commands.js, /reboot): the name the phone confirms with,
        // held where only the sidecar can read it. It only adds a second name
        // the box answers to, beside the kernel's, for a caller holding a
        // token that can already run /reboot.
        ['fleetName', /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/],
        // AS A MEMBER (docs/members.md): which member a session runs as, and
        // who asked for it, for the record. Who it runs as is `actor`, which
        // the sidecar set after checking the asker against the minter's list.
        ['member', /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/],
        ['startedBy', /^fleet:[A-Za-z0-9._+-]{1,64}@[A-Za-z0-9.-]{1,63}$/],
        // ON A TASK (docs/tasks.md): which task of the fleet's a session is
        // work on and the branch it was told, for the record. The sidecar
        // set both from a start its asker signed.
        ['taskId', /^t[1-9][0-9]{0,8}$/],
        ['taskBranch', /^task\/t[1-9][0-9]{0,8}(?:-[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?)?$/],
        // AND THE REPOSITORY THE TASK IS IN, when it names one: what a
        // session's checkpoints are pinned to from the start, so the first
        // checkout it makes is not what decides where they go (checkpoint.js).
        ['taskRepo', /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/],
        // THE MEMBER'S ENGINES, in order (docs/engines.md), as the one line a
        // start carries. Read into a list, and each choice checked, where it
        // is used (commands.js).
        ['memberEngines', ENGINES_PARAM_RE],
        // IN A TREE (docs/session-trees.md): which one, and the session that
        // started this one, as the sidecar checked them against what the
        // person signed. The record keeps them, and a session's ask to the
        // fleet is judged by them.
        ['tree', TREE_ID_RE],
        ['treeParent', TREE_PARENT_RE],
        // WHICH SEND A MESSAGE IS (`send`, protocol 34): the intent's own id,
        // as the protocol shapes one. It is what a retried send is recognised
        // by, so the same message is answered and never typed twice, and what
        // its events are numbered by.
        ['messageId', /^[A-Za-z0-9._:-]{8,128}$/],
      ])) {
        if (body[field] === undefined || body[field] === null) continue;
        if (typeof body[field] !== 'string' || !re.test(body[field])) {
          // The value is not quoted back — one of these is a credential, and a
          // refusal travels to a log like every other one.
          return json(res, 400, { ok: false, text: `${field} is not in the form this accepts` });
        }
        meta[field] = body[field];
      }

      // AND HOW DEEP, a number, from one to the deepest a tree goes.
      if (body.treeDepth !== undefined && body.treeDepth !== null) {
        const depth = Number.isSafeInteger(body.treeDepth) ? Number(body.treeDepth) : 0;
        if (depth < 1 || depth > SPAWN_MAX_DEPTH) {
          return json(res, 400, { ok: false, text: 'treeDepth is not in the form this accepts' });
        }
        /** @type {any} */ (meta).treeDepth = body.treeDepth;
      }
      // THE SIDECAR'S TO SAY, from a start it checked against what the person
      // signed (sidecar.js #treeStart), and nobody else's: a session in a
      // tree may ask the fleet for more, so the operator's token, which a
      // browser on this box can carry, does not put one there.
      if ((meta.tree !== undefined || meta.treeDepth !== undefined || meta.treeParent !== undefined) && principal !== 'sidecar') {
        return json(res, 403, { ok: false, text: 'A session’s place in a tree is set by the fleet, through this box’s sidecar, and by nothing else.' });
      }
      if ((meta.treeDepth !== undefined || meta.treeParent !== undefined) && meta.tree === undefined) {
        return json(res, 400, { ok: false, text: 'a session’s place in a tree comes with the tree' });
      }

      // WHO ASKED, when the caller can say.
      //
      // This used to be the literal 'web' for every HTTP caller, so every
      // session recorded "web" as its creator no matter who started it — the
      // coordinator had verified an email, the sidecar was holding it, and the
      // record one hop away could not have it.
      //
      // BE PRECISE ABOUT WHAT THIS IS WORTH. fleetwright does not verify the
      // actor and cannot: it has one token, and whoever holds that token can
      // already run any command as anyone. So this records what an
      // ALREADY-TRUSTED caller says, and it is exactly as trustworthy as the
      // hub token — no more. The verification happens at the coordinator,
      // which checks an OIDC identity before it ever gets here.
      //
      // That is still strictly better than 'web': a value that is sometimes
      // right beats one that is never informative. It is not an audit trail,
      // and docs/accounts.md says so where somebody might rely on it.
      //
      // TWO THINGS THIS MUST NOT DO, both learned from the same audit.
      //
      // The limit is 134, not 120: the protocol accepts an actor of 128
      // characters (ACTOR_RE) and the sidecar prepends `fleet:` before posting
      // it here. At 120 a verified member whose address ran long failed this
      // test — and fell through to `web`, which is not "unknown", it is THE
      // BOX. That member's credential would then be written to the shared row
      // every session on the machine reads, and they could finish a login the
      // operator had started. An identity check that degrades into a DIFFERENT
      // valid identity is worse than one that fails.
      //
      // So a supplied-but-malformed actor is now a REFUSAL rather than a
      // substitution. `web` remains the answer only when nobody claimed to be
      // anybody, which is the honest meaning of it.
      const claimed = typeof body.actor === 'string' ? body.actor.trim() : '';
      if (claimed && !/^[A-Za-z0-9._:@+-]{1,134}$/.test(claimed)) {
        return json(res, 400, { ok: false, text: 'actor is not a well-formed identity' });
      }
      const actor = claimed || 'web';

      // FROM THE FLEET OR FROM THIS BOX, which decides whether the operator's
      // FLEETWRIGHT_SKIP_PERMISSIONS off binds a start (commands.js
      // permissionCeiling). The sidecar's token says so on its own; the
      // sidecar also says so in a field, for a box where it still holds the
      // operator's token. A field that only ever takes something away needs
      // no more trust than the token it arrives with, so it is accepted from
      // either — and anything but the one word is refused, not ignored.
      if (body.via !== undefined && body.via !== null && body.via !== 'fleet') {
        return json(res, 400, { ok: false, text: 'via is not in the form this accepts' });
      }
      const via = principal === 'sidecar' || body.via === 'fleet' ? 'fleet' : undefined;

      // THE SIDECAR'S TOKEN RUNS THE SIDECAR'S COMMANDS. Judged on the same
      // canonical word dispatch will run, so an alias is not a way round, and
      // on the sub-form for the two words that cover both a person's action
      // and the box's. The operator's token is not gated: it never was.
      if (principal === 'sidecar') {
        const { name, args } = parse(line);
        const gate = sidecarMayRun({ canonical: canonicalCommand(name), args });
        if (!gate.ok) {
          log.warn(`http: ${clientLabel(req)} (sidecar token) refused: ${redactCommandLine(line).slice(0, 120)} — ${gate.why}`);
          return json(res, 403, { ok: false, text: gate.why });
        }
      }

      // Redact BEFORE truncating: slicing a secret to 120 characters logs a
      // shorter secret, not a safer one.
      log.info(`http: ${clientLabel(req)}${principal === 'sidecar' ? ' (sidecar)' : ''} → ${redactCommandLine(line).slice(0, 120)}`);
      const reply = await dispatch(
        // Split back into a list here, so a command reads labels and never a
        // string it has to remember to parse.
        { sessions: this.sessions, login: this.login, cfg: this.cfg, actor, usage: this.usage, ...meta, ...(via ? { via } : {}),
          ...(meta.hostLabels ? { hostLabels: String(meta.hostLabels).split(',').filter(Boolean) } : {}) },
        line,
      );
      return json(res, 200, reply);
    }

    if (p === '/api/peek' && method === 'GET') {
      const name = url.searchParams.get('name') || '';
      const text = this.sessions.peek(name, 60);
      if (text === null) {
        // NAMES THE WAY BACK. `peek` is documented as "how you find out
        // whether work is done" and answers "not running" on every session a
        // returning user has — which is all of them, and the only ones whose
        // output they want. Resuming restores the pane and the transcript.
        const known = this.sessions.list().some((s) => s.name === name);
        return json(res, 404, {
          error: 'not running',
          text: known
            ? `"${name}" is not running, so there is no live pane to read. Resume it to bring the transcript ` +
              'back — that is usually where the output you are looking for is.'
            : `No session called "${name}".`,
        });
      }
      return json(res, 200, { name, text });
    }

    // Said in this product's voice, because the console's own fetches never
    // land here and a person who did is reading it as prose.
    return json(res, 404, {
      error: 'not found',
      text: 'There is nothing at this address, which is a fact about the address and not about the fleet.',
    });
  }

  /**
   * The facts about this box that ride on the health frame and are read from
   * fleetwright's own files: labels, release channel, sandbox variant, house
   * rules. See the call in /api/state for why they are published at all.
   *
   * NULL IS CANNOT TELL, in every field. A reader that throws (an unreadable
   * state directory, a rules file that is a directory) leaves a null, not a
   * default: a health frame saying "stable" or "no rules" about a box it could
   * not read is the C-5 failure this repository argues about most, and the
   * apps already render null as "not reported". Caught per field rather than
   * around the whole object so one bad file does not blank the others.
   *
   * @returns {{ labels: { auto: string[], set: string[] }|null, channel: 'stable'|'rolling'|null, channelPinned: boolean|null, sandbox: { variant: string, image: string, pinned: boolean }|null, sandboxed: boolean, sandboxedWhy: UncontainedWhy|null, sandboxedAlso: UncontainedWhy[], houseRules: number|null, permissions: 'asks'|'bypassed', platform: ReturnType<typeof platformFacts>, egress: 'allowlist'|'observe'|'open'|'none', egressSource: 'env'|'admins'|'default'|null, egressWhy: 'docker'|'args'|null }}
   */
  #hostFacts() {
    const cfg = this.cfg;
    const why = uncontained(cfg);
    /** @template T @param {() => T} read @returns {T|null} */
    const tell = (read) => {
      try {
        return read();
      } catch {
        return null;
      }
    };
    return {
      // Both sources fleetwright owns. The third — FLEETWRIGHT_LABELS — is in
      // the sidecar's env file, and the sidecar adds it before sending.
      labels: tell(() => ({ auto: autoLabels(cfg), set: readLabels(cfg) })),
      channel: tell(() => readChannel(cfg)),
      channelPinned: tell(() => channelPinnedByEnv(cfg)),
      sandbox: cfg.sandbox
        ? tell(() => ({ variant: readVariant(cfg), image: sessionImage(cfg), pinned: sandboxPinnedByEnv(cfg) }))
        : null,
      // WHETHER A SESSION HERE IS CONTAINED, which `sandbox` above does not
      // say: it is null for a box that could not read its variant too, and a
      // sidecar from before #681 sent one whether or not the box used it. The
      // coordinator lets a member's session onto a box they do not administer
      // only on `true`, because without containment a session holds what this
      // account holds: every person's credentials here and the loopback token
      // (docs/security.md G8). So `true` is said only when it is so, and
      // uncontained(), above the class, is the list of what makes it not
      // so. Read from configuration that cannot fail, so it is a boolean and
      // never null.
      sandboxed: why.length === 0,
      // AND WHY NOT, beside a `false`: the way on is a different setting for
      // each, and a refusal that names the wrong one sent the operator of a
      // root-run box to turn on a sandbox that was already on. The first
      // reason, so a coordinator or phone that reads one still has the one
      // to fix first, and null beside `true`. Additive: a coordinator from
      // before it reads `false` alone, and a newer one reads a box without
      // it as `off` (scheduler.js NOT_CONTAINED).
      sandboxedWhy: why[0] ?? null,
      // AND EVERY OTHER, in order, because when a box has two no one fix
      // opens it. Empty when there is one reason or none.
      sandboxedAlso: why.slice(1),
      // How many characters of house rules every session here is given, 0 when
      // the file exists and is refused (too big, not a file), null when there
      // is none — the shape the sidecar always sent, moved here unchanged.
      houseRules: tell(() => {
        const rules = readHouseRules(cfg);
        if (!rules) return null;
        return rules.ok ? rules.chars : 0;
      }),
      // WHAT A SESSION STARTED WITH NO MODE DOES HERE: `asks` before each
      // tool, or runs with permissions `bypassed` (FLEETWRIGHT_SKIP_PERMISSIONS,
      // on unless the operator turned it off). A phone labels its "Box default"
      // choice from this, and offers "Permissions bypassed" only on a box that
      // says `bypassed`, because on one that says `asks` a start from the fleet
      // asking for it is refused (commands.js permissionCeiling). Read from
      // configuration that cannot fail, so it is never null here; a hub too
      // old to send it is the sidecar's null, which is cannot tell.
      permissions: cfg.skipPermissions ? 'bypassed' : 'asks',
      // WHAT THIS OPERATING SYSTEM LETS THE FLEET DO HERE, and whether an
      // update can restart itself and be put back (src/core/platform.js).
      // The phones draw a Mac's sandbox, upgrades and reboot rows from it,
      // and "Restart to apply" and "puts it back on its own" only where it
      // says so. Read from the environment and two stats, so never null.
      // And whether it can run microVMs, as it measured from inside
      // (src/core/kvm.js, v32): absent until the first measurement answers.
      platform: { ...platformFacts(cfg), ...kvmNow() },
      // WHAT THIS BOX'S SESSIONS CAN REACH ON THE INTERNET (docs/egress.md):
      // `allowlist`, `observe`, `open`, or `none` where there is no container to limit
      // (egress.js egressFact). From configuration that cannot fail, so never
      // null here; a hub too old to say is the sidecar's null, which every
      // phone says as Unknown and never as open.
      egress: egressFact(cfg),
      // Where that came from (`env` or the release's `default`), and why it is
      // open when nobody chose open (`docker`, or FLEETWRIGHT_SANDBOX_ARGS that
      // route around a limit and were let through: config.js resolveEgress).
      // Null beside `none`, which no setting decided: there is no container
      // for one to apply to.
      egressSource: egressFact(cfg) === 'none' ? null : (cfg.sandboxEgressSource ?? null),
      egressWhy: egressFact(cfg) === 'open' ? (cfg.sandboxEgressWhy ?? null) : null,
    };
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {URL} url
   */
  #authorised(req, url) {
    return this.#principal(req, url) !== null;
  }

  /**
   * Who a request is, by the token it carried: the operator, the sidecar, or
   * nobody.
   *
   * FAILS CLOSED. There used to be an early `return true` here for the case
   * where no token was configured, justified by the listener being on
   * loopback — which conflated "somebody has a shell on this box" with
   * "somebody has THIS SERVICE'S shell". Those differ by every other account
   * on the machine, and the endpoint now writes credentials.
   *
   * A missing token is now a refusal rather than a pass: if generation failed
   * there is no way to tell the sidecar from anything else, and answering
   * everybody is the wrong side of that to err on.
   *
   * THE OPERATOR IS CHECKED FIRST AND WINS. A sidecar token equal to the
   * operator's — the state every box was in before the second token existed,
   * and every same-user box whose sidecar fell back to `api-token` — is the
   * operator, ungated, exactly as before. The narrowing applies only where the
   * two tokens differ, which is where the installer put them.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {URL} url
   * @returns {'operator'|'sidecar'|null}
   */
  #principal(req, url) {
    if (!this.token) return null;

    const header = req.headers.authorization || '';
    const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
    // Or the cookie's name from before the rename, so a browser that signed in
    // then is not signed out by an update.
    const cookie = readCookie(req.headers.cookie || '', 'fleetwright_token') || readCookie(req.headers.cookie || '', 'agent_hub_token');
    const query = url.searchParams.get('token') || '';
    const offered = [bearer, cookie, query].filter(Boolean);

    if (offered.some((v) => safeEqual(v, this.token))) return 'operator';
    // The sidecar's token travels as a bearer and nothing else: it is a
    // service's credential, and a cookie or a query string is a browser's.
    if (this.sidecarToken && bearer && safeEqual(bearer, this.sidecarToken)) return 'sidecar';
    return null;
  }
}

// --- helpers ---------------------------------------------------------------

/**
 * Constant-time compare, length-safe.
 * @param {unknown} a @param {unknown} b
 */
function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/** @param {import('node:http').IncomingMessage} req */
function isLoopback(req) {
  const addr = req.socket.remoteAddress || '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

/** @param {import('node:http').IncomingMessage} req */
function clientLabel(req) {
  return req.socket.remoteAddress || 'unknown';
}

// --- the page a browser gets instead of the UI -------------------------------
//
// THE ONE SCREEN THAT WAS NOT IN THE DESIGN SYSTEM. This page used to be a
// string of inline styles — `system-ui`, `34rem`, `4rem`, one colour nowhere
// and therefore whatever the browser's default was — while the stylesheet
// next door defined a type scale, six steps of space, five radii and two
// palettes. It is the first thing a person sees on a box they have just
// stood up, and it looked like a different product from the one they were
// about to open.
//
// WHERE THE NUMBERS COME FROM, which is the decision worth recording. There
// were two ways to give this page the design system and only one of them
// survives contact with `test/design-parity.test.js`:
//
//   Write the literals here.   Rejected. A colour written twice is a colour
//                              that drifts, and the whole reason that test
//                              reads three files is that three copies of
//                              `#3866D6` did exactly this. A fourth copy on
//                              the least-visited screen in the product is the
//                              copy nobody would notice going stale.
//
//   Grow parity a 4th surface. Rejected too, for the opposite reason. That
//                              test asserts a surface declares EVERY token in
//                              the table, both themes — twenty colours and
//                              twenty-one numbers. This page uses a third of
//                              them, so passing would mean shipping tokens no
//                              rule here references, on an unauthenticated
//                              path, forever.
//
// So it does neither: it READS the palette out of `console.css` at startup and
// keeps only the tokens its own rules use. One place a web colour is written,
// no fourth copy to keep in step, and `test/gate-page.test.js` holds the half
// that is left — that every `var(--…)` below is a token the stylesheet really
// declares, and that this file writes no colour of its own.
//
// The light overrides are read from the `prefers-color-scheme` block rather
// than the `[data-theme]` one because this page has no theme switch to honour.
// design-tokens.test.js already holds those two blocks identical, so which one
// is read is not a choice about which values arrive.

/** Every token the rules below reference. Kept in step by test/gate-page.test.js. */
const GATE_TOKENS = [
  '--font', '--mono',
  '--t-greeting', '--t-body', '--t-body-small', '--t-label',
  '--ls-greeting',
  '--s-page', '--s-group', '--s-group-tight', '--s-inside', '--s-inside-tight', '--s-hair',
  '--r-card', '--r-row', '--r-chip',
  '--bg', '--card', '--inner', '--ink', '--ink-dim', '--accent', '--bad',
  '--ring', '--highlight', '--shadow-drop', '--card-shadow',
];

/**
 * The body of `<opener> … { … }`, brace-matched.
 *
 * Deliberately small, and it can be: `console.css` has no nested rules and is
 * written to be read this way — test/design-tokens.test.js and
 * test/design-parity.test.js both already parse it with the same few lines.
 *
 * @param {string} css @param {string} opener
 */
function cssBlock(css, opener) {
  const at = css.indexOf(opener);
  if (at < 0) throw new Error(`console.css no longer has ${opener}`);
  const open = css.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}' && (depth -= 1) === 0) return css.slice(open + 1, i);
  }
  throw new Error(`console.css never closes ${opener}`);
}

/**
 * `--name: value` pairs from a rule body, commentary removed so a note about a
 * token is never read as one.
 *
 * @param {string} body
 */
function cssDeclarations(body) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [, name, value] of body.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    out[name] = value.trim().replace(/\s+/g, ' ');
  }
  return out;
}

/**
 * The design system's palette and scale, narrowed to what this page uses.
 *
 * @param {string[]} names
 * @returns {string} a stylesheet fragment: the base palette, then the light one
 */
function borrowedPalette(names) {
  const css = readFileSync(resource('src', 'web', 'console', 'console.css'), 'utf8');
  const dark = cssDeclarations(cssBlock(css, ':root {'));
  const light = cssDeclarations(cssBlock(css, ":root:not([data-theme='dark']) {"));

  const emit = (/** @type {Record<string, string>} */ from) =>
    names.filter((n) => from[n]).map((n) => `${n}:${from[n]}`).join(';');

  const missing = names.filter((n) => !dark[n]);
  if (missing.length) throw new Error(`console.css no longer declares ${missing.join(', ')}`);

  return `:root{color-scheme:dark light;${emit(dark)}}`
    + `@media (prefers-color-scheme:light){:root{${emit(light)}}}`;
}

/**
 * Did this request carry a credential at all?
 *
 * Not "was it valid" — #authorised has already said no. This separates the
 * person who has not been given a token yet from the one whose token, cookie
 * or header is wrong, because those two need different sentences and only one
 * of them is helped by being told how tokens work.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {URL} url
 */
function presentedCredential(req, url) {
  return url.searchParams.has('token')
    || Boolean(req.headers.authorization)
    || Boolean(readCookie(String(req.headers.cookie || ''), 'fleetwright_token'))
    || Boolean(readCookie(String(req.headers.cookie || ''), 'agent_hub_token'));
}

/**
 * The whole page, as one response.
 *
 * ONE RESPONSE IS A CONSTRAINT, NOT A SHORTCUT. Every byte a browser would
 * have to come back for — a stylesheet, a font, a script — would be a second
 * request on a path that has no token, so the CSS is inlined and there is no
 * script at all. Which also means the form has to work without one: it is a
 * plain GET to `/`, whose `token` parameter this same route reads and turns
 * into a cookie. Nothing here is a control that does not do anything.
 *
 * @param {boolean} refused  a credential came with the request and was wrong
 */
function gatePage(refused) {
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>fleetwright — a token is required</title>
<style>
${borrowedPalette(GATE_TOKENS)}
*{box-sizing:border-box}
body{
  margin:0;
  /* The page centres its one card rather than sitting under the top edge:
   * there is exactly one thing to do here and no second screen to scroll to.
   * Centred by margin:auto on the card and not by align-items, which
   * clips the top of a flex child taller than its line — which this card
   * becomes at 200% zoom on a short screen. */
  min-height:100dvh;
  display:flex;
  padding:var(--s-page);
  background:var(--bg);
  color:var(--ink);
  font-family:var(--font);
  font-size:var(--t-body);
  line-height:1.5;
  -webkit-text-size-adjust:100%;
}
.gate{
  margin:auto;
  width:100%;
  /* Wide enough for the two code spans below to sit on one line on a laptop,
   * and it is a max rather than a width, so the phone gets the whole column. */
  max-width:34rem;
  background:var(--card);
  border-radius:var(--r-card);
  box-shadow:var(--card-shadow);
  padding:var(--s-group);
}
${refused ? `.gate{box-shadow:inset 0 1px 0 var(--highlight),var(--shadow-drop),0 0 0 1px color-mix(in srgb,var(--bad) 55%,transparent)}\n` : ''}\
h1{
  margin:0;
  font-size:var(--t-greeting);
  font-weight:600;
  letter-spacing:var(--ls-greeting);
}
.lede{margin:var(--s-inside) 0 0;color:var(--ink-dim)}
/* Refused states are a word and a glyph first. The glyph is the x the
 * session vocabulary already uses for broken, in the mono face, so the tone
 * agrees with something that is readable without it. */
.refused{
  display:flex;
  align-items:baseline;
  gap:var(--s-inside-tight);
  margin:var(--s-inside) 0 0;
  color:var(--bad);
  font-size:var(--t-body-small);
}
.refused .glyph{font-family:var(--mono);font-weight:700}
form{
  display:flex;
  flex-wrap:wrap;
  gap:var(--s-inside-tight);
  margin:var(--s-group) 0 0;
}
label{
  flex:1 0 100%;
  color:var(--ink-dim);
  font-size:var(--t-label);
}
input{
  /* min-width:0 so the field may shrink below its intrinsic size instead of
   * pushing the button off a 390px screen. */
  flex:1 1 12rem;
  min-width:0;
  min-height:44px;
  padding:0 var(--s-inside);
  background:var(--inner);
  color:var(--ink);
  border:0;
  border-radius:var(--r-row);
  /* A HEAVIER EDGE THAN THE SYSTEM'S HAIRLINE, and the only place on this page
   * that departs from it. An empty field carries no text of its own, so its
   * boundary is the entire signal that it is there and can be typed into, and
   * --ring is a 7%-white hairline that does not come near the 3:1 WCAG
   * 1.4.11 asks of a control's edge. --ink-dim does: 5.9:1 on the card in
   * dark, 6.0:1 in light. The button keeps the hairline, because it has a
   * label doing that job. */
  box-shadow:0 0 0 1px var(--ink-dim);
  font:inherit;
  font-family:var(--mono);
}
button{
  /* 44px, and it wraps under the field rather than shrinking, because this is
   * opened on a phone at least as often as on a laptop. */
  flex:0 1 auto;
  min-height:44px;
  padding:0 var(--s-group-tight);
  background:var(--inner);
  color:var(--ink);
  border:0;
  border-radius:var(--r-row);
  box-shadow:0 0 0 1px var(--ring);
  font:inherit;
  font-size:var(--t-body-small);
  cursor:pointer;
}
/* MOTION 1: hover and state only, and nothing transitions into it. */
input:hover,button:hover{box-shadow:0 0 0 1px var(--accent)}
input:focus-visible,button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.note{margin:var(--s-group-tight) 0 0;color:var(--ink-dim);font-size:var(--t-body-small)}
code{
  font-family:var(--mono);
  font-size:var(--t-label);
  background:var(--inner);
  border-radius:var(--r-chip);
  padding:0 var(--s-hair);
  /* A long token or header name breaks inside the span instead of pushing the
   * card wider than the screen. */
  overflow-wrap:anywhere;
}
/* Forced-colours mode paints no box-shadow, and a card separated only by one
 * is then not separated at all — the same rule, and the same reason, as the
 * bottom of console.css. */
@media (forced-colors:active){
  .gate,input,button{border:1px solid}
}
</style>
<main class="gate">
  <h1>fleetwright</h1>
  <p class="lede">This is a host in a fleet, and it has no sign-in — one token opens everything it serves.</p>
${refused ? '  <p class="refused"><span class="glyph" aria-hidden="true">x</span> <span>The token this browser sent was not accepted.</span></p>\n' : ''}\
  <form method="get" action="/">
    <label for="token">Token</label>
    <input id="token" name="token" type="password" required autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false">
    <button type="submit">Remember this token</button>
  </form>
  <p class="note">Sending it here is the same as appending <code>?token=…</code> to this address once — the answer sets a cookie, so it is not in every link afterwards. A program should send an <code>Authorization: Bearer …</code> header instead and carry no cookie at all.</p>
</main>
`;
}

/** @param {string} header @param {string} name */
function readCookie(header, name) {
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return '';
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 */
function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

/** Sent by a browser on another page's behalf. @param {import('node:http').IncomingMessage} req */
function fromABrowser(req) {
  return Boolean(req.headers.origin || req.headers['sec-fetch-site']);
}

/** Said by the browser to come from another origin. @param {import('node:http').IncomingMessage} req */
function crossSite(req) {
  const site = String(req.headers['sec-fetch-site'] || '');
  return Boolean(site) && site !== 'same-origin' && site !== 'none';
}

/** @param {import('node:http').IncomingMessage} req */
function isJson(req) {
  return /^application\/json\b/i.test(String(req.headers['content-type'] || ''));
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<Record<string, unknown>>}
 */
function readJson(req) {
  return new Promise((resolve) => {
    let body = '';
    let bytes = 0;
    req.on('data', (c) => {
      body += c;
      // A request body here is a command line or a uuid. Anything approaching a
      // megabyte is either a bug or an attempt to exhaust memory. Counted in
      // BYTES off the chunk, not characters off the string: `body.length` is
      // UTF-16 units, so a body of four-byte characters was a quarter the size
      // it looked before the cap fired.
      bytes += c.length;
      if (bytes > 1_000_000) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(body || '{}'));
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

/**
 * The shared credential a sandboxed session inherits, described without
 * quoting any of it.
 *
 * The SHARED one specifically: this endpoint has no actor, so it cannot answer
 * "whose". `/verify claude` does that, because it runs as somebody. What this
 * answers is the question a fleet dashboard asks — is this box in a state
 * where starting a session is worth doing — and the shared credential is what
 * makes that true or false for everyone who has not linked their own.
 *
 * @param {import('../config.js').Config} cfg
 */
function credentialSummary(cfg) {
  const picked = pickCredentialSource(cfg, null);
  if (!picked.source) return null;
  const state = readCredentialState(picked.source);
  return {
    state: state.state,
    expiresAt: state.expiresAt,
    refreshable: state.refreshable,
    account: state.account,
    plan: state.plan,
    summary: describeCredential(state, 'this box'),
  };
}
