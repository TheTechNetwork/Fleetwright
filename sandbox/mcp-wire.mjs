// The MCP protocol's plumbing, once, for the three MCP servers this
// repository ships (docs/mcp.md, "Two eras").
//
//   src/mcp/server.js           the fleet, on stdio (bin/fleetwright-mcp) and
//                               over HTTP from both coordinators
//   sandbox/session-fleet-mcp.mjs  a session's tool for starting sessions of
//                               its own, mounted beside this file by the box
//   sandbox/reverse-api-mcp.mjs the reverse API, in the browser image
//
// WHY ONE FILE. The three hand-rolled loops had already come to disagree: the
// fleet's answered a version it supports and the other two echoed whatever a
// client asked for, `2099-01-01` included; one read every line in turn and
// the others ran them all at once; one checked `jsonrpc` and two did not. The
// 2026-07-28 revision adds the same work to all three, `server/discover`, the
// per-request `_meta`, `resultType`, MCP tasks, and done three times it would
// be three ways to be wrong. This file owns the protocol and nothing else: the
// tools, what they do and what they say are each server's own.
//
// WHY HERE. `sandbox/` is the one directory all three can reach. The session
// image is built from it alone, the box mounts the session-tree tool out of
// it, and `src/mcp/` imports from it. NODE'S OWN MODULES AND NOTHING ELSE,
// for the reason the two sandbox servers already gave: no install step
// between this file and the container that runs it.
//
// TWO ERAS, DECIDED PER MESSAGE.
//
//   LEGACY (2024-11-05 to 2025-11-25): `initialize` first, a version agreed
//   for the conversation, `ping`, and results with no `resultType`. A client
//   that opens this way gets exactly what it got before this file existed,
//   and test/mcp-legacy-wire.test.js holds the fleet server to that byte for
//   byte.
//
//   MODERN (2026-07-28): no handshake. Every request carries its own version
//   and the client's capabilities in `_meta`, every result says what kind it
//   is (`resultType`), and `server/discover` is how a client learns what the
//   server speaks. Claude Code from 2.1.292 opens with it on stdio, and falls
//   back to `initialize` on `-32601`, which is what every server here answered
//   until this file; measured on 2.1.346 and 2.1.353.
//
// A request is modern when it says so in `_meta`; `server/discover` is modern
// whatever it carries, because it is how a client finds out. Nothing is
// inferred from what came before, because the modern revision is stateless:
// two requests on one connection need not even be from one client.
//
// MCP TASKS (`io.modelcontextprotocol/tasks`, SEP-2663) are an extension of
// the modern era only. A server offers them by passing `tasks`; a tool call
// gets `ctx.tasks` true only when the request is modern AND declared the
// extension in its own `clientCapabilities`, and a server MUST NOT return a
// task handle otherwise. This file enforces that rather than trusting each
// server to remember: a handle returned to a request that may not have one
// is a bug in the server, and is answered as one.
//
// WHAT IS NOT HERE, ON PURPOSE. Logging: deprecated in this revision, and a
// server MUST NOT send `notifications/message` to a request that did not set
// a level. None of these servers has anything request-scoped to log, so a
// level is accepted and nothing is sent. Progress: Claude Code sends a
// `progressToken` and was measured never to show progress to a model. Roots,
// sampling and elicitation: deprecated, or not used.

// NO IMPORTS AT ALL, not even Node's own. The fleet's server is bundled into
// the Worker too, and workerd has no `node:readline`: imported at the top of
// this file it took the whole coordinator down at boot (worker/test/live.test.js
// caught it). A stream is split into lines here instead, which is all
// readline was doing.

/**
 * A function a table holds under that name itself, or null: never one it
 * inherits from Object.prototype. For every lookup keyed by a name off the
 * wire, which a client chooses and may choose to be `constructor`.
 *
 * @template {Function} F
 * @param {Record<string, F>|null|undefined} table @param {string} name
 * @returns {F|null}
 */
export function ownFunction(table, name) {
  if (!table || !Object.hasOwn(table, name)) return null;
  const it = table[name];
  return typeof it === 'function' ? it : null;
}

/** The revision of the protocol this file speaks beside the legacy ones. */
export const MODERN = '2026-07-28';

/** The legacy revisions, newest first. Nothing in tools/list or tools/call differs across them. */
export const LEGACY = Object.freeze(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);

/** Where the modern revision carries what a handshake used to. */
export const META = Object.freeze({
  version: 'io.modelcontextprotocol/protocolVersion',
  capabilities: 'io.modelcontextprotocol/clientCapabilities',
  clientInfo: 'io.modelcontextprotocol/clientInfo',
  serverInfo: 'io.modelcontextprotocol/serverInfo',
  logLevel: 'io.modelcontextprotocol/logLevel',
});

/** The MCP tasks extension's name, as a client declares it and a server offers it. */
export const TASKS = 'io.modelcontextprotocol/tasks';

/** JSON-RPC and MCP error codes this file answers with. */
export const CODES = Object.freeze({
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  // A Streamable HTTP header that does not match the body (SEP-2243).
  headerMismatch: -32020,
  // A request that needs a capability the client did not declare: here, an
  // MCP task method from a client that did not declare the extension.
  missingCapability: -32021,
  // A modern request for a version this server does not speak.
  unsupportedVersion: -32022,
});

/** What an unknown, expired or somebody else's MCP task is answered: one sentence for all three, so the answer says nothing about which. */
export const NO_SUCH_TASK = 'Failed to retrieve task: Task not found, or it has expired.';

/**
 * An error that is the protocol's, with its code and, where the spec gives
 * one, its `data`. Anything else thrown inside a handler is the server's own
 * fault, and is answered -32603 with its message.
 */
export class McpError extends Error {
  /** @param {number} code @param {string} message @param {unknown} [data] */
  constructor(code, message, data) {
    super(message);
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

/**
 * Which era a message is in, and the version it named.
 *
 * @param {any} message
 * @returns {{ modern: boolean, version: string|null }}
 */
export function eraOf(message) {
  const said = message?.params?._meta?.[META.version];
  if (typeof said === 'string') return { modern: true, version: said };
  if (message?.method === 'server/discover') return { modern: true, version: MODERN };
  return { modern: false, version: null };
}

/**
 * Whether a JSON-RPC batch is still allowed under this version. Batches were
 * removed in 2025-06-18, so a conversation that agreed that or later, or a
 * modern request, may not send one; one that agreed nothing, or an older
 * revision, may, which is what this server always did.
 *
 * @param {string|null|undefined} version
 */
export function batchAllowed(version) {
  // The versions are dates, so they compare as strings.
  return !version || version < '2025-06-18';
}

/** Did this modern request declare the MCP tasks extension? @param {any} message */
export function declaresTasks(message) {
  const caps = message?.params?._meta?.[META.capabilities];
  return Boolean(caps && typeof caps === 'object' && caps.extensions && typeof caps.extensions === 'object' && Object.hasOwn(caps.extensions, TASKS));
}

/**
 * @typedef {object} CallContext
 * @property {'legacy'|'modern'} era
 * @property {string|null} version   the version the request named, or the conversation agreed
 * @property {boolean} tasks         this request may be answered with an MCP task handle
 * @property {AbortSignal} signal    aborted when the client cancels the request
 * @property {any} meta              the request's own `_meta`, or {}
 */

/**
 * @typedef {object} Task
 * @property {string} taskId
 * @property {'working'|'input_required'|'completed'|'failed'|'cancelled'} status
 * @property {string} [statusMessage]
 * @property {string} createdAt
 * @property {string} lastUpdatedAt
 * @property {number} ttlMs
 * @property {number} [pollIntervalMs]
 * @property {any} [result]   a CallToolResult, once `completed`
 * @property {{ code: number, message: string }} [error]   a JSON-RPC error, once `failed`
 */

/**
 * @typedef {object} Spec
 * @property {{ name: string, version: string }} serverInfo
 * @property {readonly string[]} [legacyVersions]   newest first; the first is the answer to a version it does not know
 * @property {Record<string, unknown>} [legacyCapabilities]  what `initialize` declares, as it always has
 * @property {(era: 'legacy'|'modern') => string|null} [instructions]
 * @property {(era: 'legacy'|'modern') => any[]} tools
 * @property {(params: any, ctx: CallContext) => Promise<any>} call
 *   a CallToolResult, or, where `ctx.tasks`, a task handle with `resultType: 'task'`
 * @property {{ get: (taskId: string, ctx: CallContext) => Promise<Task|null>, cancel: (taskId: string, ctx: CallContext) => Promise<Task|null> }} [tasks]
 *   offering MCP tasks. Null from either is "no such task", which this file
 *   answers -32602 in one sentence whatever the reason (NO_SUCH_TASK). What
 *   `cancel` answers otherwise is the server's business: the client is told
 *   only that it was heard, and a `tasks/get` after it is how it learns the
 *   rest, so a server that honours a cancel keeps `cancelled` and answers it
 *   from then on.
 * @property {Record<string, (params: any, ctx: CallContext) => Promise<any>>} [legacyMethods]  more legacy-only methods
 * @property {(method: string) => string} [unknownMethod]  the words for -32601
 */

/**
 * One server's protocol, from a description of its tools.
 *
 * `handle` is one message in and one reply out, for HTTP and for tests.
 * `line` is one line of stdio, written when it is answered. `attachStdio`
 * reads a stream of them, each request on its own, so a `ping` or a second
 * call is answered while a long one is still going, and a client's
 * `notifications/cancelled` aborts the request it names.
 *
 * @param {Spec} spec
 */
export function serveMcp(spec) {
  const legacyVersions = spec.legacyVersions ?? LEGACY;
  const unknownMethod = spec.unknownMethod ?? ((/** @type {string} */ m) => `unknown method ${m}`);
  const offersTasks = Boolean(spec.tasks);

  /** The modern result's own envelope: what kind it is, and whose. @param {any} result @param {string} [kind] */
  const modern = (result, kind = 'complete') => {
    const { resultType = kind, _meta, ...rest } = result ?? {};
    return { resultType, ...rest, _meta: { ...(_meta ?? {}), [META.serverInfo]: spec.serverInfo } };
  };

  /** What the modern revision calls a cacheable result: for this long, for whom. Nothing here is cached: tools can change with a server's settings and instructions with a fleet's move. */
  const cacheable = { ttlMs: 0, cacheScope: 'private' };

  /** @param {'legacy'|'modern'} era */
  const capabilities = (era) =>
    era === 'legacy'
      ? (spec.legacyCapabilities ?? { tools: {} })
      : { tools: {}, ...(offersTasks ? { extensions: { [TASKS]: {} } } : {}) };

  /**
   * @param {any} message
   * @param {{ signal?: AbortSignal, conversation?: { agreed: string|null } }} [opts]
   * @returns {Promise<any>}  the result, or undefined for a notification
   */
  async function dispatch(message, opts = {}) {
    const { modern: isModern, version } = eraOf(message);
    const params = message.params && typeof message.params === 'object' ? message.params : {};
    /** @type {CallContext} */
    const ctx = {
      era: isModern ? 'modern' : 'legacy',
      version: isModern ? version : (opts.conversation?.agreed ?? null),
      tasks: false,
      signal: opts.signal ?? new AbortController().signal,
      meta: params._meta && typeof params._meta === 'object' ? params._meta : {},
    };

    if (message.method === 'notifications/cancelled' || message.method === 'notifications/initialized') return undefined;

    if (isModern) {
      if (message.method === 'server/discover') {
        return modern({
          supportedVersions: [MODERN, ...legacyVersions],
          capabilities: capabilities('modern'),
          ...(spec.instructions?.('modern') ? { instructions: spec.instructions('modern') } : {}),
          ...cacheable,
        });
      }
      // A VERSION IT DOES NOT SPEAK is refused with the ones it does, so the
      // client can choose again rather than guess (-32022): every one, as
      // `server/discover` lists them, the legacy ones through `initialize`.
      if (version !== MODERN) {
        throw new McpError(CODES.unsupportedVersion, `Unsupported protocol version: ${String(version).slice(0, 40)}`, { supported: [MODERN, ...legacyVersions], requested: version });
      }
      ctx.tasks = offersTasks && declaresTasks(message);
      switch (message.method) {
        case 'tools/list':
          return modern({ tools: spec.tools('modern'), ...cacheable });
        case 'tools/call': {
          const result = await spec.call(params, ctx);
          if (result?.resultType === 'task') {
            // A HANDLE ONLY WHERE ONE WAS ASKED FOR (SEP-2663, MUST). Not a
            // client's mistake to answer as one: the server returned it.
            if (!ctx.tasks) throw new McpError(CODES.internal, 'this server returned an MCP task to a request that did not declare the tasks extension');
            return modern(result, 'task');
          }
          return modern(result);
        }
        case 'tasks/get':
        case 'tasks/cancel':
        case 'tasks/update': {
          if (!offersTasks) break;
          // ONLY FOR A CLIENT THAT DECLARED THE EXTENSION, on this request
          // (SEP-2663, MUST): one that did not is told which capability it
          // is missing, before anything is looked up.
          if (!ctx.tasks) throw new McpError(CODES.missingCapability, 'Missing required client capability', { requiredCapabilities: { extensions: { [TASKS]: {} } } });
          const taskId = typeof params.taskId === 'string' ? params.taskId : '';
          if (message.method === 'tasks/get') {
            const task = taskId ? await spec.tasks?.get(taskId, ctx) : null;
            if (!task) throw new McpError(CODES.invalidParams, NO_SUCH_TASK);
            return modern(task);
          }
          // AN EMPTY ACKNOWLEDGEMENT for a task this server knows (SEP-2663,
          // MUST), and nothing else: a cancel is heard, and whether and when
          // it takes effect is for `tasks/get` to say. An update likewise,
          // though nothing here ever waits for input, so there is never
          // anything to update with (docs/mcp.md).
          const known = taskId ? await (message.method === 'tasks/cancel' ? spec.tasks?.cancel(taskId, ctx) : spec.tasks?.get(taskId, ctx)) : null;
          if (!known) throw new McpError(CODES.invalidParams, NO_SUCH_TASK);
          return modern({});
        }
        default:
          break;
      }
      // `ping`, `logging/setLevel`, `initialize`, `tasks/result` and
      // `tasks/list` are not methods of this revision: each is -32601.
      throw new McpError(CODES.methodNotFound, unknownMethod(String(message.method)));
    }

    switch (message.method) {
      case 'initialize': {
        // The client's revision when it is one this server speaks; its own
        // newest otherwise, which is what tells a client it is talking to
        // something older. NEVER AN ECHO: a server must answer with a version
        // it supports, and two of these servers used to claim whatever they
        // were asked, `2099-01-01` included.
        const asked = String(message.params?.protocolVersion || '');
        const agreed = legacyVersions.includes(asked) ? asked : legacyVersions[0];
        if (opts.conversation) opts.conversation.agreed = agreed;
        const instructions = spec.instructions?.('legacy');
        return {
          protocolVersion: agreed,
          capabilities: capabilities('legacy'),
          serverInfo: spec.serverInfo,
          ...(instructions ? { instructions } : {}),
        };
      }
      case 'ping':
        return {};
      case 'tools/list':
        return { tools: spec.tools('legacy') };
      case 'tools/call': {
        const result = await spec.call(params, ctx);
        if (result?.resultType === 'task') throw new McpError(CODES.internal, 'this server returned an MCP task to a legacy request');
        return result;
      }
      default: {
        // ITS OWN METHODS, NEVER WHAT A TABLE INHERITS. Read as
        // `legacyMethods[method]`, a client's `constructor` reached Object
        // and was called with its params, which came back as a result, and
        // `hasOwnProperty` or `__proto__` was a -32603. A method is one this
        // server named, as a function, or it is unknown.
        const extra = ownFunction(spec.legacyMethods, String(message.method));
        if (extra) return extra(params, ctx);
        throw new McpError(CODES.methodNotFound, unknownMethod(String(message.method)));
      }
    }
  }

  /**
   * One JSON-RPC message in, one reply out, or null when there is nobody to
   * answer: a notification, or a request the client cancelled.
   *
   * @param {any} message
   * @param {{ signal?: AbortSignal, conversation?: { agreed: string|null } }} [opts]
   * @returns {Promise<any|null>}
   */
  async function handle(message, opts = {}) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return { jsonrpc: '2.0', id: null, error: { code: CODES.invalidRequest, message: 'Invalid Request: not a JSON-RPC message' } };
    }
    // A NOTIFICATION HAS NO ID AND GETS NO REPLY. Answering one is a protocol
    // error that some clients tolerate and others hang on.
    const isNotification = message.id === undefined || message.id === null;
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      // A response to a request this server never made, or a message with
      // no `jsonrpc`: there is nothing to do with it, and a request among
      // them is answered so its sender is not left waiting.
      if (isNotification || message.method === undefined) return null;
      return { jsonrpc: '2.0', id: message.id, error: { code: CODES.invalidRequest, message: 'Invalid Request: jsonrpc must be "2.0"' } };
    }
    try {
      const result = await dispatch(message, opts);
      if (isNotification || result === undefined || opts.signal?.aborted) return null;
      return { jsonrpc: '2.0', id: message.id, result };
    } catch (e) {
      if (isNotification || opts.signal?.aborted) return null;
      const err = /** @type {any} */ (e);
      return {
        jsonrpc: '2.0',
        id: message.id,
        error: { code: typeof err?.code === 'number' ? err.code : CODES.internal, message: String(err?.message || err), ...(err instanceof McpError && err.data !== undefined ? { data: err.data } : {}) },
      };
    }
  }

  /**
   * A conversation over a stream: what it agreed, and the requests still
   * being answered, so a cancel can find the one it names.
   */
  function conversation() {
    return { agreed: /** @type {string|null} */ (null), running: /** @type {Map<unknown, AbortController>} */ (new Map()) };
  }

  /**
   * One line of a stream, answered through `write` when it is done.
   *
   * @param {string} text
   * @param {{ write: (line: string) => void, conversation: ReturnType<typeof conversation>, log?: (m: string) => void }} io
   */
  async function line(text, io) {
    const trimmed = text.trim();
    if (!trimmed) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      // No id to answer against, and the spec's answer for that: -32700
      // with a null id, so the client sees why rather than waiting.
      io.log?.('mcp: a line that was not JSON');
      io.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: CODES.parse, message: 'Parse error: that line is not JSON' } }));
      return;
    }
    // A BATCH IS A LIST, and only where the revision still has them.
    if (Array.isArray(message)) {
      const versions = message.map((m) => (eraOf(m).modern ? eraOf(m).version : io.conversation.agreed));
      if (!message.length || versions.some((v) => !batchAllowed(v))) {
        io.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: CODES.invalidRequest, message: 'Invalid Request: JSON-RPC batches were removed in 2025-06-18; send one message at a time' } }));
        return;
      }
      const replies = [];
      for (const one of message) {
        const reply = await handle(one, { conversation: io.conversation });
        if (reply) replies.push(reply);
      }
      // All notifications: nothing to write. Answering `[]` is a JSON-RPC error.
      if (replies.length) io.write(JSON.stringify(replies));
      return;
    }
    // A CANCEL ENDS THE REQUEST IT NAMES, which then answers nothing: the
    // client has stopped waiting for it, and the spec says not to reply.
    if (message?.method === 'notifications/cancelled') {
      io.conversation.running.get(message.params?.requestId)?.abort();
      return;
    }
    const isRequest = message && typeof message === 'object' && message.id !== undefined && message.id !== null;
    const control = isRequest ? new AbortController() : null;
    if (control) io.conversation.running.set(message.id, control);
    try {
      const reply = await handle(message, { signal: control?.signal, conversation: io.conversation });
      if (reply) io.write(JSON.stringify(reply));
    } finally {
      if (control && io.conversation.running.get(message.id) === control) io.conversation.running.delete(message.id);
    }
  }

  /**
   * Serve a stream, one JSON-RPC message to a line, each request on its own.
   *
   * CONCURRENT, AND THAT IS THE POINT. The fleet's stdio loop used to wait
   * for each line before reading the next, so a cancel for a five-minute
   * `fleet_await` was not even read until the await returned, and a `ping`
   * sent meanwhile went unanswered for as long. A reply is one write of one
   * line, so two answered at once cannot interleave.
   *
   * @param {NodeJS.ReadableStream} input
   * @param {{ write: (line: string) => void, log?: (m: string) => void, onClose?: () => void }} io
   */
  function attachStdio(input, io) {
    const convo = conversation();
    const one = (/** @type {string} */ text) => {
      line(text, { write: io.write, conversation: convo, log: io.log }).catch((e) => io.log?.(`mcp: ${e?.message || e}`));
    };
    let held = '';
    // Decoded by the stream, so a character split across two chunks arrives whole.
    /** @type {any} */ (input).setEncoding?.('utf8');
    input.on('data', (chunk) => {
      held += String(chunk);
      for (let at = held.indexOf('\n'); at >= 0; at = held.indexOf('\n')) {
        one(held.slice(0, at).replace(/\r$/, ''));
        held = held.slice(at + 1);
      }
    });
    input.on('end', () => {
      if (held) one(held);
      held = '';
      io.onClose?.();
    });
    return convo;
  }

  return { handle, line, conversation, attachStdio, offersTasks };
}

/**
 * The time a task record keeps, as the spec writes times: ISO 8601, UTC.
 * @param {number} ms
 */
export function isoTime(ms) {
  return new Date(ms).toISOString();
}
