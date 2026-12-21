// The coordinator, as a plain Node process — A TEST HELPER, not the product.
//
// docs/auth-and-join.md: the coordinator runs as a Cloudflare Worker and
// nowhere else. This file is the same design driven from an in-process
// `node:http` server so the whole loop can be tested on one box with a
// breakpoint in it, and it lives under test/ so that no release, no bundle and
// no installer ever carries it — `src` is the package boundary (HOST_PATHS in
// src/core/update.js) and this is outside it. It stays until the socket-leg
// tests that need a real listener drive the Worker under workerd the way
// worker/test/live.test.js does; the HTTP-leg tests already can use the
// Durable Object in-process (see test/openapi.test.js).
//
// Hosts dial IN and hold the socket open; nothing you own ever listens on a
// host (design.md §3). Clients — a phone, a Shortcut, curl — speak ordinary
// HTTPS to the same origin. Both on one port, because a host pins exactly one
// origin and adding a second would mean pinning two.
//
//     host  ──ws──▶  /host/connect      (persistent, host dials out)
//     phone ──http─▶ /api/intent        (one round trip, flat JSON)
//
// This runs as a plain Node process today so the whole loop is testable on one
// box. It is written against nothing Node-specific beyond `node:http`, so the
// Worker + Durable Object version is a transport swap rather than a rewrite:
// the registry, the scheduler and the intent plumbing below are the parts that
// carry the design decisions, and none of them touch the runtime.
//
// WHAT THE COORDINATOR IS NOT ALLOWED TO BE
//
// Its registry is a cache with provenance, never the authority — see
// registry.js. And it sends intents, never commands: it cannot express a shell
// string even to itself, because `place()` routes verbs and the host validates
// the verb set again on arrival. A compromised coordinator can start and stop
// sessions. It cannot run anything.

import { createServer } from 'node:http';
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { timingSafeEqual } from 'node:crypto';
import { attachWebSocketServer } from './ws-server.js';
import { CoordinatorCore, deviceStatus, deviceText } from '../../src/fleet/coordinator/core.js';
import { http2Deliver } from './apns-node.js';
import { pusherFromEnv } from '../../src/fleet/push.js';
import { PROTOCOL_VERSION } from '../../src/fleet/protocol/intents.js';
import { SPEC_ORIGIN } from '../../src/fleet/coordinator/spec.js';
import { verifyActionsToken, DEFAULT_ACTIONS_AUDIENCES, verifyAppleNotification, isWithdrawal, isAllowed } from '../../src/fleet/coordinator/oidc.js';
import { sendInvite } from '../../src/fleet/coordinator/invite-email.js';
import { credentialFrom, isClientCredential, viewsAsMember } from '../../src/fleet/coordinator/credential.js';
import { RunnerTickets } from '../../src/fleet/coordinator/runner-tickets.js';
import { membersRoute } from '../../src/fleet/coordinator/org-members.js';
import { tasksRoute } from '../../src/fleet/coordinator/org-tasks.js';
import { mcpTasksRoute } from '../../src/fleet/coordinator/mcp-tasks.js';
import { routingRoute } from '../../src/fleet/coordinator/org-routing.js';
import { spawningRoute } from '../../src/fleet/coordinator/org-spawning.js';
import { budgetsRoute } from '../../src/fleet/coordinator/org-budgets.js';
import { settingsRoute } from '../../src/fleet/coordinator/fleet-settings.js';
import { callbackPage } from '../../src/fleet/coordinator/oauth.js';
import { resource } from '../../src/core/resources.js';
import { identify } from '../../src/fleet/coordinator/identity.js';
import { mcpRoutes, isMcpPath } from '../../src/mcp/routes.js';
import { memberRoutes, isMemberPath, signInClients } from '../../src/fleet/coordinator/member-page.js';
import { emailOf, installCommand, canInstall, runAsRefusal, PINS_FULL, RUN_AS_DEVICE, RUN_AS_NO_INSTALLER } from '../../src/fleet/coordinator/enrollment.js';

/**
 * Who may sign in: the allowlist, and the named first admin, who is allowed
 * by being named. The same rule as the Worker's (fleet-do.js #allowed).
 */
function allowed() {
  const first = String(process.env.FLEETWRIGHT_FIRST_ADMIN || '').toLowerCase().trim();
  return [...splitList(process.env.FLEETWRIGHT_AUTH_ALLOW), ...(first ? [first] : [])];
}

/** How long to wait for a host's reply before giving up on it. */
const DEFAULT_INTENT_TIMEOUT_MS = 320_000;

/** How often to ask each host how it is doing. Must be well under the
 * registry's staleness window, or hosts oscillate into `unknown`. */
const HEALTH_INTERVAL_MS = 15_000;

export class Coordinator {
  /**
   * @param {{
   *   apiToken?: string|null,
   *   stateFile?: string|null,
   *   intentTimeoutMs?: number,
   *   healthIntervalMs?: number,
   *   logger?: typeof import('../../src/log.js').log,
   *   minter?: any,
   * }} [opts]
   */
  constructor({
    apiToken = null,
    stateFile = null,
    intentTimeoutMs = DEFAULT_INTENT_TIMEOUT_MS,
    healthIntervalMs = HEALTH_INTERVAL_MS,
    logger,
    // The minting Worker, when a test stands one in. In production it is a
    // separate Worker bound to the Cloudflare coordinator; this one has none.
    minter = null,
  } = {}) {
    this.apiToken = apiToken;
    // Replaced by listen() with the real bound address. Set here so a
    // coordinator that is constructed and never listened to still has a
    // definite value rather than sending intents to "undefined".
    this.selfOrigin = process.env.FLEETWRIGHT_PUBLIC_ORIGIN || 'http://127.0.0.1:8791';
    // Enrolled host keys ARE the authority — the registry is the cache, they
    // are not. Losing them on restart means every box in the fleet is refused
    // until somebody walks round re-enrolling them, so unlike everything else
    // in this process, this goes to disk.
    this.stateFile = stateFile;
    this.intentTimeoutMs = intentTimeoutMs;
    this.healthIntervalMs = healthIntervalMs;
    this.log = logger || { debug() {}, info() {}, warn() {}, error() {} };
    // Everything that carries a decision lives in the core, shared verbatim
    // with the Cloudflare Worker. This class is transport and nothing else.
    this.core = new CoordinatorCore({
      minter,
      logger: this.log,
      // Who the first admin is, as the Worker reads it (fleet-do.js).
      firstAdmin: process.env.FLEETWRIGHT_FIRST_ADMIN || null,
      // One fleet, so the deployment's allowlist and name, as the Worker
      // reads them in single mode (fleet-settings.js).
      settings: { allow: splitList(process.env.FLEETWRIGHT_AUTH_ALLOW), name: process.env.FLEETWRIGHT_NAME || null },
      intentTimeoutMs,
      // The HTTP/2 transport is handed in here rather than reached for in
      // push.js: that file also runs in a Worker, where node:http2 does not
      // exist and importing it would break the bundle.
      push: pusherFromEnv(process.env, this.log, {
        apnsDeliver: http2Deliver(process.env.FLEETWRIGHT_APNS_SANDBOX === '1' ? 'api.sandbox.push.apple.com' : undefined),
      }),
      // Where `provision` dispatches runner workflows. An operator decision,
      // sent to every host on the config frame rather than placed on each of
      // them — see docs/runner-central.md.
      runnerRepo: process.env.FLEETWRIGHT_RUNNER_REPO || null,
      runnerLarge: process.env.FLEETWRIGHT_RUNNER_LARGE === '1',
      // THE SAME VARIABLES THE WORKER READS, and until now this coordinator
      // read neither. docs/coordinator-deploy.md has said "set
      // FLEETWRIGHT_GITHUB_CLIENT_ID plus the secret" since the App shipped,
      // and setting them here did nothing: the core was constructed without
      // them, so /oauth/github/callback — served below, documented in
      // openapi.json — answered "no GitHub App configured" on every request,
      // the connect catalogue never offered the App, and the config frame
      // never carried the client secret, so no host behind a Node coordinator
      // could ever renew. The route existing while the feature could not was
      // exactly the parity failure openapi.test.js cannot see, because both
      // coordinators SERVED the route; only one could be configured to mean it.
      githubApp: {
        clientId: process.env.FLEETWRIGHT_GITHUB_CLIENT_ID,
        clientSecret: process.env.FLEETWRIGHT_GITHUB_CLIENT_SECRET,
      },
      cloudflareOauth: {
        clientId: process.env.FLEETWRIGHT_CLOUDFLARE_CLIENT_ID,
        clientSecret: process.env.FLEETWRIGHT_CLOUDFLARE_CLIENT_SECRET,
        scopes: process.env.FLEETWRIGHT_CLOUDFLARE_SCOPES,
      },
    });
    // A minted runner ticket is spent by a job that starts minutes later, so it
    // has to survive a restart in between.
    this.core.onStateChanged = () => this.saveState();
    /** @type {import('node:http').Server|null} */
    this.server = null;
    /** @type {NodeJS.Timeout|null} */
    this.healthTimer = null;
    // Sockets live here, NOT on the registry entry. A registry entry is a
    // value that gets serialised straight out of `GET /api/hosts`, and a live
    // WsConnection hanging off it drags the raw socket, the http.Server and
    // its connection table into that response — see the comment on close().
    /** @type {Map<string, import('./ws-server.js').WsConnection>} */
    this.connections = new Map();
    // Debounced: a busy fleet records several events a second and this is a
    // file write. Losing the last 2s of history to a hard kill is a fair price
    // for not writing the ring on every line.
    /** @type {any} */
    this.eventSaveTimer = null;
    this.core.onEvents = () => {
      if (this.eventSaveTimer) return;
      this.eventSaveTimer = setTimeout(() => {
        this.eventSaveTimer = null;
        this.saveEvents();
      }, 2000);
      this.eventSaveTimer.unref?.();
    };
  }

  /** The host registry, for tests and for anything that wants to look. */
  get registry() {
    return this.core.registry;
  }

  get pending() {
    return this.core.pending;
  }

  /**
   * Read back what was enrolled.
   *
   * A missing file is a new coordinator, not an error. A CORRUPT one is an
   * error and is left alone rather than overwritten: the recovery for "the
   * file got truncated" is restoring it, and a coordinator that silently
   * starts empty makes that impossible to notice.
   */
  loadState() {
    if (!this.stateFile) return;
    let raw;
    try {
      raw = readFileSync(this.stateFile, 'utf8');
    } catch (e) {
      // ONLY a missing file means "new coordinator". This caught everything —
      // a permission error, an EISDIR, a failing disk — and returned quietly,
      // after which assertStateWritable() wrote an empty state over the top and
      // the fleet's entire membership list was gone. Permanently, and with a
      // healthy-looking startup line saying "0 enrolled hosts".
      //
      // That is the failure this file already refuses to have for a CORRUPT
      // file. Guarding JSON.parse and not the read that feeds it was half a
      // guard. A root-owned state file left by somebody running the coordinator
      // under sudo once is the ordinary way to get here.
      if (/** @type {any} */ (e)?.code === 'ENOENT') return;
      throw e;
    }
    const state = JSON.parse(raw);
    this.core.hostIds.restore(state.hosts || []);
    this.core.clients.restore(state.clients || []);
    // Separate store, separate slot. A runner token that did not survive a
    // restart would break every repository holding one, silently, on a deploy.
    this.core.runnerTokens.restore(state.runnerTokens || []);
    this.core.runnerTickets.restore(state.runnerTickets || []);
    this.core.runnerRepos.restore(state.runnerRepos);
    this.core.linkedRepos.restore(state.linkedRepos);
    this.core.org.restore(state.orgMembers);
    this.core.tasks.restore(state.orgTasks?.tasks, state.orgTasks?.seq);
    this.core.mcpTasks.restore(state.mcpTasks);
    this.core.routing.restore(state.routing);
    this.core.spawning.restore(state.spawning);
    this.core.budgets.restore(state.budgets ?? {});
    this.core.custody.restore(state.custody);
    this.core.restoreRunnerStarts(state.runnerStarts);
    this.core.restoreStandby(state.vmStandby);
    this.core.restoreHolderJoins(state.holderJoins);
    this.core.invites.load(state.invites || []);
    this.core.enrollment.restore(state.enrollment || []);
    this.core.joinTokens.restore(state.joinTokens);
    // MCP clients that registered themselves. Codes are not persisted and
    // registrations are — see Authorizations.serialise() for why.
    this.core.mcpAuthorizations.restore(state.mcpClients || []);
    // Tokens already exchanged for a credential. Kept across a restart for the
    // same reason runner tickets are: a single-use thing that becomes reusable
    // whenever the service bounces is not single-use.
    this.core.spentTokens.restore(state.spentTokens || []);
    // Push registrations too. The Worker has always kept these in Durable
    // Object storage; the Node coordinator held them in a Map and lost them on
    // every restart, so push worked until the service bounced and then stopped
    // — silently, because a coordinator with no registrations has nothing to
    // report and a phone has no way to know it was forgotten.
    for (const device of state.devices || []) if (device?.token) this.core.devices.set(device.token, device);
    const hosts = this.core.hostIds.list().filter((h) => !h.revokedAt).length;
    this.log.info(`coordinator: ${hosts} enrolled host${hosts === 1 ? '' : 's'} from ${this.stateFile}`);
  }

  /**
   * Prove the state file can be written, before anything depends on it.
   *
   * Called once at startup and allowed to throw. An upgraded box is the case
   * that needs it: the unit gained StateDirectory=fleetwright-coordinator, but
   * the copy in /etc/systemd/system is only refreshed by the installer, and
   * ProtectSystem=strict makes /var/lib read-only to the service — so the
   * directory does not exist and cannot be created. Everything would then work
   * perfectly until the first restart, at which point the whole fleet is
   * refused. A coordinator that cannot remember who is in the fleet should say
   * so while somebody is still looking at it.
   */
  assertStateWritable() {
    if (!this.stateFile) return;
    this.#writeState();
  }

  /**
   * The event ring, in a SEPARATE file from the membership list.
   *
   * Separate on purpose. loadState() deliberately throws on anything but
   * ENOENT, because a coordinator that starts with no members refuses the whole
   * fleet while looking healthy — and events are appended far more often than
   * hosts are, so a truncated event write must never be able to take the host
   * list down with it.
   *
   * "A phone that was asleep can catch up" was false until this existed: the
   * ring was RAM, so a restart lost every record of who did what.
   */
  #eventsFile() {
    return this.stateFile ? `${this.stateFile}.events` : null;
  }

  loadEvents() {
    const f = this.#eventsFile();
    if (!f) return;
    try {
      const events = JSON.parse(readFileSync(f, 'utf8'));
      if (Array.isArray(events)) this.core.events.push(...events);
    } catch (e) {
      // NOT fatal, unlike the membership list. Losing the history is a shame;
      // refusing to start over it would be worse than the thing it protects.
      if (/** @type {any} */ (e)?.code !== 'ENOENT') {
        this.log.warn(`coordinator: could not read ${f}, starting with no history`);
      }
    }
  }

  saveEvents() {
    const f = this.#eventsFile();
    if (!f) return;
    try {
      writeFileSync(f, JSON.stringify(this.core.events.slice(-500)), { mode: 0o600 });
    } catch (e) {
      this.log.warn(`coordinator: could not save events: ${/** @type {Error} */ (e).message}`);
    }
  }

  /** Write it back. Through a temp file, because a half-written host list is
   *  a fleet that cannot connect. */
  saveState() {
    if (!this.stateFile) return;
    try {
      this.#writeState();
    } catch (e) {
      this.log.error(`coordinator: could not save state to ${this.stateFile}: ${/** @type {Error} */ (e).message}`);
    }
  }

  #writeState() {
    const body = JSON.stringify(
      {
        hosts: this.core.hostIds.serialise(),
        clients: this.core.clients.serialise(),
        runnerTokens: this.core.runnerTokens.serialise(),
        // Minted at dispatch and spent by a job minutes later, which is long
        // enough to contain a restart. See runner-tickets.js.
        runnerTickets: this.core.runnerTickets.serialise(),
        // Each person's own runner repository, and sessions waiting for a
        // runner to join — see the Worker's copy.
        runnerRepos: this.core.runnerRepos.serialise(),
        linkedRepos: this.core.linkedRepos.serialise(),
        // One value here; one row a member in the Worker (org-members.js).
        orgMembers: this.core.org.serialise(),
        // And the tasks, with the counter that numbers them (org-tasks.js).
        orgTasks: this.core.tasks.serialise(),
        mcpTasks: this.core.mcpTasks.serialise(),
        routing: this.core.routing.serialise(),
        spawning: this.core.spawning.serialise(),
        budgets: this.core.budgets.serialise(),
        // Who may start as each member, as the minter last signed it (org-custody.js).
        custody: this.core.custody.serialise(),
        runnerStarts: this.core.serialiseRunnerStarts(),
        vmStandby: this.core.serialiseStandby(),
        holderJoins: this.core.serialiseHolderJoins(),
        invites: this.core.invites.toJSON(),
        enrollment: this.core.enrollment.serialise(),
        joinTokens: this.core.joinTokens.serialise(),
        mcpClients: this.core.mcpAuthorizations.serialise(),
        spentTokens: this.core.spentTokens.serialise(),
        devices: [...this.core.devices.values()],
      },
      null,
      2,
    );
    mkdirSync(path.dirname(String(this.stateFile)), { recursive: true, mode: 0o700 });
    const tmp = `${this.stateFile}.tmp`;
    writeFileSync(tmp, `${body}\n`, { mode: 0o600 });
    renameSync(tmp, String(this.stateFile));
  }

  /** @param {number} port @param {string} host */
  async listen(port = 8791, host = '127.0.0.1') {
    // Remembered so the enrolment route can tell whether this coordinator is
    // reachable off-box. An UNAUTHENTICATED mint is allowed only when it is not
    // — see the /api/enroll POST handler.
    this.bindHost = host;
    this.server = createServer((req, res) => {
      this.#route(req, res).catch((e) => {
        this.log.error('coordinator: unhandled', e);
        json(res, 500, { ok: false, error: 'internal error' });
      });
    });

    attachWebSocketServer(this.server, {
      // A host's socket, and a phone's relay (see the Worker's copy of the
      // relay route): two sockets of different parties, each authorised its
      // own way before the upgrade completes.
      path: ['/host/connect', '/api/xosetup/relay', '/api/xoconsole/tunnel', '/api/browse'],
      // The same handshake the Worker makes, for the same reason: a host proves
      // it holds the enrolled private key by signing a nonce issued moments
      // ago. There is no shared host token to fall back to, not even on
      // loopback — "it's only dev" is how a shared secret ends up in
      // production, and the sidecar generates its key without being asked.
      authorise: async (req) => {
        const url = new URL(req.url || '/', 'http://placeholder');
        // A PHONE'S RELAY: its own device credential, as a person. Kept on the
        // request for onConnection, which opens the relay as that phone.
        if (url.pathname === '/api/xosetup/relay' || url.pathname === '/api/xoconsole/tunnel' || url.pathname === '/api/browse') {
          const presented = credentialFrom(req.headers.authorization, url);
          const client = isClientCredential(presented) ? await this.core.clients.verify(presented) : null;
          if (!client?.email) return 'A relay is carried by the phone of a signed-in person.';
          /** @type {any} */ (req).fleetClient = viewsAsMember(String(req.headers['x-fleetwright-view'] ?? '')) ? { ...client, admin: false } : client;
          return true;
        }
        const hostId = url.searchParams.get('hostId') || '';
        const proof = String(req.headers['x-fleet-proof'] || '');
        const nonce = String(req.headers['x-fleet-nonce'] || '');
        const outcome = await this.core.hostIds.prove(hostId, proof, nonce);
        if (outcome.ok) return true;
        this.core.recordRefusal(hostId, outcome.reason);
        return outcome.reason;
      },
      onConnection: (conn, req) => {
        const url = new URL(req.url || '/', 'http://placeholder');
        if (url.pathname === '/api/xosetup/relay') return this.#onRelay(conn, req, url);
        if (url.pathname === '/api/xoconsole/tunnel') return this.#onTunnel(conn, req, url);
        if (url.pathname === '/api/browse') return this.#onBrowse(conn, req, url);
        return this.#onHost(conn, req);
      },
    });

    await new Promise((resolve, reject) => {
      this.server?.on('error', reject);
      this.server?.listen(port, host, () => resolve(null));
    });

    this.healthTimer = setInterval(() => this.#pollHealth(), this.healthIntervalMs);
    this.healthTimer.unref?.();
    const address = /** @type {import('node:net').AddressInfo} */ (this.server.address());
    // WHERE THIS COORDINATOR REACHES ITSELF. The MCP server speaks to the fleet
    // over HTTP — that is what lets the same code run as a stdio binary on
    // somebody's laptop — so served in-process it calls back through its own
    // socket. The address comes from the LISTENER and never from a request, or
    // a caller could choose where the coordinator sends its next outbound
    // request. FLEETWRIGHT_PUBLIC_ORIGIN wins for deployments that terminate
    // TLS elsewhere and cannot reach themselves on loopback.
    this.selfOrigin = process.env.FLEETWRIGHT_PUBLIC_ORIGIN || `http://${loopbackFor(host)}:${address.port}`;
    this.log.info(`coordinator: listening on ${host}:${address.port} (protocol v${PROTOCOL_VERSION})`);
    return address.port;
  }

  async close() {
    if (this.eventSaveTimer) clearTimeout(this.eventSaveTimer);
    this.saveEvents();
    if (this.healthTimer) clearInterval(this.healthTimer);
    for (const [, waiter] of this.pending) clearTimeout(waiter.timer);
    this.pending.clear();
    for (const conn of this.connections.values()) {
      try {
        conn.close(1001, 'coordinator shutting down');
      } catch { /* best effort */ }
    }
    this.connections.clear();
    this.server?.closeAllConnections?.();
    await new Promise((r) => (this.server ? this.server.close(() => r(null)) : r(null)));
  }

  // --- hosts ---------------------------------------------------------------

  /**
   * @param {import('./ws-server.js').WsConnection} conn
   * @param {import('node:http').IncomingMessage} req
   */
  #onHost(conn, req) {
    const url = new URL(req.url || '/', 'http://placeholder');
    const hostId = url.searchParams.get('hostId') || '';
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(hostId)) {
      conn.close(1008, 'hostId missing or malformed');
      return;
    }

    // Retire the connection this one replaces, before registering the new
    // one — same rule as the Worker. Two sockets for one host means the
    // loser's close clobbers the winner's registration.
    const previous = this.connections.get(hostId);
    if (previous && previous !== conn) {
      try { previous.close(1012, 'superseded'); } catch { /* already gone */ }
    }
    this.core.hostConnected(hostId, (msg) => conn.send(JSON.stringify(msg)));
    this.connections.set(hostId, conn);

    conn.on('message', (text) => {
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        this.log.warn(`coordinator: ${hostId} sent a non-JSON frame`);
        return;
      }
      void this.core.onHostMessage(hostId, msg);
    });
    conn.on('close', (code, reason) => {
      // Only the CURRENT socket's fate is the host's fate. The map delete was
      // already guarded; the hostDisconnected beside it was NOT — so the close
      // of a superseded socket, landing after its replacement connected, still
      // marked a freshly-connected host offline in the registry. Connected in
      // every log, routed to by nothing.
      if (this.connections.get(hostId) !== conn) return;
      this.connections.delete(hostId);
      this.core.hostDisconnected(hostId, `socket closed: ${code}${reason ? ` ${reason}` : ''}`);
    });
    conn.on('error', (e) => this.log.warn(`coordinator: ${hostId} socket error: ${e.message}`));

    // Ask immediately rather than waiting out the first interval, so a freshly
    // connected host is schedulable in milliseconds instead of ~15 seconds.
    void this.#askHealth(hostId);
  }


  /**
   * A phone's relay socket, joined to the core — the Worker's route does the
   * same with its own socket type.
   *
   * @param {import('./ws-server.js').WsConnection} conn
   * @param {import('node:http').IncomingMessage} req
   * @param {URL} url
   */
  #onRelay(conn, req, url) {
    const client = /** @type {any} */ (req).fleetClient;
    const opened = this.core.openRelay(
      requesterFor(client),
      client?.id ?? null,
      { address: url.searchParams.get('address'), host: url.searchParams.get('host') },
      {
        send: (msg) => conn.send(JSON.stringify(msg)),
        close: (code, reason) => conn.close(code, reason),
      },
    );
    if (!opened.ok) return;
    const relay = opened.relay;
    conn.on('message', (text) => this.core.relayFromPhone(relay, text));
    conn.on('close', () => this.core.relayPhoneGone(relay));
    conn.on('error', () => this.core.relayPhoneGone(relay));
  }

  /**
   * A phone's console socket, joined to the core, as the Worker's route does.
   *
   * @param {import('./ws-server.js').WsConnection} conn
   * @param {import('node:http').IncomingMessage} req
   * @param {URL} url
   */
  #onTunnel(conn, req, url) {
    const client = /** @type {any} */ (req).fleetClient;
    const opened = this.core.openTunnel(
      requesterFor(client),
      client?.id ?? null,
      { address: url.searchParams.get('address') },
      {
        send: (msg) => conn.send(JSON.stringify(msg)),
        close: (code, reason) => conn.close(code, reason),
      },
    );
    if (!opened.ok) return;
    const tunnel = opened.tunnel;
    conn.on('message', (text) => this.core.tunnelFromPhone(tunnel, text));
    conn.on('close', () => this.core.tunnelPhoneGone(tunnel));
    conn.on('error', () => this.core.tunnelPhoneGone(tunnel));
  }

  /**
   * A phone's page through a machine (docs/browse.md), in the Worker's shape.
   *
   * @param {import('./ws-server.js').WsConnection} conn
   * @param {import('node:http').IncomingMessage} req
   * @param {URL} url
   */
  #onBrowse(conn, req, url) {
    const client = /** @type {any} */ (req).fleetClient;
    const opened = this.core.openBrowse(
      requesterFor(client),
      client?.id ?? null,
      { host: url.searchParams.get('host'), session: url.searchParams.get('session') },
      {
        send: (msg) => conn.send(JSON.stringify(msg)),
        close: (code, reason) => conn.close(code, reason),
      },
    );
    if (!opened.ok) return;
    const browse = opened.browse;
    conn.on('message', (text) => this.core.browseFromPhone(browse, text));
    conn.on('close', () => this.core.browsePhoneGone(browse));
    conn.on('error', () => this.core.browsePhoneGone(browse));
  }

  /** @param {string} hostId */
  async #askHealth(hostId) {
    const host = this.registry.hosts.get(hostId);
    if (!host?.connected) return;
    const reply = await this.core.send(host, { verb: 'health' }, 10_000).catch(() => null);
    if (reply?.ok && reply.health) this.core.registry.recordHealth(hostId, reply.health);
  }

  #pollHealth() {
    for (const hostId of this.registry.hosts.keys()) void this.#askHealth(hostId);
  }

  /**
   * Route one intent and return the reply. The public entry point — used by the
   * HTTP API and directly by tests.
   *
   * Delegated to the core, which is the same object the Worker uses: placement,
   * fan-out and correlation are decisions, and a decision implemented twice is
   * a decision that will eventually be made two different ways.
   *
   * @param {{ verb: string, params?: Record<string, any>, actor?: string, id?: string, preferHost?: string, preferLabels?: string[]|string|null, requester?: { email?: string|null, admin?: boolean }|null, startAfter?: Record<string, any>|null, device?: string|null, fromApp?: boolean }} spec
   * @returns {Promise<any>}
   */
  async dispatch(spec) {
    return this.core.dispatch(spec);
  }

  /**
   * Who is signing in, and are they allowed.
   *
   * One function for `/api/session` and for the remote MCP sign-in, because
   * they ask the same question and a second copy of an allowlist is one that
   * gets fixed once.
   *
   * @param {string} idToken
   */
  #identify(idToken) {
    return identify(idToken, {
      issuers: splitList(process.env.FLEETWRIGHT_AUTH_ISSUERS),
      audiences: splitList(process.env.FLEETWRIGHT_AUTH_AUDIENCES),
      allow: allowed(),
      invites: this.core.invites,
      spent: this.core.spentTokens,
    });
  }

  /**
   * What the MCP routes need from this coordinator.
   *
   * EVERY ONE OF THESE ALREADY EXISTED. Remote MCP adds a transport and an
   * OAuth dance in front of it; it adds no new way to become somebody, no new
   * kind of credential, and no new list of who is allowed. That is the reason
   * this function is a mapping rather than an implementation.
   *
   * @returns {import('../../src/mcp/routes.js').Deps}
   */
  #mcpDeps() {
    return {
      authorizations: this.core.mcpAuthorizations,
      verifyCredential: (token) => this.core.clients.verify(token),
      verifyIdentity: (idToken) => this.#identify(idToken),
      issueCredential: (who, deviceName) => this.core.issueClient(who, deviceName),
      // The lists #identify reads, asked again when a code is spent — see the Worker's copy.
      mayStillSignIn: (email) => isAllowed(email, allowed()) || this.core.invites.has(email),
      save: () => this.saveState(),
      signIn: signInFromEnv(),
      selfOrigin: this.selfOrigin,
    };
  }

  // --- the client API ------------------------------------------------------

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async #route(req, res) {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const p = url.pathname;

    // The one deliberately unauthenticated surface (§5), returning liveness and
    // nothing else — no host names, no counts.
    if (p === '/healthz') return json(res, 200, { ok: true, protocol: PROTOCOL_VERSION });

    // The same contract the Worker serves, read from the file rather than
    // inlined, because this process has a filesystem and the Worker does not.
    if (p === '/openapi.json') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      // NAMES WHOEVER IS SERVING IT, like the Worker. The committed
      // `servers[0].url` is our hostname, which is right for the file and wrong
      // for every deploy of it — a fork handed out a contract pointing at
      // somebody else's fleet.
      return res.end(readFileSync(resource('openapi.json'), 'utf8').replace(SPEC_ORIGIN, publicOrigin(req)));
    }

    // --- enrolment, before the token gate ------------------------------------
    //
    // These three are what an UNAUTHENTICATED machine uses to become an
    // authenticated one, so requiring the API token here would mean every host
    // needed the fleet-wide admin credential to join — exactly the shared
    // secret this rework removes. The pin is the authorisation for the first;
    // a signature is the authorisation for the other two.
    // A CI JOB ENROLLING ITSELF, with no pin and no stored credential.
    //
    // "so user input doesn't work" — a runner has nobody to read a pin to, and
    // the alternative everybody reaches for is a long-lived secret in CI that
    // can admit a host. That secret is readable by every workflow in the
    // repository, survives the job, and cannot say WHICH job used it.
    //
    // GitHub will instead mint a short-lived OIDC token per job, naming the
    // repository, the workflow file and the run. The coordinator already knows
    // how to verify an ID token — this is the same machinery pointed at a
    // different issuer, with an allowlist of REPOSITORIES rather than people,
    // because the subject is a job and not a person.
    //
    // ALWAYS EPHEMERAL, never negotiable. A host admitted this way is a job and
    // will be destroyed with it; letting the request ask for anything else
    // would put "clean me up" back in the hands of the thing being cleaned up.
    // A machine from somebody's hypervisor, enrolling with its ticket. The
    // Worker asks the same function. See CoordinatorCore#enrolVm.
    if (p === '/api/enroll/vm' && req.method === 'POST') {
      const answer = await this.core.enrolVm(await readJson(req));
      this.saveState();
      return json(res, answer.status, answer.body);
    }

    // A new machine joining with a join token — see the Worker's copy.
    if (p === '/api/enroll/join' && req.method === 'POST') {
      const answer = await this.core.enrolJoin(await readJson(req));
      this.saveState();
      return json(res, answer.status, answer.body);
    }

    // A machine image's build VM reporting on its install. The Worker asks the
    // same function. See CoordinatorCore#imageReport.
    if (p === '/api/xosetup/report' && req.method === 'POST') {
      const answer = await this.core.imageReport(await readJson(req));
      return json(res, answer.status, answer.body);
    }

    // A pool's own machine asking to join — see the Worker's copy.
    if (p === '/api/holder/join' && req.method === 'POST') {
      const answer = await this.core.holderJoin(await readJson(req));
      this.saveState();
      return json(res, answer.status, answer.body);
    }

    if (p === '/api/enroll/actions' && req.method === 'POST') {
      const body = await readJson(req);
      const audiences = splitList(process.env.FLEETWRIGHT_ACTIONS_AUDIENCE);
      // Which repositories may admit this job — the operator's allowlist, plus
      // a ticket's own repository. See CoordinatorCore#runnerAdmission; the
      // Worker asks the same function.
      const admission = await this.core.runnerAdmission(String(body?.claim || ''), {
        repositories: splitList(process.env.FLEETWRIGHT_ACTIONS_REPOS),
        // A LIST now: a runner repository has one workflow per operating
        // system, and pinning one of them would stop the other three admitting
        // a host. A single value still works and means a list of one.
        workflowRef: splitList(process.env.FLEETWRIGHT_ACTIONS_WORKFLOW),
      });
      if (!admission) {
        return json(res, 503, {
          ok: false,
          error: { code: 'not_configured' },
          text:
            'This coordinator does not admit CI runners from here. An operator sets FLEETWRIGHT_ACTIONS_REPOS, ' +
            'or a runner is dispatched by the fleet from somebody’s own runner repository.',
        });
      }

      let job;
      try {
        job = await verifyActionsToken(String(body?.token || ''), {
          // A constant both sides agree on, so a token minted for some other
          // service cannot be replayed here. The workflow asks GitHub for a
          // token with this audience; anything else fails the check before a
          // repository is even looked at.
          audiences: audiences.length ? audiences : [...DEFAULT_ACTIONS_AUDIENCES],
          repositories: admission.repositories,
          workflowRef: admission.workflowRef,
        });
      } catch (e) {
        return json(res, 403, { ok: false, error: { code: 'bad_token' }, text: /** @type {Error} */ (e).message });
      }

      // THE HOST ID IS DERIVED, NOT ACCEPTED. A job that could choose its own
      // name could choose a permanent host's, and re-enrolment REPLACES a key —
      // so a workflow would be able to take over a real box. run_attempt is in
      // it because a re-run reuses run_id.
      const hostId = `gha-${job.repository.replace(/[^A-Za-z0-9]+/g, '-')}-${job.runId}-${job.runAttempt}`;

      // WHOSE RUNNER IT IS, and this is deliberately NOT read from
      // configuration. An owners map in the coordinator's environment would
      // mean every person who wants a runner needs a deploy before they can
      // have one — which is the opposite of the thing being built.
      //
      // The claim is an ordinary enrolment code, and using it here changes what
      // it is FOR. It is no longer what admits the machine: the OIDC token did
      // that, cryptographically, before this line. It only says who the runner
      // belongs to — so a leaked one buys somebody the ability to give a fleet
      // member a free Mac, rather than the ability to put a machine in a fleet.
      //
      // A claim is REQUIRED. An unowned temporary host is one everybody sees
      // and nobody is responsible for, and "I cannot tell whose this is" is not
      // the same fact as "it belongs to nobody".
      // A REUSABLE TOKEN, because a claim has to live in a repository or
      // organisation secret and be spent on every run. A single-use code cannot
      // do that job — the second run of any workflow would fail.
      //
      // It grants nothing on its own. The machine was admitted by GitHub's
      // token before this line; all this answers is whose runner it is. So a
      // leaked one lets somebody attribute a runner to a fleet member — from a
      // repository they must already be able to run workflows in — rather than
      // put a machine in the fleet or call the API as anybody.
      // TWO CREDENTIALS ANSWER THE SAME QUESTION, and which one arrived says
      // how the run was started.
      //
      // A TICKET means this fleet dispatched the run: it was minted for one
      // verified person at that moment, it is single-use, and it expires in
      // minutes. That is the self-service path — nothing is stored in the
      // repository at all, and the owner was known before the job existed.
      //
      // A RUNNER TOKEN means somebody ran the workflow themselves, with the
      // reusable secret the repository holds. Kept, and first-class: dispatching
      // needs a permanent host with GitHub connected, and pressing Run workflow
      // needs neither.
      //
      // The prefix decides which store is asked, so one can never be accepted
      // in place of the other by a check somebody forgot — and the refusal
      // below is one sentence covering both, because a job cannot act on the
      // difference and whoever is guessing should not be told which it was.
      const presented = String(body?.claim || '');
      const redeemed = RunnerTickets.looksLikeTicket(presented)
        ? await this.core.runnerTickets.redeem(presented)
        : null;
      // Spent from the wrong repository is no ticket — see the Worker's copy.
      const ticket = redeemed && CoordinatorCore.ticketFitsJob(redeemed, job) ? redeemed : null;
      const claim = ticket || redeemed ? null : await this.core.runnerTokens.verify(presented);
      const owner = ticket ? ticket.owner : claim?.email ? claim.email.toLowerCase() : null;
      if (!owner) {
        // Spent tickets are gone from the store, so this ALSO persists the
        // redemption of one that failed downstream — the safe failure is "ask
        // for another runner", never "try that value again".
        this.saveState();
        return json(res, 403, {
          ok: false,
          error: { code: 'unclaimed' },
          text:
            'That claim is not one this fleet issued, has been revoked, or — for a dispatch ticket — ' +
            'has already been spent or expired. Ask for the runner again, or mint a runner token in the ' +
            'app under Hosts → Runner tokens and put it in the repository or organisation secret the ' +
            'workflow reads.',
        });
      }

      const result = await this.core.hostIds.enrol({
        hostId,
        publicJwk: body?.publicJwk,
        enrolledBy: `actions:${job.repository}`,
        owner,
        ephemeral: true,
        // Which claim, and who started the job — see the Worker's copy.
        admittedBy: ticket ? 'ticket' : 'runner-token',
        actorId: job.actorId,
        // WHICH RUN, so its owner can end it early (`endrunner`).
        runId: job.runId,
      });
      this.saveState();
      if (!result.ok || !result.host) {
        // A FULL FLEET IS NOT A BAD REQUEST. Collapsing every enrolment refusal
        // to `bad_request` would tell somebody their pin or their key was
        // malformed when what actually happened is that this fleet has no room
        // left, sending them to debug the one thing that was fine.
        // `hosts_full` is the fleet's room, `person_full` this person's share of it.
        const full = 'code' in result ? result.code : null;
        return json(res, full ? 507 : 400, { ok: false, error: { code: full ?? 'bad_request' }, text: result.error });
      }
      // The session they asked for with it, started on its first health frame.
      if (ticket) this.core.noteRunnerEnrolled(result.host.hostId, ticket);
      this.core.record({
        event: 'host.enrolled',
        hostId: result.host.hostId,
        fingerprint: result.host.fingerprint,
        // Whose runner, as the actor, so only they and an admin see it, as the
        // Worker's copy records it.
        actor: owner,
        text: `a runner from ${job.repository} (${job.workflowRef}) enrolled itself`,
      });
      return json(res, 200, { ok: true, hostId, fingerprint: result.host.fingerprint, ephemeral: true });
    }

    if (p === '/api/enroll/host' && req.method === 'POST') {
      const body = await readJson(req);
      const wanted = String(body?.hostId || '');
      const spent = await this.core.enrollment.redeem(String(body?.code || ''), 'host', wanted);
      if (!spent.ok) {
        this.saveState(); // a spent code must not survive a restart
        return json(res, 403, { ok: false, error: { code: 'bad_code' }, text: spent.reason });
      }

      const result = await this.core.hostIds.enrol({
        hostId: wanted,
        publicJwk: body?.publicJwk,
        enrolledBy: spent.entry.actor,
        // "Since they are ephemeral they belong to the user whose token started
        // em." The pin IS that token: it was minted by one person, for one
        // machine, and the actor travelled with it all along. Only recorded for
        // an ephemeral host — a permanent box is the fleet's, and one person
        // owning it would mean nobody else could work.
        owner: spent.entry.ephemeral ? emailOf(spent.entry.actor) : null,
        readmit: spent.entry.readmit,
        boundToThisHost: Boolean(spent.entry.hostId),
        // EPHEMERAL WAS DROPPED HERE TOO. The mint kept it, hostConnected read it
        // back off the record, and this call in between never wrote it — so
        // every pin-minted runner was enrolled permanent, and the retirement
        // that fires on disconnect never fired. test/enroll-ephemeral.test.js
        // now enrols one and reads the record.
        ephemeral: Boolean(spent.entry.ephemeral),
      });
      // Saved either way: the code was spent above whether or not the key that
      // arrived with it was any good, and a spent code that comes back after a
      // restart is a second host nobody minted.
      this.saveState();
      if (!result.ok || !result.host) {
        // A FULL FLEET IS NOT A BAD REQUEST. Collapsing every enrolment refusal
        // to `bad_request` would tell somebody their pin or their key was
        // malformed when what actually happened is that this fleet has no room
        // left, sending them to debug the one thing that was fine.
        const full = 'code' in result ? result.code : null;
        return json(res, full ? 507 : 400, { ok: false, error: { code: full ?? 'bad_request' }, text: result.error });
      }
      // Whose pin it was, as the actor — see the Worker's copy.
      this.core.record({ event: 'host.enrolled', hostId: result.host.hostId, fingerprint: result.host.fingerprint, actor: emailOf(spent.entry.actor) });

      // A re-enrolment REPLACES the key, and the machine holding the old one may
      // still be connected on this name. Two machines as one host is the worst
      // shape this can take: the old one keeps answering intents addressed to a
      // name whose key it no longer holds. Same close the Worker does.
      if (result.replaced) this.connections.get(result.host.hostId)?.close(1008, 're-enrolled');
      return json(res, 200, {
        ok: true,
        hostId: result.host.hostId,
        fingerprint: result.host.fingerprint,
        replaced: result.replaced,
        text: result.readmitted
          ? `Readmitted ${result.host.hostId}, which had been revoked.`
          : result.replaced
            ? `Re-enrolled ${result.host.hostId}. The previous key no longer works.`
            : `Enrolled ${result.host.hostId}.`,
      });
    }

    // Signing in: the one route that takes an identity token rather than a
    // fleet credential, because it is where a fleet credential comes from.
    // Identical in shape to the Worker's — the apps must not be able to tell
    // which coordinator they are talking to.
    if (p === '/api/session' && req.method === 'POST') {
      const body = await readJson(req);
      // The same four checks the remote MCP sign-in makes, from the same
      // function. Two copies of an allowlist is one that gets fixed once.
      const who = await this.#identify(String(body?.idToken || ''));
      if (!who.ok) return json(res, who.status, { ok: false, error: { code: who.code }, text: who.text });

      const issued = await this.core.issueClient(who, body?.deviceName ? String(body.deviceName) : undefined);
      // 507 BEFORE THE SPREAD, because `{ ok: true, ...issued }` would send a
      // refusal out as an HTTP 200 whose `ok` happens to be false and whose
      // `token` is missing — and a phone that reads the status rather than the
      // body would store `undefined` as its credential.
      if ('ok' in issued && issued.ok === false) return json(res, 507, issued);
      this.saveState();
      return json(res, 200, { ok: true, ...issued });
    }

    // Apple's server-to-server notification.
    //
    // PUBLIC BY NECESSITY — Apple has no credential of ours, and the signature
    // on the JWT is the whole authentication. Anyone can POST here; only a
    // message signed by Apple, for our audience, does anything.
    //
    // It answers 200 to everything it can parse, including notifications it
    // ignores, because Apple retries on failure and there is nothing to gain
    // from making it retry a message we understood and did not act on.
    if (p === '/apple/notifications' && req.method === 'POST') {
      const body = await readJson(req);
      const audiences = splitList(process.env.FLEETWRIGHT_AUTH_AUDIENCES);
      if (!audiences.length) return json(res, 503, { ok: false, text: 'no audience configured' });
      try {
        const note = await verifyAppleNotification(String(body?.payload || ''), { audiences });
        if (isWithdrawal(note.type) && (note.sub || note.email)) {
          const r = this.core.withdrawnAtApple(note, note.type);
          if (r.revoked) this.saveState();
          for (const hostId of r.hosts) this.connections.get(hostId)?.close(1008, 'revoked');
        }
        return json(res, 200, { ok: true });
      } catch (e) {
        this.log.warn(`apple notification refused: ${/** @type {Error} */ (e).message}`);
        return json(res, 401, { ok: false, text: 'that notification did not verify' });
      }
    }

    if (p === '/api/host/challenge' && req.method === 'POST') {
      const body = await readJson(req);
      return json(res, 200, { ok: true, nonce: await this.core.hostIds.challenge(String(body?.hostId || '')) });
    }

    if (p === '/api/host/verify' && req.method === 'POST') {
      const body = await readJson(req);
      const outcome = await this.core.hostIds.prove(
        String(body?.hostId || ''),
        String(body?.proof || ''),
        String(body?.nonce || ''),
      );
      if (!outcome.ok) return json(res, 401, { ok: false, text: outcome.reason });
      return json(res, 200, { ok: true, hostId: outcome.host.hostId, fingerprint: outcome.host.fingerprint });
    }

    // THE PROVIDER CALLBACKS, the same as the Worker's: no fleet credential,
    // so they finish nothing. Each answers a page that hands the code and
    // state to the app or to `/me`, which finishes with POST /api/oauth/finish
    // behind the gate. Both coordinators serve them, because a client that
    // works against one and not the other is exactly what openapi.json exists
    // to prevent.
    if ((p === '/oauth/github/callback' || p === '/oauth/github/relayed' || p === '/oauth/cloudflare/callback') && req.method === 'GET') {
      const q = url.searchParams;
      const result =
        p === '/oauth/cloudflare/callback'
          ? { ...this.core.cloudflareCallback({ code: q.get('code'), state: q.get('state') }), provider: 'cloudflare' }
          : p === '/oauth/github/relayed'
            ? this.core.relayedGithubCallback({ state: q.get('state'), sealed: q.get('sealed'), error: q.get('error') })
            : this.core.githubCallback({ code: q.get('code'), state: q.get('state'), setupAction: q.get('setup_action') });
      res.writeHead(result.ok ? 200 : 400, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      });
      res.end(callbackPage(result));
      return undefined;
    }

    // --- the remote MCP endpoint --------------------------------------------
    //
    // ABOVE THE TOKEN GATE, and every route here has to be. Discovery is what a
    // client reads before it holds any credential; the sign-in page is a
    // browser with none; and `/mcp` ITSELF must reach its own handler
    // unauthenticated, because the 401 it returns carries the WWW-Authenticate
    // header naming where to sign in. The gate's generic 401 would leave the
    // endpoint looking broken rather than protected, and that header is where
    // the whole flow starts.
    //
    // isMcpPath FIRST, and the body only after. Reading it to decide would
    // consume the stream for every other POST on this coordinator.
    if (isMcpPath(p)) {
      const answer = await mcpRoutes(
        {
          method: req.method || 'GET',
          path: p,
          origin: publicOrigin(req),
          query: url.searchParams,
          body: req.method === 'POST' ? await readMcpBody(req) : null,
          authorization: req.headers.authorization || null,
          // See the Worker's copy.
          headers: { get: (/** @type {string} */ name) => { const v = req.headers[name.toLowerCase()]; return v === undefined ? null : Array.isArray(v) ? v.join(', ') : v; } },
        },
        this.#mcpDeps(),
      );
      if (answer) {
        sendMcp(res, answer);
        return undefined;
      }
    }

    // --- the member page ----------------------------------------------------
    //
    // ABOVE THE TOKEN GATE, like the MCP routes and for a simpler reason: it is
    // a form and a stylesheet, with no state, no credential and no fleet lookup
    // behind it. An anonymous caller gets a sign-in button, which is the point
    // — a person invited to this fleet with no phone has no other way in.
    if (isMemberPath(p)) {
      const answer = memberRoutes({ method: req.method || 'GET', path: p }, {
        fleet: inviteFleetName(),
        signIn: signInFromEnv(),
      });
      if (answer) {
        res.writeHead(answer.status, {
          'content-type': answer.contentType,
          'cache-control': 'no-store',
          ...(answer.headers || {}),
        });
        res.end(answer.body);
        return undefined;
      }
    }

    // Two ways to be allowed past here, and they are not the same thing.
    //
    // A per-device credential is the everyday one: issued at sign-in, named
    // after the person who holds it, revocable on its own. The admin token is
    // break-glass — it can stop every session in the fleet — and exists to mint
    // the first pin and to get back in when nothing else works.
    const presented = credentialFrom(req.headers.authorization, url);
    let client = null;
    if (isClientCredential(presented)) {
      client = await this.core.clients.verify(presented);
      if (!client) {
        return json(res, 401, { ok: false, error: { code: 'unauthorised' }, text: 'That device credential is not valid.' });
      }
    } else if (this.apiToken && !safeEqual(presented, this.apiToken)) {
      return json(res, 401, { ok: false, error: { code: 'unauthorised' }, text: 'a token is required' });
    } else if (!this.apiToken && presented) {
      // Nothing configured and something presented: refuse rather than wave it
      // through, or a fleet that forgot to set a token looks authenticated.
      return json(res, 401, { ok: false, error: { code: 'unauthorised' }, text: 'this coordinator has no admin token set' });
    }
    // Viewing as a member: the same rule as the Worker, from the same helper.
    const isAdmin = client ? Boolean(client.admin) : true;
    if (client?.admin && viewsAsMember(String(req.headers['x-fleetwright-view'] ?? ''))) client = { ...client, admin: false };

    // The destructive routes, checked BEFORE any of them run. The first version
    // of this sat further down the file, after the /api/hosts/ DELETE handler
    // it was supposed to guard, so it never fired — a check placed after the
    // thing it guards, which is on this project's own review checklist.
    //
    // A device credential needs the admin bit; the
    // break-glass token always passes, because it is what you use when the
    // admin's phone is the thing that got lost.
    if (DESTRUCTIVE.test(p) && req.method === 'DELETE' && client && !client.admin) {
      return json(res, 403, {
        ok: false,
        error: { code: 'not_admin' },
        text: 'Removing machines and other people\u2019s devices needs an admin credential on this fleet.',
      });
    }

    // INVITING IS ADMIN, IN EVERY DIRECTION — reading the list included,
    // because a list of who has been invited is a list of colleagues, and a
    // member has no reason to hold one. An invited person is a member and
    // cannot invite anybody else; otherwise "invite" would be a way to hand out
    // the fleet, one step removed. See src/fleet/coordinator/invites.js.
    if (p.startsWith('/api/invites') && client && !client.admin) {
      return json(res, 403, {
        ok: false,
        error: { code: 'not_admin' },
        text: 'Inviting people to this fleet needs an admin credential.',
      });
    }

    if (p === '/api/invites' && req.method === 'GET') {
      return json(res, 200, { ok: true, invites: this.core.invites.list() });
    }

    if (p === '/api/invites' && req.method === 'POST') {
      const body = await readJson(req);
      const r = this.core.invites.add(String(body?.email || ''), {
        invitedBy: client?.email || 'admin',
        note: body?.note ? String(body.note) : null,
      });
      if (r.ok) this.saveState();
      // BEST EFFORT, AND SAID EITHER WAY. The list is the authority and the
      // mail is a courtesy: an invitation whose email bounced is still an
      // invitation, which is why `add` has already succeeded by here. What the
      // reply must not do is imply an email went when it did not — the whole
      // point of sending one is that the person knows which address to use.
      const posted = r.ok
        ? await sendInvite(this.core.mailer, {
          email: r.invite?.email ?? '',
          fleet: inviteFleetName(),
          invitedBy: client?.email || 'admin',
          note: r.invite?.note ?? null,
          apps: inviteApps(),
          // WHERE THIS COORDINATOR ACTUALLY IS, not where the admin's request
          // reached it. `publicOrigin(req)` is built from a header the caller
          // chose, and this address goes in an email to somebody who has never
          // seen this fleet — a spoofed Host would send them to sign in
          // somewhere else. selfOrigin is configuration.
          origin: this.selfOrigin || null,
        })
        : { sent: false, why: 'not invited' };
      const text = r.ok
        ? `${r.message}${posted.sent ? '\nAn email is on its way to them.' : `\nNo email sent — ${posted.why}. Send them the app yourself.`}`
        : r.message;
      return json(res, r.ok ? 200 : 400, { ...r, text, invites: this.core.invites.list() });
    }

    // The address in the body, as adding one sends it; the path form stays
    // for a phone that still sends it. See the Worker's copy for why.
    if ((p === '/api/invites' || p.startsWith('/api/invites/')) && req.method === 'DELETE') {
      const inPath = p.startsWith('/api/invites/') ? decodeURIComponent(p.slice('/api/invites/'.length)) : '';
      const body = inPath ? null : await readJson(req);
      const r = this.core.invites.remove(inPath || String(body?.email || ''));
      if (r.ok) this.saveState();
      return json(res, r.ok ? 200 : 404, { ...r, invites: this.core.invites.list() });
    }

    if (p === '/api/hosts' && req.method === 'GET') {
      // core.snapshot(), the same call the Worker makes, so the two
      // coordinators answer in the SAME SHAPE. They did not: this returned
      // {ok, hosts} while the Worker returned {ok, protocol, hosts, devices,
      // events}. A client that works against one and not the other makes
      // "the same code runs in both places" false in the only place a client
      // can see — and the apps have to hold both shapes in their head.
      // WHO IS ASKING. This route used to answer the same for everybody,
      // which meant the visibility filter on `list` was enforced one route
      // over while this one returned every session on every box.
      return json(res, 200, { ok: true, ...this.core.snapshot(requesterFor(client)) });
    }

    // The event ring. The Worker has had this since push was built and the Node
    // coordinator never did — the fifth parity gap on this branch, and the one
    // that made the case for openapi.json: it was found by listing both route
    // tables side by side, in about ten seconds, after four others had been
    // found the hard way.
    if (p === '/api/events' && req.method === 'GET') {
      return json(res, 200, { ok: true, events: this.core.recentEvents(requesterFor(client)) });
    }

    if (p === '/api/hosts/enrolled' && req.method === 'GET') {
      return json(res, 200, { ok: true, hosts: this.core.enrolledHostsFor(requesterFor(client)) });
    }

    if (p.startsWith('/api/hosts/') && req.method === 'DELETE') {
      const hostId = decodeURIComponent(p.slice('/api/hosts/'.length));
      // Revoking twice is agreement, not an error. This used to answer 404
      // "is not enrolled" for a host that IS enrolled and revoked — so a person
      // whose first tap seemed not to work (the list bug in hosts.js) tapped
      // again and was told the host did not exist, while still looking at it.
      const existing = this.core.hostIds.hosts.get(hostId);
      if (existing?.revokedAt) {
        return json(res, 200, { ok: true, text: `${hostId} was already revoked.` });
      }
      const gone = this.core.revokeHost(hostId);
      if (gone) {
        // Revoked AND disconnected. A revoked host holding a live socket is
        // still in the fleet until something closes it.
        this.connections.get(hostId)?.close(1008, 'revoked');
        this.saveState();
      }
      return json(res, gone ? 200 : 404, {
        ok: gone,
        text: gone ? `${hostId} is revoked and disconnected.` : `${hostId} is not enrolled.`,
      });
    }


    // Same as the Worker: the flag the destructive-route guard reads.
    if (p === '/api/me' && req.method === 'GET') {
      return json(res, 200, { ok: true, email: client?.email ?? null, admin: isAdmin, viewing: client && !client.admin ? 'member' : 'admin' });
    }

    // What still uses a moved fleet's old address — see the Worker's copy.
    // One fleet here, which has nowhere to have moved from.
    if (p === '/api/moving' && req.method === 'GET') {
      if (!isAdmin) return json(res, 403, { ok: false, error: { code: 'not_admin' }, text: "What still uses this fleet's old address is for its admins to see." });
      return json(res, 200, { ok: true, moved: false });
    }

    // A fleet's deletion and the GitHub organizations it mints into belong to
    // a fleet of its own on a coordinator that holds several (fleet-do.js,
    // lifecycle.js, mint-owners.js). One fleet here, which has no operator
    // and whose list is the setting: the Worker's single-mode answers.
    if (p === '/api/tenant/deletion' && req.method === 'GET') return json(res, 200, { ok: true, applies: false });
    if ((p === '/api/tenant/deletion' || p === '/api/tenant/delete-request') && (req.method === 'POST' || req.method === 'DELETE')) {
      if (!isAdmin) return json(res, 403, { ok: false, error: { code: 'not_admin' }, text: 'Deleting this fleet is for its admins to ask for, confirm or cancel.' });
      return json(res, 409, { ok: false, error: { code: 'no_operator' }, text: 'This fleet runs on a coordinator of its own, so it has no operator.' });
    }
    if ((p === '/api/github/orgs' && (req.method === 'GET' || req.method === 'POST')) || (p.startsWith('/api/github/orgs/') && req.method === 'DELETE')) {
      if (!isAdmin) return json(res, 403, { ok: false, error: { code: 'not_admin' }, text: 'The organizations this fleet mints into are for its admins to change.' });
      if (req.method === 'GET') return json(res, 200, { ok: true, applies: false });
      return json(res, 409, { ok: false, error: { code: 'legacy_fleet' }, text: 'This fleet’s organizations are FLEETWRIGHT_GITHUB_MINT_OWNERS, set where the coordinator is deployed, and a deploy is what changes them.' });
    }

    // Operator access belongs to a coordinator that holds several fleets
    // (fleet-do.js, operator.js): one fleet here, which has no operator, and
    // says so rather than "off".
    if (p === '/api/operator' && req.method === 'GET') return json(res, 200, { ok: true, applies: false });
    if (p === '/api/operator' && (req.method === 'POST' || req.method === 'DELETE')) {
      if (!isAdmin) return json(res, 403, { ok: false, error: { code: 'not_admin' }, text: 'Turning operator access on or off is for this fleet’s admins.' });
      return json(res, 409, { ok: false, error: { code: 'no_operator' }, text: 'This fleet runs on a coordinator of its own, so it has no operator.' });
    }
    if (p === '/api/operator/audit' && req.method === 'GET') {
      if (!isAdmin) return json(res, 403, { ok: false, error: { code: 'not_admin' }, text: 'What the operator did is for this fleet’s admins to read.' });
      return json(res, 200, { ok: true, rows: [], more: false });
    }

    // Finishing a provider sign-in, for the person who started it: the
    // Worker's route, from the same core method.
    if (p === '/api/oauth/finish' && req.method === 'POST') {
      const body = await readJson(req);
      const r = await this.core.finishAuthorization({
        provider: body?.provider,
        code: body?.code,
        state: body?.state,
        sealed: body?.sealed,
        origin: `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host || 'localhost'}`,
        requester: requesterFor(client),
      });
      return json(res, r.ok ? 200 : 400, r);
    }

    if (p === '/api/clients' && req.method === 'GET') {
      return json(res, 200, { ok: true, clients: this.core.clientsFor(requesterFor(client)) });
    }

    if (p.startsWith('/api/clients/') && req.method === 'DELETE') {
      const id = p.slice('/api/clients/'.length);
      const { revoked, devices, hosts } = this.core.revokeClient(id);
      if (revoked || devices) this.saveState();
      for (const hostId of hosts) this.connections.get(hostId)?.close(1008, 'revoked');
      return json(res, revoked ? 200 : 404, {
        ok: revoked,
        text: revoked
          ? `Revoked${devices ? `, and stopped ${devices} push registration${devices === 1 ? '' : 's'}` : ''}.`
          : 'No such client, or already revoked.',
      });
    }

    if (p === '/api/enroll' && req.method === 'GET') {
      return json(res, 200, { ok: true, codes: this.core.pinsFor(requesterFor(client)) });
    }

    // Join tokens — see the Worker's copy. This coordinator publishes no
    // installer, so a token minted here comes with no line to carry it.
    if (p === '/api/join-tokens' && req.method === 'POST') {
      const answer = await this.core.mintJoinToken({ requester: requesterFor(client), body: await readJson(req), origin: this.selfOrigin, installUrl: null });
      if (answer.status === 200) this.saveState();
      return json(res, answer.status, answer.body);
    }
    if (p === '/api/join-tokens' && req.method === 'GET') {
      return json(res, 200, { ok: true, tokens: this.core.joinTokensFor(requesterFor(client)) });
    }
    if (p.startsWith('/api/join-tokens/') && req.method === 'DELETE') {
      const gone = this.core.cancelJoinToken(decodeURIComponent(p.slice('/api/join-tokens/'.length)), requesterFor(client));
      if (gone) this.saveState();
      return json(res, gone ? 200 : 404, {
        ok: gone,
        text: gone ? 'Cancelled. That join token no longer works.' : 'No such join token waiting: it was used, it expired, or it is not yours.',
      });
    }

    // Withdrawing one — see the Worker's copy.
    if (p.startsWith('/api/enroll/') && req.method === 'DELETE') {
      const gone = this.core.cancelPin(decodeURIComponent(p.slice('/api/enroll/'.length)), requesterFor(client));
      if (gone) this.saveState();
      return json(res, gone ? 200 : 404, {
        ok: gone,
        text: gone ? 'Cancelled. That pin no longer works.' : 'No such pin waiting: it was used, it expired, or it is not yours.',
      });
    }

    // Runner tokens: reusable, revocable, and powerless on their own.
    //
    // Lives in a GitHub secret — organisation-wide or per repository — so it is
    // spent on every run rather than once. Which of those you choose decides
    // who the runners belong to: an ORGANISATION secret means every runner from
    // that org belongs to whoever minted the token, and a REPOSITORY (or
    // environment) secret lets different repositories belong to different
    // people. The fleet cannot tell the difference and does not need to.
    // Each person's own runner repository — see the Worker's copy.
    // Machines kept ready \u2014 see the Worker's copy.
    if (p === '/api/vm-standby') {
      if (!client?.email) {
        return json(res, 403, { ok: false, error: { code: 'not_signed_in' }, text: 'Sign in first \u2014 machines are kept ready for a person.' });
      }
      if (req.method === 'PUT') {
        const body = await readJson(req);
        const r = await this.core.setVmStandby(requesterFor(client), body);
        return json(res, r.ok ? 200 : /** @type {any} */ (r).error?.code === 'bad_params' ? 400 : 422, r);
      }
    }

    // The pool's own machines waiting on you — see the Worker's copy.
    if (p === '/api/holders' || p.startsWith('/api/holders/')) {
      if (!client?.email) {
        return json(res, 403, { ok: false, error: { code: 'not_signed_in' }, text: 'Sign in first \u2014 a pool\u2019s own machine waits on the person who made it.' });
      }
      if (p === '/api/holders' && req.method === 'GET') return json(res, 200, { ok: true, holders: this.core.holdersFor(requesterFor(client)) });
      const m = /^\/api\/holders\/([^/]+)\/(approve|decline)$/.exec(p);
      if (m && req.method === 'POST') {
        const body = await readJson(req);
        const hostId = decodeURIComponent(m[1]);
        const answer = m[2] === 'approve' ? await this.core.approveHolder(requesterFor(client), hostId, body) : this.core.declineHolder(requesterFor(client), hostId, body);
        this.saveState();
        return json(res, answer.status, answer.body);
      }
    }

    // Each person's linked repositories — see the Worker's copy.
    if (p === '/api/linked-repos' || p.startsWith('/api/linked-repos/')) {
      if (!client?.email) {
        return json(res, 403, { ok: false, error: { code: 'not_signed_in' }, text: 'Sign in first — a linked repository belongs to a person.' });
      }
      const role = p === '/api/linked-repos' ? null : decodeURIComponent(p.slice('/api/linked-repos/'.length));
      if (role === null && req.method === 'GET') return json(res, 200, this.core.linkedReposFor(requesterFor(client)));
      if (role !== null && req.method === 'PUT') {
        const body = await readJson(req);
        const r = await this.core.setLinkedRepo(requesterFor(client), role, body?.repo);
        return json(res, r.ok ? 200 : /** @type {any} */ (r).error?.code === 'bad_params' ? 400 : 422, r);
      }
      if (role !== null && req.method === 'DELETE') {
        const r = this.core.clearLinkedRepo(requesterFor(client), role);
        return json(res, r.ok ? 200 : 400, r);
      }
    }

    // The organization's members — see the Worker's copy.
    if (p === '/api/members' || p.startsWith('/api/members/')) {
      const answer = await membersRoute(this.core, req.method, p, requesterFor(client), () => readJson(req));
      if (answer) return json(res, answer.status, answer.body);
    }

    // The fleet's tasks — see the Worker's copy.
    if (p === '/api/tasks' || p.startsWith('/api/tasks/')) {
      const answer = await tasksRoute(this.core, req.method, p, url.searchParams, requesterFor(client), () => readJson(req));
      if (answer) return json(res, answer.status, answer.body);
    }

    // MCP tasks — see the Worker's copy.
    if (p === '/api/mcp/tasks' || p.startsWith('/api/mcp/tasks/')) {
      const answer = await mcpTasksRoute(this.core, req.method ?? 'GET', p, requesterFor(client), () => readJson(req));
      if (answer) return json(res, answer.status, answer.body);
    }

    // What members have spent and the approvals a start waits on — see the Worker's copy.
    if (p === '/api/budgets' || p.startsWith('/api/budgets/') || p === '/api/approvals' || p.startsWith('/api/approvals/')) {
      const answer = await budgetsRoute(this.core, req.method ?? 'GET', p, requesterFor(client), () => readJson(req));
      if (answer) return json(res, answer.status, answer.body);
    }

    // Who may sign in and the fleet's name — see the Worker's copy. One
    // fleet here, so both are read from the environment and not changed.
    if (p === '/api/settings' || p.startsWith('/api/settings/')) {
      const answer = await settingsRoute(this.core, req.method ?? 'GET', p, requesterFor(client), () => readJson(req));
      if (answer) return json(res, answer.status, answer.body);
    }

    // Which member a task goes to — see the Worker's copy.
    if (p === '/api/routing') {
      const answer = await routingRoute(this.core, req.method ?? 'GET', p, requesterFor(client), () => readJson(req));
      if (answer) return json(res, answer.status, answer.body);
    }

    // What sessions started by sessions run on — see the Worker's copy.
    if (p === '/api/spawning') {
      const answer = await spawningRoute(this.core, req.method ?? 'GET', p, requesterFor(client), () => readJson(req));
      if (answer) return json(res, answer.status, answer.body);
    }

    // What a person signed for the fleet to do in their name — the Worker's
    // listing, which a person's app reads.
    if (p === '/api/delegations' && req.method === 'GET') {
      return json(res, 200, { ok: true, delegations: this.core.delegationsFor(requesterFor(client), { pairs: url.searchParams.get('pairs') === '1' }) });
    }

    if (p === '/api/runner-repo') {
      if (!client?.email) {
        return json(res, 403, { ok: false, error: { code: 'not_signed_in' }, text: 'Sign in first — a runner repository belongs to a person.' });
      }
      if (req.method === 'GET') return json(res, 200, this.core.runnerRepoFor(requesterFor(client)));
      if (req.method === 'PUT') {
        const body = await readJson(req);
        const r = await this.core.setRunnerRepo(requesterFor(client), body?.repo);
        return json(res, r.ok ? 200 : /** @type {any} */ (r).error?.code === 'bad_params' ? 400 : 422, r);
      }
      if (req.method === 'DELETE') return json(res, 200, this.core.clearRunnerRepo(requesterFor(client)));
    }

    // A device signing in to GitHub itself — see the Worker's copy.
    if (p === '/api/github/device') {
      if (!client?.email) {
        return json(res, 403, { ok: false, error: { code: 'not_signed_in' }, text: 'Sign in first — a GitHub sign-in belongs to a person.' });
      }
      if (req.method === 'GET') {
        const r = this.core.githubDeviceStart(`${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host || 'localhost'}`);
        return json(res, r.ok ? 200 : 503, r);
      }
      if (req.method === 'POST') {
        const r = await this.core.githubDeviceToken(requesterFor(client), await readJson(req));
        return json(res, r.ok ? 200 : /** @type {any} */ (r).error?.code === 'bad_params' ? 400 : 422, r);
      }
    }

    // A device signing in to Cloudflare for its vault, and the vault itself — see the Worker's copy.
    if (p === '/api/cloudflare/device' && req.method === 'GET') {
      if (!client?.email) {
        return json(res, 403, { ok: false, error: { code: 'not_signed_in' }, text: 'Sign in first — a Cloudflare sign-in belongs to a person.' });
      }
      const r = this.core.cloudflareDeviceStart(`${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host || 'localhost'}`);
      return json(res, r.ok ? 200 : 503, r);
    }
    if (p === '/api/vault' && req.method === 'POST') {
      if (!client?.email) {
        return json(res, 403, { ok: false, error: { code: 'not_signed_in' }, text: 'Sign in first — a vault belongs to a person.' });
      }
      const r = await this.core.vaultDevice(requesterFor(client), await readJson(req));
      return json(res, r.ok ? 200 : /** @type {any} */ (r).error?.code === 'bad_params' ? 400 : 422, r);
    }

    // Start a runner from your own device — see the Worker's copy.
    if (p === '/api/runners/dispatch' && req.method === 'POST') {
      if (!client?.email) {
        return json(res, 403, { ok: false, error: { code: 'not_signed_in' }, text: 'Sign in first — a runner belongs to a person.' });
      }
      const origin = `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host || 'localhost'}`;
      const r = await this.core.prepareRunnerDispatch(requesterFor(client), await readJson(req), origin);
      return json(res, r.ok ? 200 : /** @type {any} */ (r).error?.code === 'bad_params' ? 400 : 422, r);
    }

    // Ending a runner of yours from your own device — see the Worker's copy.
    if (p === '/api/runners/cancel' && req.method === 'POST') {
      if (!client?.email) {
        return json(res, 403, { ok: false, error: { code: 'not_signed_in' }, text: 'Sign in first — a runner belongs to a person.' });
      }
      const r = await this.core.prepareRunnerCancel(requesterFor(client), await readJson(req));
      return json(res, r.ok ? 200 : /** @type {any} */ (r).error?.code === 'bad_params' ? 400 : 422, r);
    }

    // Your Claude login, for your own runners — see the Worker's copy.
    if (p === '/api/claude-login') {
      if (!client?.email) {
        return json(res, 403, { ok: false, error: { code: 'not_signed_in' }, text: 'Sign in first — a Claude login belongs to a person.' });
      }
      if (req.method === 'GET') {
        const r = await this.core.claudeLoginKey();
        return json(res, r.ok ? 200 : 503, r);
      }
      if (req.method === 'PUT') {
        const r = await this.core.depositClaudeLogin(requesterFor(client), await readJson(req));
        return json(res, r.ok ? 200 : /** @type {any} */ (r).error?.code === 'bad_params' ? 400 : 422, r);
      }
    }

    // A relay through the phone is a WebSocket, answered by the upgrade
    // handler above; a plain GET is told so, in the Worker's words.
    if (p === '/api/xosetup/relay' && req.method === 'GET') {
      if (!client?.email) {
        return json(res, 403, { ok: false, error: { code: 'not_signed_in' }, text: 'A relay is carried by the phone of a signed-in person.' });
      }
      return json(res, 426, { ok: false, error: { code: 'upgrade_required' }, text: 'A relay is a WebSocket: ask for an upgrade.' });
    }

    // A console from away is a WebSocket too, answered by the upgrade handler.
    if (p === '/api/xoconsole/tunnel' && req.method === 'GET') {
      if (!client?.email) {
        return json(res, 403, { ok: false, error: { code: 'not_signed_in' }, text: 'A console from away is opened by the phone of a signed-in person.' });
      }
      return json(res, 426, { ok: false, error: { code: 'upgrade_required' }, text: 'A console from away is a WebSocket: ask for an upgrade.' });
    }

    // A page through a machine is a WebSocket too, answered by the upgrade handler.
    if (p === '/api/browse' && req.method === 'GET') {
      if (!client?.email) {
        return json(res, 403, { ok: false, error: { code: 'not_signed_in' }, text: 'A page through a machine is opened by the phone of a signed-in person.' });
      }
      return json(res, 426, { ok: false, error: { code: 'upgrade_required' }, text: 'A page through a machine is a WebSocket: ask for an upgrade.' });
    }

    // A Live Activity for a hypervisor setup — see the Worker's copy.
    if (p === '/api/xosetup/activity' && req.method === 'POST') {
      if (!client?.email) {
        return json(res, 403, { ok: false, error: { code: 'not_signed_in' }, text: 'Sign in first.' });
      }
      const r = this.core.registerSetupActivity(requesterFor(client), await readJson(req));
      return json(res, r.ok ? 200 : /** @type {any} */ (r).error?.code === 'bad_params' ? 400 : 422, r);
    }

    if (p === '/api/runner-tokens' && req.method === 'POST') {
      if (!client?.email) {
        return json(res, 403, { ok: false, text: 'Sign in first — a runner token belongs to a person.' });
      }
      const body = await readJson(req);
      const minted = await this.core.runnerTokens.issue(
        body?.name ? String(body.name) : 'a repository',
        // Counted per person, so one member cannot fill the store for everybody.
        { email: client.email },
      );
      // 507 rather than 400: the request is well formed and the fleet is out
      // of room, the same distinction the device store draws.
      if (minted.ok === false) return json(res, 507, minted);
      const { client: issued, token } = minted;
      // The email is the whole payload: it is what a runner is attributed to.
      issued.email = client.email.toLowerCase();
      this.saveState();
      // SHOWN ONCE, like every other secret this coordinator issues. There is
      // no endpoint that returns it again, because a token that can be read
      // back is one a compromised session can read back.
      return json(res, 200, { ok: true, id: issued.id, token, email: issued.email });
    }

    if (p === '/api/runner-tokens' && req.method === 'GET') {
      const mine = this.core.runnerTokens
        .list()
        .filter((t) => client?.admin || t.email === client?.email?.toLowerCase());
      return json(res, 200, { ok: true, tokens: mine });
    }

    if (p.startsWith('/api/runner-tokens/') && req.method === 'DELETE') {
      const id = p.slice('/api/runner-tokens/'.length);
      const found = this.core.runnerTokens.list().find((t) => t.id === id);
      // Somebody else's token is not yours to revoke, and saying "no such
      // token" rather than "not yours" keeps the endpoint from listing what
      // exists for anybody who can guess an id.
      if (!found || !(client?.admin || found.email === client?.email?.toLowerCase())) {
        return json(res, 404, { ok: false, text: 'No such runner token.' });
      }
      const gone = this.core.runnerTokens.revoke(id);
      this.saveState();
      return json(res, gone ? 200 : 404, { ok: gone, text: gone ? 'Revoked. Runs using it will no longer be attributed to you.' : 'No such runner token.' });
    }

    if (p === '/api/enroll' && req.method === 'POST') {
      const body = await readJson(req);
      const kind = body?.kind === 'device' ? 'device' : 'host';

      // AN UNAUTHENTICATED MINT IS LOOPBACK-ONLY, AND ONLY A PLAIN HOST PIN FOR
      // THIS BOX. This is the one place the Node coordinator was laxer than the
      // Worker, which 503s every request without a token (#353).
      //
      // A request that reached here with a device credential or the admin token
      // is the app, or break-glass, adding a machine, and mints as it always
      // has — from anywhere, for any host, host pin or device pin. But the
      // entrypoint allows NO admin token on loopback for testing
      // (bin/fleetwright-coordinator), and there a credential-less request
      // arrives with `client` null and nothing presented. Left open, anything
      // that could reach the port could mint a pin, and a pin admits a machine
      // to the fleet.
      //
      // So with no credential behind it: the coordinator must be bound to
      // loopback (a wide bind already forces an admin token at startup, which
      // makes this branch unreachable — this is that guarantee stated where it
      // is enforced rather than a file away), and it may mint only a fresh host
      // pin for the box in front of it. A device pin, a named or re-admit
      // hostId, or a chosen actor is minting for something other than "this
      // machine, enrolling itself", and wants a sign-in.
      const anonymous = client === null && this.apiToken === null;
      if (anonymous) {
        const loopbackBind = ['127.0.0.1', 'localhost', '::1'].includes(String(this.bindHost));
        if (!loopbackBind) {
          return json(res, 401, {
            ok: false,
            error: { code: 'unauthorised' },
            text: 'Minting an enrolment pin needs a signed-in credential or the admin token on this coordinator.',
          });
        }
        if (kind !== 'host' || (body?.hostId && String(body.hostId).trim()) || body?.readmit || body?.actor) {
          return json(res, 403, {
            ok: false,
            error: { code: 'forbidden' },
            text:
              'Without a credential this box mints only a plain host pin for itself. ' +
              'Sign in to mint a device pin, re-admit a named host, or set who it is for.',
          });
        }
      }

      // The account the box will run as, refused in the Worker's order and
      // before a pin exists (fleet-do.js says why that order). This
      // coordinator publishes no installer, so a valid account always ends
      // in 409: it has no line to carry it, and dropping it would install a
      // box that runs as somebody the person did not name.
      const named = body?.runAs !== undefined && body?.runAs !== null && body?.runAs !== '';
      if (kind === 'device' && named) {
        return json(res, 400, { ok: false, error: { code: 'bad_params' }, text: RUN_AS_DEVICE });
      }
      const account = runAsRefusal(body?.runAs);
      if (!('runAs' in account)) return json(res, account.status, { ok: false, error: { code: account.code }, text: account.text });
      if (account.runAs !== null && !canInstall({ origin: this.selfOrigin, installUrl: null })) {
        return json(res, 409, { ok: false, error: { code: 'no_installer' }, text: RUN_AS_NO_INSTALLER });
      }

      // Six digits is small enough to read down a phone and small enough to
      // guess, so the guessing is what has to be bounded — see enrollment.js.
      const issued = this.core.enrollment.mint({
        purpose: kind,
        label: body?.label ? String(body.label) : '',
        actor: client?.email || (body?.actor ? String(body.actor) : null),
        hostId: body?.hostId ? String(body.hostId) : null,
        readmit: Boolean(body?.readmit),
        // EPHEMERAL IS DECIDED WHEN THE PIN IS MINTED, which is the whole
        // design (docs/ephemeral-hosts.md) — a host that could declare itself
        // temporary is a host that could decline to be cleaned up. mint() has
        // accepted this since the framework was built; the HTTP layer dropped
        // it, so every runner enrolled as a PERMANENT host and its entry
        // survived the job that created it. One corpse per build, and the
        // retirement code that exists to prevent exactly that never ran.
        ephemeral: Boolean(body?.ephemeral),
        runAs: account.runAs,
      });
      if (!issued) return json(res, 507, { ok: false, error: { code: 'pins_full' }, text: PINS_FULL });
      this.saveState();
      // No install command: this coordinator publishes no installer (the
      // Worker's /install is the one that does), so the line would 404. Null
      // rather than absent, so a client can tell "not offered" from "older
      // coordinator" — see the OpenAPI document. runAs is echoed (always
      // null here, given the 409 above) for the same reason.
      return json(res, 200, { ok: true, ...issued, install: installCommand({ origin: this.selfOrigin, installUrl: null, code: issued.code, runAs: issued.runAs }) });
    }

    // Push registration. The Worker has had these since push was built; the
    // Node coordinator never did, so a phone pointed at a box registered
    // against a 404 and then waited for notifications that had nowhere to come
    // from. Both apps call this on every launch.
    if (p === '/api/devices' && req.method === 'POST') {
      const body = await readJson(req);
      const r = await this.core.registerDevice({
        platform: String(body?.platform || ''),
        token: String(body?.token || ''),
        actor: client?.email || (body?.actor ? String(body.actor) : undefined),
        clientId: client?.id,
        requester: client,
        // The phone's public key, so its notifications are unreadable to Apple,
        // Google and anything between. Absent from an app that predates this
        // and the sender falls back — see docs/push-encryption.md.
        pushKey: body?.pushKey ? String(body.pushKey) : undefined,
      });
      if (r.ok) this.saveState();
      // 507 for a full store, not 400: the request is well formed and the
      // fleet is out of room, and a phone told "bad request" would retry the
      // same body forever. Same mapping on the Worker.
      return json(res, r.ok ? 200 : r.code === 'not_yours' ? 403 : r.code === 'devices_full' ? 507 : 400, r);
    }

    // Both routes carry `client`, because a device is somebody's phone. The
    // destructive-route guard above names hosts and clients and not devices,
    // so without it any member could unregister any phone by its token, or
    // send a test to every phone in the fleet (#351). The ownership rule is
    // core.deviceReachableBy, shared with the Worker.
    if (p === '/api/devices' && req.method === 'DELETE') {
      const body = await readJson(req);
      const r = this.core.unregisterDevice(String(body?.token || ''), client);
      if (r.ok) this.saveState();
      return json(res, deviceStatus(r), { ...r, text: deviceText(r) });
    }

    if (p === '/api/devices/test' && req.method === 'POST') {
      const body = await readJson(req);
      const r = await this.core.testPush(body?.token ? String(body.token) : undefined, client);
      return json(res, r.ok ? 200 : 400, r);
    }

    if (p === '/api/intent' && req.method === 'POST') {
      const body = await readJson(req);
      if (!body || typeof body.verb !== 'string') {
        return json(res, 400, { ok: false, error: { code: 'bad_request' }, text: 'send {verb, params}' });
      }
      // ABSENT IS NOT MALFORMED, and this coerced both to `{}`.
      //
      // `params: null` and a missing `params` mean "this verb takes none",
      // which is ordinary and correct. A STRING, a number or a boolean is a
      // caller who built the request wrongly — and silently substituting `{}`
      // ran the verb with NO parameters instead of saying so. On `status` that
      // is merely confusing; on `start` it means a session begins under a
      // generated name in the default mode, and the caller believes they asked
      // for something else.
      //
      // Found while probing for #313 rather than from a report, which is the
      // shape of it: the request succeeds, so nobody files anything.
      //
      // An ARRAY already reached checkParams and was refused there — arrays are
      // `typeof 'object'` — so this closes the gap the type check left open
      // rather than adding a new rule.
      if (body.params !== undefined && body.params !== null
        && (typeof body.params !== 'object' || Array.isArray(body.params))) {
        return json(res, 400, { ok: false, error: { code: 'bad_params' }, text: 'params must be a JSON object' });
      }
      const reply = await this.dispatch({
        verb: body.verb,
        params: body.params ?? {},
        // The client's own identity wins over anything the request claims: an
        // actor a caller can choose is a label, not an attribution. Same rule
        // as the Worker's, because a session record that means one thing on one
        // coordinator and another thing on the other means nothing.
        actor: client?.email || (typeof body.actor === 'string' ? body.actor : undefined),
        // Where it came from, as the Worker reads it: the phones' `app:` actor
        // (worker/src/fleet-do.js), for what a signature refusal says to do.
        fromApp: typeof body.actor === 'string' && body.actor.startsWith('app:'),
        // An idempotency key supplied by the caller is honoured, so a phone that
        // retries a `start` gets the original outcome rather than a second
        // session. One we mint is unique per call, which is right for a first
        // attempt and useless for a retry — that is the caller's to own.
        id: typeof body.id === 'string' ? body.id : undefined,
        // Which host, when the person picked one in the app. A placement
        // preference, never an intent parameter — see scheduler.js.
        preferHost: typeof body.host === 'string' ? body.host : undefined,
        preferLabels: body.tag ?? body.labels ?? null,
        // The VERIFIED caller, for visibility. Null for the break-glass token,
        // which sees everything — it is what you hold when identity is broken.
        requester: requesterFor(client),
        // Which phone, from its credential, for a relay through it.
        device: client?.id ?? null,
        // `provision` only: a session to start on the runner once it joins.
        startAfter: body.start && typeof body.start === 'object' && !Array.isArray(body.start) ? body.start : null,
      });
      // A `connect` reply carries the host's catalogue, which offers the paste
      // route because a host knows nothing about an OAuth client. Only the
      // coordinator can improve on that, and it rewrites the entries it can.
      return json(
        res,
        200,
        // Only for a client that can finish one: the Worker's rule, see offerOauth.
        body.verb === 'connect' && body.oauthFinish === true
          ? this.core.offerOauth(
              reply,
              typeof body.host === 'string' ? body.host : (reply?.hostId ?? ''),
              client?.email ?? null,
              `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host || 'localhost'}`,
            )
          : reply,
      );
    }

    // Shortcut-friendly shorthand: GET /api/<verb>/<name>. §7 asks for flat
    // JSON and a single round trip, because the caller is as often a spoken
    // phrase routed through "Get Contents of URL" as it is an app.
    const shorthand = p.match(/^\/api\/(list|status|peek|resume|stop|start|health)(?:\/([A-Za-z0-9][A-Za-z0-9_-]{0,39}))?$/);
    if (shorthand && (req.method === 'GET' || req.method === 'POST')) {
      const [, verb, name] = shorthand;
      /** @type {Record<string, any>} */
      const params = name ? { name } : {};
      const choice = url.searchParams.get('choice');
      if (verb === 'resume' && choice) params.choice = choice;
      return json(res, 200, await this.dispatch({
        verb,
        params,
        actor: client?.email || url.searchParams.get('actor') || undefined,
        // THE SHORTHAND IS NOT A BACK DOOR. It omitted `requester` entirely,
        // so `stop`, `resume` and `peek` reached any member's session by name
        // — the ownership check in the scheduler is skipped when there is
        // nobody to check against.
        requester: requesterFor(client),
      }));
    }

    return json(res, 404, { ok: false, error: { code: 'not_found' } });
  }
}

// --- helpers ----------------------------------------------------------------

/** The routes that remove something somebody else depends on. */
const DESTRUCTIVE = /^\/api\/(hosts|clients)\//;

/** Comma or whitespace separated, the same shape the Worker reads from its env. */
/**
 * The email inside an actor string, or null.
 *
 * Actors arrive as `fleet:<email>` when the coordinator verified one, and as
 * anything else when it did not. Only the verified form names a person.
 *
 * @param {string|null|undefined} actor
 */



/** @param {string|undefined} value */
function splitList(value) {
  return String(value || '')
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}


/** @param {unknown} a @param {unknown} b */
function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/**
 * The identity an authorisation check is made against.
 *
 * `null` means "no client at all", which is the break-glass token — what you
 * hold when identity itself is broken, and deliberately unfiltered. Every
 * other route must pass this rather than omitting it: a missing requester is
 * read as "do not filter", so forgetting it is the fail-OPEN direction.
 *
 * @param {{ email?: string|null, admin?: boolean }|null|undefined} client
 */
function requesterFor(client) {
  return client ? { email: client.email ?? null, admin: Boolean(client.admin) } : null;
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 */
function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<Record<string, any>|null>}
 */
function readJson(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 256 * 1024) req.destroy();
    });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body || '{}');
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null);
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

/**
 * The body of an MCP or OAuth request.
 *
 * NOT readJson(), for two reasons that are both real bugs if ignored:
 *
 *   A JSON-RPC BATCH IS AN ARRAY. readJson returns null for one, deliberately,
 *   because every other route on this coordinator takes an object — so a client
 *   batching its calls would have been told its request was not JSON-RPC.
 *
 *   /oauth/token IS FORM-ENCODED. RFC 6749 says so and clients follow it; a
 *   token endpoint that only reads JSON refuses every conforming client, at the
 *   last step of a flow the person has already completed.
 *
 * @param {import('node:http').IncomingMessage} req
 */
function readMcpBody(req) {
  const form = String(req.headers['content-type'] || '').includes('application/x-www-form-urlencoded');
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 1024 * 1024) req.destroy();
    });
    req.on('end', () => {
      if (form) return resolve(Object.fromEntries(new URLSearchParams(body)));
      try {
        resolve(JSON.parse(body || 'null'));
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

/**
 * The origin a client actually reached us on.
 *
 * It goes into discovery documents and into the WWW-Authenticate header, so
 * getting it wrong sends clients somewhere that does not answer. Behind a
 * reverse proxy the scheme is only in the header — `http` here would publish an
 * http:// authorization server for an https:// fleet, and a client that follows
 * it is doing exactly the cleartext hop this repository has a CodeQL alert for.
 *
 * @param {import('node:http').IncomingMessage} req
 */
function publicOrigin(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
  return `${proto}://${req.headers.host || 'localhost'}`;
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {{ status: number, json?: any, html?: string, headers?: Record<string, string|undefined> }} answer
 */
function sendMcp(res, answer) {
  // An absent header is dropped rather than written. `writeHead` throws on an
  // undefined value, and the routes return a union in which one branch's header
  // is another branch's missing key.
  /** @type {Record<string,string>} */
  const extra = {};
  for (const [k, v] of Object.entries(answer.headers || {})) if (v != null) extra[k] = String(v);

  if (answer.html !== undefined) {
    res.writeHead(answer.status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...extra });
    return res.end(answer.html);
  }
  // 202 and nothing to say — a batch that was all notifications. A body here
  // would be a JSON-RPC message with no id for the client to match it to.
  if (answer.json === null || answer.json === undefined) {
    res.writeHead(answer.status, extra);
    return res.end();
  }
  res.writeHead(answer.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra });
  return res.end(JSON.stringify(answer.json));
}

/**
 * The client ids the sign-in page needs, picked out of the audience list.
 *
 * FLEETWRIGHT_AUTH_AUDIENCES is already the set of applications this fleet
 * accepts tokens for, so the web sign-in has to name one of them or the token
 * it produces will not verify — a separate variable could disagree with it, and
 * would, on the first deployment that set one and not the other.
 *
 * Google's web client is the entry ending in `.apps.googleusercontent.com`.
 * Apple's is a SERVICES ID: a bundle id will not work for Sign in with Apple JS
 * and returns `invalid_client` from Apple with no explanation, so the iOS
 * bundle id sitting in the same list is deliberately not used. Set
 * FLEETWRIGHT_AUTH_APPLE_SERVICE to the Services ID once it exists; until then
 * the page shows Google alone rather than an Apple button that cannot work.
 */
function signInFromEnv() {
  return signInClients({
    audiences: splitList(process.env.FLEETWRIGHT_AUTH_AUDIENCES),
    appleService: process.env.FLEETWRIGHT_AUTH_APPLE_SERVICE || null,
  });
}

/**
 * The address to reach a listener bound to `host`.
 *
 * A wildcard bind is an instruction about what to ACCEPT, not an address to
 * connect to: `http://0.0.0.0:8791` happens to work on Linux and does not
 * elsewhere, which is the kind of thing that works in CI and fails on a Mac.
 *
 * @param {string} host
 */
function loopbackFor(host) {
  if (host === '0.0.0.0' || host === '' || host === '::' || host === '::0') {
    return host.includes(':') ? '[::1]' : '127.0.0.1';
  }
  return host.includes(':') ? `[${host}]` : host;
}

/** What to call this fleet in an invitation. */
function inviteFleetName() {
  return process.env.FLEETWRIGHT_NAME || 'this Fleetwright fleet';
}

/** Where to get the app, per phone. See appLines in invite-email.js. */
function inviteApps() {
  return {
    ios: process.env.FLEETWRIGHT_APP_IOS || null,
    android: process.env.FLEETWRIGHT_APP_ANDROID || null,
  };
}
