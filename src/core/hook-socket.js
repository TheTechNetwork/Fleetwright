// The per-session hook transport: a unix socket per sandboxed session, bind-
// mounted into that session's container and nowhere else.
//
// WHAT THIS REPLACES
//
// fleetwright's SessionStart hook posts a conversation uuid to the hub's loopback
// HTTP port, at /internal/session-start. That endpoint is deliberately not
// token-gated — the hook runs as a child of a claude process on the same box,
// and making it carry the operator token would mean writing that token into a
// world-readable hook script. The cost is that ANY local process can post ANY
// name+uuid, so any local process can repoint a session's resume target at a
// conversation of its choosing.
//
// Inside the container that stops being acceptable: the whole point of §2 is
// that a session gets real root, and a root-capable session that can reach a
// shared unauthenticated endpoint can rewrite every other session's resume
// target. A nonce would be the obvious patch, and the wrong one — it has to be
// generated, delivered into the container, and rotated, and the container can
// read it.
//
// Instead the isolation supplies the authentication. Each session gets its own
// directory on the host, holding its own socket:
//
//     /var/lib/fleetwright/hook-sockets/<name>/hub.sock
//
// and podman mounts exactly that directory into exactly that one container,
// always at the same path inside:
//
//     -v /var/lib/fleetwright/hook-sockets/<name>:/run/hub
//
// WHY A DIRECTORY AND NOT THE SOCKET. It used to be the socket file itself,
// mounted at /run/hub.sock, and every hub restart cut every running session off
// from the credential broker: git and gh lost GitHub until the session was
// restarted. A file bind mount holds the INODE, not the name, so the socket the
// hub listened on after a restart was a new file the container could never
// see. A directory mount holds the directory, and a socket made again inside it
// is the one the container connects to. See reopenHookSockets in sessions.js.
//
// So the session name is a property of WHICH SOCKET the request arrived on, not
// of anything in the request. The container cannot name another session because
// it has no way to reach another session's socket, and it does not need to know
// its own name to report — which is why the client below sends no name at all.
//
// That inverts the trust relationship: the body used to be the authority and
// was forgeable; now the socket is the authority and is not.
//
// WHERE THIS LIVES, AND WHY IT MOVED
//
// This is core, not fleet. The sandbox is a session-manager feature, and a
// sandboxed session's conversation uuid can only reach the registry through
// one of these — so the session manager has to own it. When the fleet sidecar
// owned it, a box running without a sidecar started sandboxed sessions whose
// hook could not report, which made them silently unresumable: the single
// failure this whole tool exists to prevent, arriving quietly.
//
// The sidecar still uses it, for the same reason it always did. It just is not
// the only thing that can.

import { answerCredentialRequest, CREDENTIAL_PATH } from './credential-broker.js';
import { answerSecretRequest } from './secret-store.js';
import { SESSION_EVENTS, cleanDetail, cleanContext, cleanSpent } from './activity.js';
import { cleanTurn } from '../fleet/protocol/engines.js';
import { createServer as createHttpServer } from 'node:http';
import { request as httpRequest } from 'node:http';
import { createConnection } from 'node:net';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';

/** The one route a session socket answers. Same path fleetwright's HTTP adapter
 * uses, so the hook payload and the hub's handler are unchanged. */
export const HOOK_PATH = '/internal/session-start';

/** The lifecycle route: Stop, PermissionRequest and the rest of the hooks
 * sandbox/entrypoint.sh registers, each saying what the session is doing so
 * nobody has to guess it off the pane. See src/core/activity.js. */
export const SESSION_EVENT_PATH = '/internal/session-event';

/** The named-secret route, sibling of the credential broker's. A session names
 * a secret `start --secret` granted it; the value is read here and returned,
 * scoped by the grant and never seeded into the container. See
 * src/core/secret-store.js and docs/trust.md. */
export const SECRET_PATH = '/internal/secret';
/**
 * Where an engine's runner asks for the sign-in its engine runs on, and
 * hands a renewed one back (docs/engines.md, "Credentials"). The same
 * authority as the two above: the session is whichever socket this arrived
 * on, and the answer is that session's member's and nobody else's.
 */
export const ENGINE_CREDENTIAL_PATH = '/internal/engine-credential';
/**
 * Where a session that may start sessions asks the fleet to start, list,
 * read or stop sessions of its own (docs/session-trees.md). The same
 * authority as every route here: the session is whichever socket the ask
 * arrived on, and which tree it is in, and how deep, are its record's, never
 * the body's.
 */
export const FLEET_PATH = '/internal/fleet';

/**
 * Where an engine runner asks for the next message sent to its session
 * (`send`, protocol 34; core/messages.js). The runner draws no prompt of
 * Claude Code's: it reads lines from a terminal in cooked mode, which cuts a
 * long line short without an error and reads a line break as the end of one
 * message, and it has no key handling for Esc. So it does not take a message
 * through its pane. It asks here, while it waits at its prompt, and is handed
 * the message whole; and it asks here, while a turn runs, whether somebody
 * asked for it to be interrupted.
 *
 *   GET  /internal/message?hello=1     the runner says it collects its own
 *   GET  /internal/message?wait=<ms>   the next message, or none in that long
 *   GET  /internal/message?interrupt=<ms>  true as soon as an interrupt is asked
 *
 * The session is the socket, as everywhere here: a session asks for ITS OWN
 * next message and can reach nobody else's. What it gains by asking is the
 * words its own person sent it. And only a session whose pane runs an engine
 * runner asks at all: a Claude Code session is refused all three (403), its
 * messages typed at its prompt, because what asked from inside its sandbox
 * would not be Claude Code, and the words it took would be counted as
 * delivered without ever reaching it.
 */
export const MESSAGE_PATH = '/internal/message';
/** The longest one ask is held: under the runner's own timeout, so the runner asks again rather than giving up. */
export const MESSAGE_HOLD_MS = 25_000;

/** Where the session's directory appears INSIDE the container, and the socket
 * in it. Fixed, because the session does not know (and must not need to know)
 * its own name on the host. The launcher also says it in the environment, as
 * AGENT_SESSION_HOOK_SOCKET, which is what the image's clients read first. */
export const CONTAINER_SOCKET_DIR = '/run/hub';
export const SOCKET_FILE = 'hub.sock';
export const CONTAINER_SOCKET_PATH = `${CONTAINER_SOCKET_DIR}/${SOCKET_FILE}`;

/** Where the socket file itself was mounted before the directory, and still
 * is, beside it: an image from before the change decides whether to register
 * its hooks by looking here when it starts. Nothing should connect to it,
 * because after a hub restart it is the dead inode described above. */
export const LEGACY_CONTAINER_SOCKET_PATH = '/run/hub.sock';

/**
 * Default host-side directory holding one directory per session.
 *
 * UNDER THE STATE DIRECTORY, BECAUSE IT HAS TO SURVIVE A RESTART. It was
 * `/run/fleetwright`, the unit's `RuntimeDirectory=`, and systemd deletes a
 * runtime directory every time the service stops, restart included. A session
 * running across a hub update kept a mount of a directory that no longer
 * existed, so even a socket made again under the same name could not reach it.
 * The state directory is the service user's too (`StateDirectory=`, 0700), and
 * nothing removes it.
 *
 * Changing the unit instead (`RuntimeDirectoryPreserve=yes`) would only reach a
 * box when its installer runs again: an update applied from the app swaps a
 * symlink and leaves the unit alone. A box that names a directory of its own
 * keeps it — FLEETWRIGHT_SANDBOX_HOOK_SOCKET_DIR.
 *
 * @param {string} stateDir
 */
export function defaultSocketDir(stateDir) {
  return path.join(stateDir, 'hook-sockets');
}

// The longest path a unix socket can be bound to on Linux: sun_path is 108
// bytes, and one of them is the terminating NUL.
const MAX_SOCKET_PATH_BYTES = 107;

/** A conversation uuid, in the shape fleetwright already validates. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f-]{27}$/;

/** Session names, matching fleetwright's charset (core/names.js). A name becomes
 * a filename here, so this is also what keeps `../../etc/passwd` out of it. */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

// A hook payload is a uuid, a path and nothing else. Anything approaching a
// megabyte is a bug or an attempt to exhaust memory — and unlike the HTTP
// adapter's caller, this one is inside a container we assume is hostile.
const MAX_BODY_BYTES = 64 * 1024;

/** @param {string} name */
export function isValidSessionName(name) {
  return NAME_RE.test(name);
}

/**
 * @typedef {object} HookReport
 * @property {string} name  taken from the socket, never from the request
 * @property {string|null} cwd
 * @property {string} uuid
 * @property {string|null} [title]
 */

/**
 * @typedef {object} HookSocketOptions
 * @property {string} dir                    host directory for the sessions' directories
 * @property {string} [userns]  the session namespace, `nomap` or `host` — see sandbox-userns.js.
 *   Under `nomap` the session connects as a uid that owns nothing here, so it
 *   reaches its socket through the permission bits everybody gets.
 * @property {(r: HookReport) => { ok: boolean, message?: string } | Promise<{ ok: boolean, message?: string }>} onSessionStart
 * @property {((name: string) => Record<string, string>|null)} [secretsFor]
 *   The credential broker's reader: the connected tokens belonging to whoever
 *   owns this session, READ AT THE MOMENT OF THE REQUEST. That timing is the
 *   feature — see credential-broker.js. Absent means the broker is off and the
 *   route answers 404, which is what an older or non-sandboxed host does.
 * @property {((name: string, kind: string, value: string|null) => { ok: true, kind: string, value?: string } | { ok: false, error: string, message: string })} [engineCredential]
 *   An engine's sign-in for its runner in this session, and a renewed one
 *   handed back (engine-box.js, answerEngineCredential). Absent, the route
 *   answers 404.
 * @property {((name: string, provider: string) => number|null)} [expiryFor]
 *   When this session owner's token for a provider runs out, as far as the
 *   host can tell. Optional: absent means the check is skipped, which is what
 *   a host that cannot answer should do rather than guessing.
 * @property {((name: string, requested: string) => { ok: true, name: string, value: string } | { ok: false, error: string })} [namedSecretFor]
 *   The named-secret resolver: given this session (from the socket) and the
 *   name it asked for, decide whether the grant allows it and return the value
 *   from the store, read now. Absent means the route answers 404, which is what
 *   an older or non-sandboxed host does. See src/core/secret-store.js.
 * @property {(e: { name: string, event: string, detail: string|null, at: number, context?: import('./context-usage.js').ContextUsage|null, spent?: import('./spent.js').Spent|null }) => { ok: boolean, message?: string } | void} [onSessionEvent]
 *   A lifecycle hook fired inside the session — Stop, PermissionRequest and
 *   the rest of src/core/activity.js — with the name from the socket. Absent
 *   means the route answers 404, which is what an older host does.
 * @property {FleetAsks|null} [fleetAsks]
 *   Where a session's ask to the fleet is handed to the sidecar (FleetAsks,
 *   below). Absent, the route answers 404, which is what a box whose
 *   sessions cannot start sessions does. The session manager sets it, since
 *   it holds the records the ask is judged by (sessions.js).
 * @property {{ info: (m: string) => void, warn: (m: string) => void }} [logger]
 */

export class HookSocketServer {
  /** @param {HookSocketOptions} opts */
  constructor({ dir, userns = 'host', onSessionStart, secretsFor, expiryFor, namedSecretFor, onSessionEvent, engineCredential, fleetAsks, logger }) {
    this.dir = dir;
    this.unmapped = userns === 'nomap';
    this.onSessionStart = onSessionStart;
    this.secretsFor = secretsFor || null;
    this.expiryFor = expiryFor || null;
    this.namedSecretFor = namedSecretFor || null;
    this.onSessionEvent = onSessionEvent || null;
    this.engineCredential = engineCredential || null;
    /** @type {FleetAsks|null} */
    this.fleetAsks = fleetAsks || null;
    // The messages waiting to be handed to sessions whose engine runner
    // collects its own (MESSAGE_PATH): set by the session manager, which
    // owns the queue (sessions.js). Null is a hub that keeps none.
    /** @type {import('./messages.js').Messages|null} */
    this.messages = null;
    this.log = logger || { info: () => {}, warn: () => {} };
    /** @type {Map<string, import('node:http').Server>} */
    this.servers = new Map();
  }

  /** The session's own directory: what is bind-mounted into its container.
   * @param {string} name */
  sessionDir(name) {
    return path.join(this.dir, name);
  }

  /** @param {string} name */
  socketPath(name) {
    return path.join(this.dir, name, SOCKET_FILE);
  }

  /**
   * Start listening for one session. Returns the host socket path.
   *
   * Called at launch, and again by a hub that has just started for every
   * session still running, whose container is holding the directory and
   * waiting for something to answer in it.
   *
   * Two layers of access control, because each covers the other's gap:
   *
   *  - The SOCKETS DIRECTORY is 0700, and is made so here even when something
   *    else created it. Node creates a unix socket with a mode derived from the
   *    process umask, and there is an unavoidable window between listen() and
   *    chmod() where the socket may be world-writable. A private directory makes
   *    that window unreachable rather than merely short.
   *  - The SESSION'S DIRECTORY and SOCKET are 0700 and 0600 where container
   *    root is the hub's own user (`host`), so it reaches them as the owner.
   *    Under `nomap` they are 0711 and 0666: container root is a uid this box
   *    never maps, and it connects with the bits everybody gets. That used to
   *    be done by chowning the socket to the session (`:U` on the mount), which
   *    left the hub unable to make it again after a restart. Nobody else gets
   *    those bits, because nobody else can pass the 0700 directory above, and
   *    a container sees only its own directory.
   *
   * @param {string} name
   * @returns {Promise<string>} the host socket path
   */
  async open(name) {
    if (!isValidSessionName(name)) {
      throw new Error(`not a valid session name: ${JSON.stringify(name)}`);
    }
    if (this.servers.has(name)) return this.socketPath(name);

    const sock = this.socketPath(name);
    if (Buffer.byteLength(sock) > MAX_SOCKET_PATH_BYTES) {
      throw new Error(
        `${sock} is too long for a unix socket (${MAX_SOCKET_PATH_BYTES} bytes at most) — ` +
          'set FLEETWRIGHT_SANDBOX_HOOK_SOCKET_DIR to a shorter directory',
      );
    }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
    const own = this.sessionDir(name);
    mkdirSync(own, { recursive: true, mode: 0o700 });
    chmodSync(own, this.unmapped ? 0o711 : 0o700);
    await clearStaleSocket(sock);

    const server = createHttpServer((req, res) => {
      this.#handle(name, req, res).catch((e) => {
        this.log.warn(`hook-socket ${name}: ${/** @type {Error} */ (e).message}`);
        json(res, 500, { ok: false, error: 'internal error' });
      });
    });
    // A container that opens the socket and then says nothing must not pin a
    // handle open forever.
    server.setTimeout(30_000);

    await new Promise((resolve, reject) => {
      server.on('error', reject);
      server.listen(sock, () => resolve(null));
    });
    chmodSync(sock, this.unmapped ? 0o666 : 0o600);

    this.servers.set(name, server);
    this.log.info(`hook-socket: listening for ${name} at ${sock}`);
    return sock;
  }

  /**
   * Stop listening for one session and remove its directory.
   *
   * Called when a session is deleted for good. Leaving it behind would be
   * harmless on its own — nothing is listening — but it would accumulate, and
   * the state directory is not cleared by a reboot the way /run was.
   * @param {string} name
   */
  async close(name) {
    // An ask it still holds is answered first, or the server would not close
    // until the fleet had: not known, since it may already have gone (H8).
    this.fleetAsks?.drop(name);
    // And a runner's ask for a message, for the same reason.
    this.messages?.letGo(name);
    const server = this.servers.get(name);
    if (server) {
      this.servers.delete(name);
      await new Promise((resolve) => server.close(() => resolve(null)));
    }
    if (isValidSessionName(name)) rmSync(this.sessionDir(name), { recursive: true, force: true });
  }

  /** Whether this process is answering on a session's socket right now.
   * @param {string} name */
  listening(name) {
    return this.servers.has(name);
  }

  /**
   * Stop listening on every socket, and LEAVE THE DIRECTORIES. A running
   * container is holding its own, and the next hub to start listens in it
   * again; removing it here would make the one it finds a different directory,
   * which is the restart bug over again.
   */
  async closeAll() {
    this.fleetAsks?.drop(null);
    this.messages?.letGo(null);
    const servers = [...this.servers.values()];
    this.servers.clear();
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(() => resolve(null)))));
  }

  /** Session names currently listening. */
  names() {
    return [...this.servers.keys()];
  }

  /**
   * The request handler. `name` is closed over from open() — it is the socket's
   * identity, and is the ONLY source of the session name.
   *
   * @param {string} name
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async #handle(name, req, res) {
    const route = (req.url || '').split('?')[0];
    if (route === CREDENTIAL_PATH) return this.#credential(name, req, res);
    if (route === SECRET_PATH) return this.#secret(name, req, res);
    if (route === SESSION_EVENT_PATH) return this.#event(name, req, res);
    if (route === ENGINE_CREDENTIAL_PATH) return this.#engineCredential(name, req, res);
    if (route === FLEET_PATH) return this.#fleet(name, req, res);
    if (route === MESSAGE_PATH) return this.#message(name, req, res);
    if (route !== HOOK_PATH) {
      return json(res, 404, { ok: false, error: 'not found' });
    }
    if (req.method !== 'POST') {
      return json(res, 405, { ok: false, error: 'POST only' });
    }

    const body = await readJson(req);
    if (body === null) return json(res, 400, { ok: false, error: 'body too large or not JSON' });

    // The container has no reason to send a name — it does not know which host
    // socket it was handed. One arriving that disagrees with the socket is
    // either a caller built against the old HTTP shape or a session trying to
    // write to a neighbour's record, and both are worth refusing loudly rather
    // than silently overriding.
    if (body.name !== undefined && String(body.name) !== name) {
      this.log.warn(
        `hook-socket ${name}: refused a report naming "${String(body.name).slice(0, 64)}" — ` +
          'the socket is the authority on which session this is',
      );
      return json(res, 403, { ok: false, error: 'session name does not match this socket' });
    }

    const uuid = String(body.uuid || '');
    if (!UUID_RE.test(uuid)) {
      return json(res, 400, { ok: false, error: `not a conversation uuid: ${uuid.slice(0, 64)}` });
    }

    // The cwd is advisory: it is what the session reports about itself, and in
    // a sandbox it is always the container's /work. It never selects a record —
    // the socket already did that — so a wrong value cannot cross sessions.
    const cwd = body.cwd ? String(body.cwd).slice(0, 4096) : null;
    // Advisory in exactly the way cwd is: it labels a record the socket has
    // already identified, so a wrong one cannot reach another session.
    const title = body.title ? String(body.title).slice(0, 200) : null;

    const result = await this.onSessionStart({ name, cwd, uuid, title });
    return json(res, result.ok ? 200 : 400, result);
  }

  /**
   * A lifecycle event. Same authority as the uuid report: the session is the
   * socket, and the body says only WHAT happened — one of a fixed list of
   * events and a bounded detail — never who it happened to.
   *
   * A session can lie about its phase, and the consequence is bounded by what
   * a phase decides: a notification, an "is it done" answer, and the idle
   * restart's exclusions. It could already do all of that by painting its
   * pane, which is what these events replace; nothing here widens what a
   * hostile session reaches.
   *
   * @param {string} name
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async #event(name, req, res) {
    if (!this.onSessionEvent) {
      return json(res, 404, { ok: false, error: 'not found' });
    }
    if (req.method !== 'POST') {
      return json(res, 405, { ok: false, error: 'POST only' });
    }
    const body = await readJson(req);
    if (body === null) return json(res, 400, { ok: false, error: 'body too large or not JSON' });
    const event = String(body.event || '');
    if (!SESSION_EVENTS.includes(event)) {
      return json(res, 400, { ok: false, error: `not a session event: ${event.slice(0, 40)}` });
    }
    // How full the window is and what the conversation has cost, when the hook
    // read them off the transcript. Bounded to numbers a screen can draw; see
    // cleanContext and cleanSpent for what a lie can cost.
    const result = await this.onSessionEvent({
      name,
      event,
      detail: cleanDetail(body.detail),
      at: Date.now(),
      context: cleanContext(body.context),
      spent: cleanSpent(body.spent),
      // How an engine's turn ended, when the runner says (TurnEnded). Held
      // to a type and a bound here, where it crosses from the session.
      ...(event === 'TurnEnded' ? { turn: cleanTurn(body.turn) } : {}),
    });
    const answer = result ?? { ok: true };
    return json(res, answer.ok === false ? 400 : 200, answer);
  }

  /**
   * The credential broker. Same authority as everything else here: the session
   * is WHICHEVER SOCKET THIS ARRIVED ON, and the request carries no identity
   * because none of it could be believed.
   *
   * @param {string} name
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async #credential(name, req, res) {
    if (!this.secretsFor) {
      return json(res, 404, { ok: false, error: 'not found' });
    }
    if (req.method !== 'POST') {
      return json(res, 405, { ok: false, error: 'POST only' });
    }
    const body = await readJson(req);
    if (body === null) return json(res, 400, { ok: false, error: 'body too large or not JSON' });

    const provider = String(body.provider || '');
    // READ NOW, NOT AT START. The whole point: a token rotated ten minutes ago
    // is the one this returns, and the session that asked did not have to be
    // restarted to see it.
    const answer = answerCredentialRequest({
      provider,
      secrets: this.secretsFor(name),
      // WHEN IT DIES, so a dead token is refused here rather than 401'd at
      // GitHub. Null when the host cannot tell, which skips the check — a
      // guess in this direction would refuse working credentials.
      expiredAt: this.expiryFor ? this.expiryFor(name, provider) : null,
    });

    // EVERY GRANT IS LOGGED, AND THE VALUE NEVER IS. What makes the broker
    // better than an environment variable is partly that asking leaves a trace;
    // a trace that quoted the token would undo the rest of it.
    if (answer.ok) {
      this.log.info(`credential-broker: served ${answer.provider} to ${name}`);
    } else {
      this.log.info(`credential-broker: refused ${provider.slice(0, 40) || '(none)'} for ${name} — ${answer.error}`);
    }
    return json(res, answer.ok ? 200 : 404, answer);
  }

  /**
   * The named-secret route. Same authority as the credential broker: the
   * session is WHICHEVER SOCKET THIS ARRIVED ON, so the request carries only the
   * name it wants, and the grant that decides whether it may have it is on the
   * record the socket already identified. See src/core/secret-store.js.
   *
   * @param {string} name
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async #secret(name, req, res) {
    if (!this.namedSecretFor) {
      return json(res, 404, { ok: false, error: 'not found' });
    }
    if (req.method !== 'POST') {
      return json(res, 405, { ok: false, error: 'POST only' });
    }
    const body = await readJson(req);
    if (body === null) return json(res, 400, { ok: false, error: 'body too large or not JSON' });

    const requested = String(body.name || '');
    // READ NOW, like the credential broker: the resolver reads the store at the
    // moment of the request, so a secret rotated on the box reaches a running
    // session on its next ask.
    const answer = this.namedSecretFor(name, requested);

    // LOGGED BY NAME, NEVER BY VALUE — the same discipline as the credential
    // broker, and the same reason: the trace is half of why this beats an
    // environment variable, and a trace that quoted the secret would undo it.
    if (answer.ok) {
      this.log.info(`secret-broker: served ${answer.name} to ${name}`);
    } else {
      this.log.info(`secret-broker: refused ${requested.slice(0, 40) || '(none)'} for ${name} — ${answer.error}`);
    }
    return json(res, answer.ok ? 200 : 404, answer);
  }

  /**
   * An engine's sign-in, for the runner in this session, and a renewed one
   * handed back.
   *
   * With `kind` alone it answers the item; with `value` too it keeps what
   * the engine rewrote. Whether this session may have that kind at all (its
   * member names an engine that runs on it) is the resolver's to say, on the
   * session's own record, and a session can no more ask for another
   * member's than it can ask on another session's socket.
   *
   * LOGGED BY KIND, NEVER BY VALUE, as every grant here is.
   *
   * @param {string} name
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async #engineCredential(name, req, res) {
    if (!this.engineCredential) return json(res, 404, { ok: false, error: 'not found' });
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'POST only' });
    const body = await readJson(req);
    if (body === null) return json(res, 400, { ok: false, error: 'body too large or not JSON' });
    const kind = String(body.kind || '');
    const keeping = typeof body.value === 'string';
    const answer = this.engineCredential(name, kind, keeping ? body.value : null);
    this.log.info(`engine-credential: ${answer.ok ? (keeping ? 'kept a renewed' : 'served') : 'refused'} ${kind.slice(0, 20) || '(none)'} ${keeping ? 'from' : 'for'} ${name}${answer.ok ? '' : ` — ${answer.error}`}`);
    return json(res, answer.ok ? 200 : 404, answer);
  }

  /**
   * An engine runner asking for its next message, or whether to stop
   * (MESSAGE_PATH). Answered from the hub's queue for THIS socket's session
   * and no other.
   *
   * @param {string} name
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async #message(name, req, res) {
    if (!this.messages) return json(res, 404, { ok: false, error: 'not found' });
    if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'GET only' });
    // ONLY AN ENGINE RUNNER'S SESSION, every one of the three asks. A Claude
    // Code session's messages are typed at its prompt; code in its sandbox
    // asking here would take its person's words off the line untyped and
    // have them logged as delivered (messages.js, takesOverSocket).
    if (!this.messages.takesOverSocket(name)) return json(res, 403, { ok: false, error: 'this session’s messages are typed at its prompt, and are not collected' });
    // ONE CONNECTION AN ASK. A runner asks every couple of seconds for as
    // long as its session lives, and on a connection kept alive between
    // asks this socket could never be closed: closing waits for every
    // connection, and that one is never idle long enough to be dropped. A
    // hub being stopped would wait on every engine session it has.
    res.setHeader('connection', 'close');
    const query = new URLSearchParams((req.url || '').split('?')[1] ?? '');
    const held = (/** @type {string} */ key) => {
      const n = Number(query.get(key));
      return Number.isFinite(n) && n > 0 ? Math.min(n, MESSAGE_HOLD_MS) : 0;
    };
    if (query.has('hello')) {
      this.messages.hello(name);
      return json(res, 200, { ok: true });
    }
    req.socket.setTimeout(MESSAGE_HOLD_MS + 5_000);
    // A RUNNER THAT STOPPED WAITING (its turn ended, or it is gone) closes
    // its request unanswered: the queue is told, so nothing is handed to a
    // request nobody reads and no later interrupt is answered to a turn that
    // is over.
    const gone = (/** @type {() => void} */ left) => void res.on('close', () => {
      if (!res.writableEnded) left();
    });
    if (query.has('interrupt')) return json(res, 200, { ok: true, interrupt: await this.messages.interruptAsked(name, held('interrupt'), gone) });
    const message = await this.messages.collect(name, held('wait'), gone);
    return json(res, 200, { ok: true, message: message ? { id: message.id, text: message.text } : null });
  }

  /**
   * A session's ask to the fleet (docs/session-trees.md): `{ op, params }`
   * and nothing else read from the body. Which session asks is the socket;
   * whether it may, which tree and how deep are its record's (FleetAsks).
   *
   * HELD, up to FLEET_HOLD_MS, while the sidecar puts it to the fleet and the
   * fleet answers: a start waits for the child's box to say it started. So
   * this one request outlives the socket's thirty-second idle limit, which
   * is still the limit for every other route.
   *
   * Always 200 with the answer, a refusal included: the tool inside reads
   * `ok` and passes `text` on, and a status would only be a second way of
   * saying the same thing.
   *
   * @param {string} name
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async #fleet(name, req, res) {
    if (!this.fleetAsks) return json(res, 404, { ok: false, error: 'not found' });
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'POST only' });
    const body = await readJson(req);
    if (body === null) return json(res, 400, { ok: false, error: 'body too large or not JSON' });
    req.socket.setTimeout(FLEET_HOLD_MS + 5_000);
    const answer = await this.fleetAsks.ask(name, body);
    this.log.info(`fleet-ask: ${name} asked to ${String(body.op).slice(0, 8)}: ${answer.ok ? 'done' : `refused${answer.error?.code ? ` (${answer.error.code})` : ''}`}`);
    return json(res, 200, answer);
  }
}

// --- a session asking the fleet ---------------------------------------------

/** The ops a session may ask the fleet for, and nothing else (the coordinator holds the same list). */
export const FLEET_OPS = Object.freeze(['start', 'list', 'peek', 'stop']);
/** Asks one session may have out at once (H7). */
export const FLEET_IN_FLIGHT = 4;
/**
 * Asks one session may make in a minute. The coordinator takes 30 a minute
 * from a whole box (C10), so without this one session could spend all of it
 * and leave every other session here in a tree unable to ask.
 */
export const FLEET_PER_MINUTE = 6;
/** How long the hub holds a session's ask for an answer: past the sidecar's 120 s wait, so the sidecar's words win. */
export const FLEET_HOLD_MS = 130_000;
/** How long an ask may wait for the sidecar to collect it before it is said nothing was sent (H9). */
export const FLEET_COLLECT_MS = 20_000;

/** The words a session's tool is answered with by this box (ENGINES-BC 2.5). */
export const FLEET_WORDS = Object.freeze({
  notInTree: 'This session was not started with leave to start sessions. Its person gives that in the Fleetwright app, when they start a session.',
  tooMany: `This session already has ${FLEET_IN_FLIGHT} requests out to the fleet. Wait for one to answer.`,
  tooOften: `This session has asked the fleet ${FLEET_PER_MINUTE} times this minute, as often as it may. Ask again in a minute.`,
  noAnswer: 'The fleet did not answer in time, so it is not known whether that was done. fleet_session_list shows what this session has started.',
  notConnected: 'This machine is not connected to the fleet right now, so nothing was sent.',
  badOp: `A session asks the fleet to ${FLEET_OPS.join(', ')}, and nothing else.`,
});

/**
 * @typedef {{ id: string, session: string, tree: string, depth: number, op: string, params: Record<string, unknown> }} FleetAsk
 * @typedef {{ ok: boolean, text: string, error?: { code: string }, started?: { name: string, hostId: string },
 *   sessions?: Array<{ name: string, hostId: string, depth: number, title: string|null, state: string }>, lines?: string }} FleetAnswer
 */

/**
 * The hub's half of a session asking the fleet: where an ask from a
 * session's socket waits for the sidecar to collect it (GET
 * /api/session-asks, http.js) and for its answer (POST to the same route).
 * The hub opens no port for this and the sidecar none either: the sidecar
 * asks the hub, on the loopback and with the token it already holds, as it
 * does for everything else.
 *
 * WHAT THE FLEET IS TOLD ABOUT THE ASKING SESSION IS ITS RECORD'S: its name
 * from the socket, its tree and depth from what the hub wrote when it
 * started it, after the sidecar had checked them against what its person
 * signed. A body that names a tree, a depth or a session is not read at
 * all, so a session can neither ask in another tree nor claim to be
 * shallower than it is.
 */
export class FleetAsks {
  /**
   * @param {{ record: (name: string) => { tree?: string|null, treeDepth?: number|null }|null|undefined,
   *   collectMs?: number, holdMs?: number }} opts
   */
  constructor({ record, collectMs = FLEET_COLLECT_MS, holdMs = FLEET_HOLD_MS }) {
    this.record = record;
    this.collectMs = collectMs;
    this.holdMs = holdMs;
    /** Asks waiting to be collected, oldest first. @type {FleetAsk[]} */
    this.waiting = [];
    /** Every ask not yet answered, by id. @type {Map<string, { ask: FleetAsk, done: (a: FleetAnswer) => void }>} */
    this.open = new Map();
    /** How many each session has out. @type {Map<string, number>} */
    this.outBy = new Map();
    /** A collector waiting for the next ask. @type {Array<(asks: FleetAsk[]) => void>} */
    this.collectors = [];
    /** When each session asked, this minute. @type {Map<string, number[]>} */
    this.askedAt = new Map();
  }

  /**
   * A session's ask, answered when the fleet answers, or with why not.
   *
   * @param {string} session  from the socket
   * @param {Record<string, any>} body
   * @returns {Promise<FleetAnswer>}
   */
  ask(session, body) {
    const rec = this.record(session);
    if (!rec || typeof rec.tree !== 'string' || !rec.tree) return Promise.resolve({ ok: false, error: { code: 'not_in_tree' }, text: FLEET_WORDS.notInTree });
    const op = typeof body?.op === 'string' && FLEET_OPS.includes(body.op) ? body.op : null;
    if (!op) return Promise.resolve({ ok: false, error: { code: 'bad_params' }, text: FLEET_WORDS.badOp });
    const out = this.outBy.get(session) ?? 0;
    if (out >= FLEET_IN_FLIGHT) return Promise.resolve({ ok: false, error: { code: 'busy' }, text: FLEET_WORDS.tooMany });
    // AND AT MOST FLEET_PER_MINUTE A MINUTE, counted as they are taken. Kept
    // for the sessions that asked this minute and no others.
    const t = Date.now();
    for (const [who, times] of this.askedAt) if (times.every((at) => t - at >= 60_000)) this.askedAt.delete(who);
    const recent = (this.askedAt.get(session) ?? []).filter((at) => t - at < 60_000);
    if (recent.length >= FLEET_PER_MINUTE) return Promise.resolve({ ok: false, error: { code: 'busy' }, text: FLEET_WORDS.tooOften });
    this.askedAt.set(session, [...recent, t]);
    const params = body.params && typeof body.params === 'object' && !Array.isArray(body.params) ? body.params : {};
    /** @type {FleetAsk} */
    const ask = {
      id: `ask-${randomUUID()}`, session, tree: rec.tree,
      depth: Number.isSafeInteger(rec.treeDepth) ? /** @type {number} */ (rec.treeDepth) : 0,
      op, params,
    };
    this.outBy.set(session, out + 1);
    return new Promise((resolve) => {
      /** @type {NodeJS.Timeout[]} */
      const timers = [];
      const done = (/** @type {FleetAnswer} */ a) => {
        if (!this.open.delete(ask.id)) return;
        for (const t of timers) clearTimeout(t);
        this.waiting = this.waiting.filter((w) => w !== ask);
        const left = (this.outBy.get(session) ?? 1) - 1;
        if (left > 0) this.outBy.set(session, left);
        else this.outBy.delete(session);
        resolve(a);
      };
      this.open.set(ask.id, { ask, done });
      // NOT COLLECTED: no sidecar is asking, so nothing left this box.
      timers.push(setTimeout(() => {
        if (this.waiting.includes(ask)) done({ ok: false, error: { code: 'not_connected' }, text: FLEET_WORDS.notConnected });
      }, this.collectMs));
      // COLLECTED AND NOT ANSWERED: it may have been done.
      timers.push(setTimeout(() => done({ ok: false, error: { code: 'no_answer' }, text: FLEET_WORDS.noAnswer }), this.holdMs));
      for (const t of timers) t.unref?.();
      this.waiting.push(ask);
      this.#hand();
    });
  }

  /** Hand what is waiting to a collector that is waiting, if there is one. */
  #hand() {
    if (!this.waiting.length) return;
    const collector = this.collectors.shift();
    if (!collector) return;
    const asks = this.waiting;
    this.waiting = [];
    collector(asks);
  }

  /**
   * The asks waiting to be put to the fleet, at once when there are any,
   * else the next ones within `waitMs`, else none. Each is handed out once.
   *
   * @param {number} waitMs
   * @returns {Promise<FleetAsk[]>}
   */
  collect(waitMs) {
    if (this.waiting.length) {
      const asks = this.waiting;
      this.waiting = [];
      return Promise.resolve(asks);
    }
    return new Promise((resolve) => {
      const collector = (/** @type {FleetAsk[]} */ asks) => {
        clearTimeout(timer);
        resolve(asks);
      };
      const timer = setTimeout(() => {
        this.collectors = this.collectors.filter((c) => c !== collector);
        resolve([]);
      }, Math.max(0, Math.min(waitMs, 25_000)));
      timer.unref?.();
      this.collectors.push(collector);
    });
  }

  /**
   * Answer every ask one session holds, or every ask (`null`), as not known:
   * its socket is closing, and an ask already collected may have gone.
   *
   * @param {string|null} session
   */
  drop(session) {
    for (const { ask, done } of [...this.open.values()]) {
      if (session === null || ask.session === session) done({ ok: false, error: { code: 'no_answer' }, text: FLEET_WORDS.noAnswer });
    }
  }

  /**
   * The fleet's answer to one ask, held to the shape the tool reads.
   * False for an id nothing is waiting on: answered already, or gone.
   *
   * @param {string} id @param {unknown} raw
   */
  answer(id, raw) {
    const open = this.open.get(String(id));
    if (!open) return false;
    open.done(answerShape(raw));
    return true;
  }
}

/**
 * An answer from the fleet as a session's tool may be handed it: the fields
 * the contract names and nothing else, each in its type and bounded.
 *
 * @param {unknown} raw
 * @returns {FleetAnswer}
 */
export function answerShape(raw) {
  const a = /** @type {any} */ (raw && typeof raw === 'object' ? raw : {});
  const str = (/** @type {unknown} */ v, /** @type {number} */ max) => (typeof v === 'string' ? v.slice(0, max) : '');
  /** @type {FleetAnswer} */
  const out = { ok: a.ok === true, text: str(a.text, 16_384) };
  if (a.error && typeof a.error.code === 'string') out.error = { code: a.error.code.slice(0, 40) };
  if (a.started && typeof a.started.name === 'string' && typeof a.started.hostId === 'string') {
    out.started = { name: a.started.name.slice(0, 128), hostId: a.started.hostId.slice(0, 128) };
  }
  if (Array.isArray(a.sessions)) {
    out.sessions = a.sessions.slice(0, 256).filter((/** @type {any} */ s) => s && typeof s.name === 'string' && typeof s.hostId === 'string').map((/** @type {any} */ s) => ({
      name: s.name.slice(0, 128), hostId: s.hostId.slice(0, 128),
      depth: Number.isSafeInteger(s.depth) ? s.depth : 0,
      title: typeof s.title === 'string' ? s.title.slice(0, 200) : null,
      state: str(s.state, 40) || 'unknown',
    }));
  }
  if (typeof a.lines === 'string') out.lines = a.lines.slice(0, 262_144);
  return out;
}

/**
 * The container side of the transport.
 *
 * This is what fleetwright's `fleetwright hook` runs instead of its HTTP post when
 * it finds itself inside a sandbox. It sends NO session name: the socket it is
 * writing to already determines that, and a name in the body would only ever be
 * a claim the host has to decide whether to believe.
 *
 * Never throws for a transport failure — the caller is a SessionStart hook, and
 * a hook that fails must never block a session from starting. It returns a
 * result the caller can spool on instead.
 *
 * @param {{ socketPath?: string, uuid: string, cwd?: string|null, timeoutMs?: number }} opts
 * @returns {Promise<{ ok: boolean, status: number|null, body: Record<string, unknown>|null, error?: string }>}
 */
export function postSessionStart({ socketPath = CONTAINER_SOCKET_PATH, uuid, cwd = null, timeoutMs = 3000 }) {
  return new Promise((resolve) => {
    const payload = JSON.stringify({ uuid, ...(cwd ? { cwd } : {}) });
    /** @param {string} error */
    const fail = (error) => resolve({ ok: false, status: null, body: null, error });

    const req = httpRequest(
      {
        socketPath,
        method: 'POST',
        path: HOOK_PATH,
        // A unix socket has no host, but HTTP/1.1 requires the header. Node
        // sends "localhost" by default; being explicit keeps the request
        // identical whichever way it is built.
        headers: { 'content-type': 'application/json', host: 'hub', 'content-length': Buffer.byteLength(payload) },
        timeout: timeoutMs,
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          text += c;
          if (text.length > MAX_BODY_BYTES) res.destroy();
        });
        res.on('end', () => {
          let body = null;
          try {
            body = JSON.parse(text || '{}');
          } catch {
            /* a non-JSON reply is still a reply; the status is what matters */
          }
          resolve({ ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300, status: res.statusCode ?? null, body });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      fail(`timed out after ${timeoutMs}ms`);
    });
    req.on('error', (e) => fail(e.message));
    req.end(payload);
  });
}

// --- helpers ---------------------------------------------------------------

/**
 * Remove a socket file left behind by a previous run.
 *
 * Deleting it unconditionally would be a way to hijack a live session: unlink
 * the socket a running container is talking to, listen on the same path, and
 * the next report lands in the wrong process. So probe it first, and only clear
 * a path nothing answers on.
 *
 * @param {string} sock
 */
async function clearStaleSocket(sock) {
  try {
    statSync(sock);
  } catch {
    return; // nothing there
  }
  const live = await new Promise((resolve) => {
    const probe = createConnection(sock);
    const done = (/** @type {boolean} */ answer) => {
      probe.destroy();
      resolve(answer);
    };
    probe.setTimeout(1000, () => done(true)); // answered slowly enough to be real
    probe.on('connect', () => done(true));
    probe.on('error', (e) => done(!probeSaysStale(e)));
  });
  if (live) throw new Error(`${sock} is already in use by a live listener`);
  // Recursive for one leftover: a launch that mounted a socket nothing had
  // made, which podman fills in with an empty directory of that name.
  rmSync(sock, { force: true, recursive: true });
}

/**
 * Does a failed probe mean nothing is listening?
 *
 * This used to be `on('error', () => stale)`, and it was right for exactly as
 * long as the hub could always open its own sockets. Under `--userns=nomap`
 * the socket was bind-mounted with `:U`, which chowned it to the session's
 * uid — and the hub, which no longer owned the file, got EACCES on connect.
 * The mount no longer chowns anything, but a socket the hub cannot probe is
 * still not one it may assume is dead.
 * Reading that as "the listener is gone" would unlink a socket a running
 * container is talking to: the exact hijack clearStaleSocket's comment exists
 * to prevent, performed by the hub on itself.
 *
 * So only the two answers that mean "nothing behind this path" count as
 * stale: refused (a socket file with no listener) and gone (raced away
 * between the stat and the connect). Every other error is treated as live,
 * because the cost of that mistake is a start that fails loudly, and the cost
 * of the other is a session whose next report lands in the wrong process.
 *
 * @param {NodeJS.ErrnoException|undefined|null} err
 */
export function probeSaysStale(err) {
  const code = err?.code;
  return code === 'ECONNREFUSED' || code === 'ENOENT';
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
 * @returns {Promise<Record<string, any>|null>} null when unusable
 */
function readJson(req) {
  return new Promise((resolve) => {
    let body = '';
    let bytes = 0;
    let over = false;
    req.on('data', (c) => {
      body += c;
      // Bytes off the chunk, not `body.length`: that is UTF-16 units, and a
      // body of four-byte characters was a quarter the size it looked before
      // the cap fired. The constant says BYTES; now it counts them.
      bytes += c.length;
      if (bytes > MAX_BODY_BYTES && !over) {
        over = true;
        req.destroy();
        resolve(null);
      }
    });
    req.on('end', () => {
      if (over) return;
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
