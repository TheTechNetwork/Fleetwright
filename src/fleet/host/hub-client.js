// A client for a STOCK fleetwright's loopback HTTP API.
//
// The sidecar drives fleetwright the same way its own CLI does — over
// 127.0.0.1:8790 — rather than by being loaded into it. Nothing in fleetwright
// changes, and nothing here depends on fleetwright's internals beyond the four
// routes it publishes:
//
//   POST /api/command              {command}  → {ok, text, sessions?, buttons?}
//   GET  /api/state                           → {host, maxSessions, running, auth, sessions, labels, channel, sandbox, …}
//   GET  /api/peek?name=…                     → {name, text} | 404
//   POST /api/update-evidence      {which}    → {ok, noted, why?}
//   POST /api/renew-providers      {secrets}  → {ok, results}
//   POST /api/runner-login         {email, login, token} → {ok, text}
//   GET  /api/session-port?name=…  (upgrade)  → one byte stream into a session
//   GET  /api/session-asks?wait=…             → {ok, asks}  what sessions in a tree asked the fleet
//   POST /api/session-asks         {id, answer} → {ok}
//   GET  /healthz                             → {ok, host}
//
// Three things about that API are worth knowing before reading the sidecar,
// because each one shows up as a deliberate compromise there:
//
//  1. **/api/peek is fixed at 60 lines.** There is no `lines` parameter on the
//     wire (`sessions.peek(name, 60)` is hardcoded), so a `lines` request can
//     only ever narrow what comes back, never widen it.
//
//  2. **/api/command hardcodes `actor: 'web'`.** Every HTTP token holder is
//     anonymous and indistinguishable to fleetwright, so the sidecar CANNOT make
//     `createdBy` reflect who actually asked. It records the real actor in its
//     own logs and replies; fleetwright's own record will say "web". This is the
//     flat-allowlist gap design.md §1 lists, and it is not fixable from out
//     here — only upstream, or in the coordinator.
//
//  3. **Everything the sidecar knows about the box, it is told.** The labels,
//     channel, variant and house rules on the health frame are read off
//     /api/state, and the two things it used to write into fleetwright's state
//     directory — the commit-confirm evidence, a renewed provider token — are
//     requests. This client never opens a file of fleetwright's, which is what
//     lets the two run as different users (#270).
//
// The credential: the sidecar's own token, which the hub mints beside the
// operator's and the installer copies into this process's env — or, on a hub
// from before that existed, the operator's token itself. The hub gates the
// first to the routes this client calls and the command shapes toCommandLine
// builds (src/core/sidecar-scope.js), and the second to nothing. Holding
// either is still the sidecar's real privilege — the fleet's verbs ARE start,
// stop and link. The verb allowlist in the sidecar is what stands between the
// coordinator and that, which is why the command line is built from literals
// there and never received.

import http from 'node:http';

/** Distinguishable failures, so a coordinator can tell "hub is down" — which it
 * should retry — from "the hub refused" — which it should not. */
export class HubError extends Error {
  /** @param {string} code @param {string} message @param {number|null} [status] */
  constructor(code, message, status = null) {
    super(message);
    this.name = 'HubError';
    this.code = code;
    this.status = status;
  }
}

/**
 * @typedef {object} HubReply
 * @property {boolean} [ok]
 * @property {string} [text]
 * @property {string} [code]  why, as a word, beside a refusal a phone chooses its words for (egressallow)
 * @property {any[]} [sessions]
 * @property {any[]} [buttons]
 * @property {{ catalogue: any[], connected: any[] }} [connections]
 * @property {{ ok: boolean, account?: string, granted?: string[]|null, wants?: string[]|null, missing?: string[]|null, message: string }} [check]
 * @property {string|null} [spawnEngines] `/boxengines`: what this box's admins set for sessions started by sessions, `""` none, null cannot tell
 * @property {string} [url] the sign-in page `/setuptoken` started
 * @property {{ epk: string, iv: string, ct: string }} [sealed] the token `/setuptoken` made, sealed to the asking phone's key
 * @property {Array<{ name: string, summary: string, chars: number }>} [profiles]
 *   the task profiles that host has, as data
 * @property {Array<{ name: string }>} [secrets]
 *   the named secrets that host holds, by name only — never a value
 * @property {string} [channel] which releases that box installs
 * @property {boolean} [channelPinned] its environment is forcing the channel,
 *   so an app must show the answer and not offer to change it
 * @property {string[]} [enginesOff] the engines that box's admins turned off (`boxengines`, v25)
 * @property {string[]} [apiProvidersOff] and the API providers
 * @property {{ variant: string, image: string, pinned: boolean }} [sandbox]
 *   which image new sessions on that box run in, and whether its environment
 *   names the image outright — so an app shows the answer rather than offering
 *   a change that will be refused
 * @property {Array<{ name: string, kind: string, size: number }>} [entries] a
 *   directory listing, carried as data so an app never parses the rendered text
 * @property {{
 *   app: { kind?: string, pending?: boolean, available?: string|null, configured?: boolean, behind?: number|null, text?: string },
 *   system: { supported?: boolean, pending?: boolean, count?: number, text?: string, held?: Array<{ name: string, from: string, to: string }>|null, heldPlan?: any },
 * }} [waiting] what a check found, as data — kind, pending, version — so a row
 *   renders a state instead of parsing a sentence
 * @property {{ id: string, install: Array<{ name: string, to: string }>, upgrade: Array<{ name: string, from: string, to: string }>, remove: Array<{ name: string, from: string|null }> }|null} [heldPlan]
 *   the held-back plan as it is now, beside `/upgrade --held` refused because
 *   it changed, so a phone can ask again with what is true
 * @property {string} [needsConnection] the provider this person has not
 *   connected on this box, when that is the whole reason for a refusal — so a
 *   coordinator can ask another box instead of reading it out of the sentence
 * @property {import('../../core/runners.js').RunnerRepoCheck} [runnerRepo]
 *   what a runner repository check found, as data
 * @property {{ userId?: string, login?: string, repo?: string, pull?: boolean, push?: boolean }|null} [githubAccess]
 *   what the person's own GitHub connection can do in one repository, as
 *   facts — never the token
 * @property {{ sessions: number, pinRequired: boolean, hostname: string }} [reboot]
 *   what a reboot would cost, so a screen asks for as much as the loss is worth
 */

export class HubClient {
  /**
   * @param {{
   *   baseUrl?: string,
   *   token?: string|null,
   *   commandTimeoutMs?: number,
   *   readTimeoutMs?: number,
   *   fetchImpl?: typeof fetch,
   * }} opts
   */
  constructor({
    baseUrl = 'http://127.0.0.1:8790',
    token = null,
    // Generous on purpose, and matching fleetwright's own CLI. Several commands
    // legitimately take a while: a start waits out the Remote Control check
    // (up to ~2×10s), a resume waits for the dialog to render, and a login
    // waits up to 45s for an authorization URL. A short timeout here reports a
    // perfectly healthy hub as unreachable.
    commandTimeoutMs = 300_000,
    readTimeoutMs = 10_000,
    fetchImpl,
  } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token || null;
    this.commandTimeoutMs = commandTimeoutMs;
    this.readTimeoutMs = readTimeoutMs;
    this.fetch = fetchImpl || globalThis.fetch;
  }

  /**
   * Run one command line through fleetwright's command registry — the same
   * registry the web UI and the CLI go through, so a fleet command can never
   * behave differently from the same command typed on the box.
   *
   * @param {string} line
   * @returns {Promise<HubReply>}
   */
  async command(line, meta = {}) {
    // `meta` carries prose — a title, a brief — as FIELDS beside the command.
    // Never appended to `line`: everything in there is split on whitespace, so
    // a title with spaces would arrive as arguments and a title that looks like
    // a flag would arrive as a flag. The hub validates them again on arrival,
    // because this is not the only caller that can reach that route.
    return this.#json('POST', '/api/command', { command: line, ...meta }, this.commandTimeoutMs);
  }

  /**
   * One byte stream to one port inside one of this box's sessions, for a
   * phone's page (src/core/session-port.js, docs/browse.md). An HTTP upgrade
   * on the hub's own listener, with this sidecar's token: the hub checks the
   * session is running and is `owner`'s, and that the box contains its
   * sessions, then joins the socket to a connection inside the container.
   *
   * @param {string} name @param {number} port @param {string} owner
   * @returns {Promise<{ ok: true, wire: import('node:net').Socket } | { ok: false, text: string }>}
   */
  dialSessionPort(name, port, owner) {
    return new Promise((resolve) => {
      let base;
      try {
        base = new URL(this.baseUrl);
      } catch {
        resolve({ ok: false, text: 'This machine’s session manager has no address.' });
        return;
      }
      if (base.protocol !== 'http:') {
        resolve({ ok: false, text: 'This machine’s session manager is not on plain loopback HTTP, so a session’s port cannot be opened through it.' });
        return;
      }
      const query = new URLSearchParams({ name, port: String(port), owner }).toString();
      const req = http.request({
        host: base.hostname.replace(/^\[(.*)\]$/, '$1'),
        port: base.port || 80,
        path: `/api/session-port?${query}`,
        headers: {
          connection: 'Upgrade',
          upgrade: 'fleetwright-port',
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        },
        timeout: 20_000,
      });
      req.on('upgrade', (_res, socket, head) => {
        if (head?.length) socket.unshift(head);
        resolve({ ok: true, wire: socket });
      });
      req.on('response', (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d) => {
          if (body.length < 4096) body += d;
        });
        res.on('end', () => {
          let text = '';
          try {
            text = String(JSON.parse(body)?.text || '');
          } catch { /* below */ }
          resolve({ ok: false, text: text || `This machine’s session manager would not open that port (HTTP ${res.statusCode}).` });
        });
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', () => resolve({ ok: false, text: 'This machine’s session manager did not answer.' }));
      req.end();
    });
  }

  /** Everything the hub knows: sessions, cap, auth. @returns {Promise<any>} */
  async state() {
    return this.#json('GET', '/api/state', null, this.readTimeoutMs);
  }

  /**
   * The last lines of a session's pane, or null when it is not running.
   *
   * fleetwright serves a fixed 60 lines, so `lines` can only trim. Trimming
   * client-side rather than pretending the parameter reached the hub keeps the
   * limitation visible instead of silently ignored.
   *
   * @param {string} name
   * @param {number|null} [lines]
   * @returns {Promise<string|null>}
   */
  async peek(name, lines = null) {
    const r = await this.#json('GET', `/api/peek?name=${encodeURIComponent(name)}`, null, this.readTimeoutMs, {
      // "not running" is an ordinary answer, not a transport failure.
      allowStatus: [404],
    });
    if (r.__status === 404) return null;
    const text = typeof r.text === 'string' ? r.text : '';
    if (!lines || lines <= 0) return text;
    const rows = text.split('\n');
    return rows.length <= lines ? text : rows.slice(-lines).join('\n');
  }

  /**
   * Record that this box reached its coordinator — the sidecar's half of the
   * evidence that a release on trial did not sever it from the fleet. See
   * src/core/update-confirm.js; the file is fleetwright's and it writes it.
   *
   * A hub from before the route answers 404, reported as not noted with the
   * reason rather than thrown: a connect is not the place to fail, and the
   * standing watchdog reverting an update for lack of evidence is a louder
   * signal than this log line would be.
   *
   * @returns {Promise<{ noted: boolean, why?: string }>}
   */
  async noteCoordinatorReached() {
    const r = await this.#json('POST', '/api/update-evidence', { which: 'coord' }, this.readTimeoutMs, {
      allowStatus: [404],
    });
    if (r.__status === 404) return { noted: false, why: 'fleetwright here has no update-evidence route — update it' };
    return { noted: r.noted === true, ...(r.why ? { why: String(r.why) } : {}) };
  }

  /**
   * Have fleetwright trade the refresh tokens in its store for new access
   * tokens, using the client secrets this process holds in memory.
   *
   * The secrets travel to fleetwright over the loopback for one request and
   * are not kept there; see src/core/keepalive.js for why the exchange needs
   * them and src/fleet/protocol/config-frame.js for why nothing writes them
   * down. Null for a hub from before the route, so the caller can say so.
   *
   * @param {Record<string, string>} secrets
   * @returns {Promise<Array<{ row: string, provider: string, outcome: string, detail?: string }>|null>}
   */
  async renewProviders(secrets) {
    const r = await this.#json('POST', '/api/renew-providers', { secrets }, this.commandTimeoutMs, {
      allowStatus: [404],
    });
    if (r.__status === 404) return null;
    return Array.isArray(r.results) ? r.results : [];
  }

  /**
   * Tell the hub what this runner's sessions authenticate with: its owner's
   * Claude login, or null for "a runner, with none" (src/core/runner-login.js).
   * The token crosses the loopback once, the way renewal secrets do.
   *
   * @param {{ email: string|null, login: string|null, token: string|null }} given
   * @returns {Promise<{ ok: boolean, text?: string }>}
   */
  async runnerLogin(given) {
    const r = await this.#json('POST', '/api/runner-login', given, this.commandTimeoutMs, { allowStatus: [400, 404] });
    if (r.__status === 404) return { ok: false, text: 'fleetwright here is older than runner logins; update it' };
    return { ok: r.ok === true, text: typeof r.text === 'string' ? r.text : '' };
  }

  /**
   * The machines this box made out of its own containers, and whether it has
   * an image to make one from (src/core/machines.js). `prepare` also starts
   * building the image if there is none. A hub from before this answers 404,
   * which is said as that and not as "none".
   *
   * @param {{ prepare?: boolean }} [opts]
   * @returns {Promise<{ ok: boolean, text?: string, older?: boolean, max?: number, image?: { name: string, ready: boolean, building: boolean, problem: string|null }, machines?: Array<{ name: string, owner: string, state: string, until: number|null, madeAt: number|null }> }>}
   */
  async machines({ prepare = false } = {}) {
    const r = await this.#json('GET', `/api/machines${prepare ? '?prepare=1' : ''}`, undefined, this.commandTimeoutMs, { allowStatus: [404] });
    if (r.__status === 404) return { ok: false, older: true, text: 'fleetwright here is older than machines of its own; update it' };
    return r;
  }

  /**
   * Start a machine here, with the ticket it enrols with. The ticket goes in
   * the body, over the loopback the hub token already crosses.
   *
   * @param {{ owner: string, ticket: string, coordinator: string, minutes: number|null }} ask
   * @returns {Promise<{ ok: boolean, text: string, name?: string, minutes?: number, until?: number }>}
   */
  async makeMachine(ask) {
    const r = await this.#json('POST', '/api/machines', ask, this.commandTimeoutMs, { allowStatus: [404] });
    if (r.__status === 404) return { ok: false, text: 'fleetwright here is older than machines of its own; update it' };
    return { ...r, ok: r.ok === true, text: typeof r.text === 'string' ? r.text : '' };
  }

  /**
   * End one of a person's machines here, or give it more time.
   *
   * @param {{ owner: string, name: string, action: string, minutes: number|null }} ask
   * @returns {Promise<{ ok: boolean, text: string, notHere?: boolean, minutes?: number, until?: number }>}
   */
  async machineControl(ask) {
    const r = await this.#json('POST', '/api/machines/control', ask, this.commandTimeoutMs, { allowStatus: [404] });
    if (r.__status === 404) return { ok: false, notHere: true, text: 'fleetwright here is older than machines of its own; update it' };
    return { ...r, ok: r.ok === true, text: typeof r.text === 'string' ? r.text : '' };
  }

  /**
   * Hand fleetwright what this box's people approved it to hold, as the vault
   * just answered. See src/core/vault-store.js.
   *
   * @param {{ accounts: unknown[] }} bundle
   * @returns {Promise<{ ok: boolean, text: string }>}
   */
  async vault(bundle) {
    const r = await this.#json('POST', '/api/vault', bundle, this.commandTimeoutMs, { allowStatus: [400, 404] });
    if (r.__status === 404) return { ok: false, text: 'fleetwright here is older than the vault; update it' };
    return { ok: r.ok === true, text: typeof r.text === 'string' ? r.text : '' };
  }

  /**
   * Have fleetwright forget somebody removed from the fleet: their sessions
   * here binned and their sign-ins deleted (src/core/forget-person.js). A hub
   * from before the route is not done, and says so, so the coordinator keeps
   * it owed.
   *
   * @param {string} email
   * @returns {Promise<{ ok: boolean, text: string, forgot?: any }>}
   */
  async forgetPerson(email) {
    const r = await this.#json('POST', '/api/forget-person', { email }, this.commandTimeoutMs, { allowStatus: [400, 404] });
    if (r.__status === 404) return { ok: false, text: 'fleetwright here is older than forgetting a person; update it' };
    return { ok: r.ok === true, text: typeof r.text === 'string' ? r.text : '', ...(r.forgot ? { forgot: r.forgot } : {}) };
  }

  /**
   * Ask fleetwright about an engine sign-in on this box, for a member the
   * sidecar has already checked the asker against
   * (src/core/engine-signin.js). The answer is passed on as it is: its
   * state, and for whoever asked the page and the code. A hub from before
   * the route says so in words.
   *
   * Ninety seconds: a start waits up to 45 for the engine's code, and a sign
   * out for a container that asks the engine.
   *
   * @param {{ member: string, account: string, engine: string, action: string, by: string, box: string }} ask
   * @returns {Promise<Record<string, any>>}
   */
  async engineSignin(ask) {
    const r = await this.#json('POST', '/api/engine-signin', ask, 90_000, { allowStatus: [400, 404] });
    // NAMED, AND WITH WHAT TO DO. This said "fleetwright here is older than
    // signing an engine in; update it", to a person on a phone, for whom
    // "here" is the phone. The sidecar on a machine is updated with its
    // fleetwright, so the two differ only when the hub has not restarted
    // since: the fix is on that machine, and is said as that.
    if (r.__status === 404) {
      const box = typeof ask?.box === 'string' && ask.box ? ask.box : 'This machine';
      return { ok: false, error: { code: 'hub_outdated' }, text: `${box} is running a fleetwright from before engines were signed in on a machine. Update fleetwright on ${box === 'This machine' ? 'it' : box} and restart it, then ask again.` };
    }
    const { __status: _status, ...answer } = r;
    return { ...answer, ok: r.ok === true, text: typeof r.text === 'string' ? r.text : '' };
  }

  /**
   * Tell fleetwright which members the vault lists now, off the list the
   * minter signed, so it forgets the engine sign-ins and the engine home of
   * a member who has left it (src/core/engine-signin.js, keepMembers).
   *
   * ONLY EVER A LIST THAT WAS CHECKED. Whoever calls this passes the ids of
   * a list they hold and may still use, never an empty stand-in for one they
   * could not fetch: a member missing from what is passed loses its sign-in
   * on this box. A hub from before the route keeps everything, and says so.
   *
   * @param {string[]} members  every member id on the list
   * @returns {Promise<{ ok: boolean, gone: string[], text: string }>}
   */
  async engineMembers(members) {
    const r = await this.#json('POST', '/api/engine-members', { members }, this.commandTimeoutMs, { allowStatus: [400, 404] });
    if (r.__status === 404) return { ok: false, gone: [], text: 'fleetwright here is older than forgetting a removed member’s engine sign-ins; update it' };
    return { ok: r.ok === true, gone: Array.isArray(r.gone) ? r.gone.map(String) : [], text: typeof r.text === 'string' ? r.text : '' };
  }

  /**
   * What this box's sessions in a tree have asked of the fleet
   * (docs/session-trees.md; hook-socket.js FleetAsks), at once when there is
   * anything, else whatever arrives within `waitMs`. Null from a hub from
   * before the route, which has no such sessions, or one that does not take
   * this client's token for it (http.js: the sidecar's own token only).
   *
   * @param {number} waitMs  how long the hub may hold the request, at most 25 s
   * @returns {Promise<any[]|null>}
   */
  async sessionAsks(waitMs) {
    const r = await this.#json('GET', `/api/session-asks?wait=${Math.max(0, Math.floor(waitMs))}`, null, waitMs + this.readTimeoutMs, { allowStatus: [403, 404] });
    if (r.__status === 404 || r.__status === 403) return null;
    return Array.isArray(r.asks) ? r.asks : [];
  }

  /**
   * The fleet's answer to one of them, for the hub to hand to the session
   * that asked. False when nothing there waits on that id any longer.
   *
   * @param {string} id @param {Record<string, unknown>} answer
   * @returns {Promise<boolean>}
   */
  async answerSessionAsk(id, answer) {
    const r = await this.#json('POST', '/api/session-asks', { id, answer }, this.readTimeoutMs, { allowStatus: [404] });
    return r.ok === true;
  }

  /** Liveness only. @returns {Promise<boolean>} */
  async alive() {
    try {
      const r = await this.#json('GET', '/healthz', null, this.readTimeoutMs);
      return r.ok === true;
    } catch {
      return false;
    }
  }

  /**
   * @param {string} method
   * @param {string} path
   * @param {unknown} body
   * @param {number} timeoutMs
   * @param {{ allowStatus?: number[] }} [opts]
   * @returns {Promise<any>}
   */
  async #json(method, path, body, timeoutMs, { allowStatus = [] } = {}) {
    /** @type {Record<string, string>} */
    const headers = { accept: 'application/json' };
    if (body !== null && body !== undefined) headers['content-type'] = 'application/json';
    if (this.token) headers.authorization = `Bearer ${this.token}`;

    let res;
    try {
      res = await this.fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        ...(body === null || body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const err = /** @type {Error} */ (e);
      // The common one by far: the hub is restarting, or was never up. The
      // coordinator needs this to be distinguishable so it retries rather than
      // reporting a refusal to whoever asked.
      throw new HubError(
        err.name === 'TimeoutError' ? 'hub_timeout' : 'hub_unreachable',
        `${method} ${path}: ${err.message}`,
      );
    }

    if (res.status === 401) {
      throw new HubError('hub_unauthorised', `${method} ${path}: rejected the token — check FLEETWRIGHT_TOKEN`, 401);
    }
    if (!res.ok && !allowStatus.includes(res.status)) {
      throw new HubError('hub_error', `${method} ${path}: HTTP ${res.status}`, res.status);
    }

    const text = await res.text();
    let parsed;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      // A hub that answers HTML where JSON was expected is almost always
      // something else on that port — a tunnel login page, a different service.
      throw new HubError('hub_error', `${method} ${path}: reply was not JSON`, res.status);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HubError('hub_error', `${method} ${path}: reply was not a JSON object`, res.status);
    }
    return { ...parsed, __status: res.status };
  }
}
