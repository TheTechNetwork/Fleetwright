// A port inside a session's container, opened for the sidecar: the hub's half
// of a session's page on a phone. docs/browse.md; the box's switchboard is
// src/fleet/host/browse.js.
//
// WHY THE HUB. The container is the hub's: rootless podman keeps containers
// per account, and the sidecar runs as its own user (#270), so it cannot
// reach them and should not be able to. It asks here, over the loopback it
// already speaks to the hub on, with its own token, and gets back one byte
// stream to one port in one session.
//
// HOW. An HTTP upgrade on the hub's own listener, `GET /api/session-port`
// with `Upgrade: fleetwright-port`. The hub starts one small container per
// connection, from the image the session's container was made from, joined
// to that container's network namespace and to nothing else of it: Node, from
// the image, connects to the port on the session's loopback (IPv4, then IPv6,
// because a dev server may listen on either) and pumps its stdin and stdout.
// It says first whether it connected, one byte, so a port nothing listens on
// is an answer with a sentence and not a socket that closes.
//
// WHY NOT EXEC, which is what this did. `podman exec` into the session ran
// the session's own `node`, from a root filesystem the session can write, so
// a session that replaced it was handed every connection a phone made into
// it, and the hub ran a program of the session's choosing whenever somebody
// opened a page. Exec is also the way into a container that runtime escapes
// have come through (runc's CVE-2019-5736 and CVE-2024-21626), and under a
// runtime that gives a session a virtual machine of its own, an exec'd
// process runs on the far side of the boundary the machine is for. Under
// crun this is defence in depth, not a hole closed: the exec'd `node` ran in
// the session's own namespaces either way.
//
// THE HELPER HAS NOTHING TO GIVE AWAY: a read-only root, every capability
// dropped, no new privileges, nothing mounted, the user namespace every
// container that touches a session gets (sandbox-userns.js) and, where this
// box limits its sessions, a few processes and a little memory. No
// `--runtime`: it runs no code a session wrote. NO LOG, because what crosses
// its stdout is the page, and podman would otherwise keep every byte of it in
// the box's journal, where exec kept nothing.
//
// WHAT IS CHECKED, here and again on the box, because each is the one that
// knows:
//
//   - THE CALLER holds the operator's or the sidecar's token.
//   - THE BOX CONTAINS ITS SESSIONS. On a box that runs them as plain panes a
//     session's `localhost` is this box's own, the hub and the sidecar
//     included, so its ports are not opened at all.
//   - THE SESSION is running and was started by the person named.
//   - ITS CONTAINER IS RUNNING, asked of podman and not only of the record,
//     which trails a session that ended by up to a reconcile, and the record
//     again once podman has answered. Podman starts whatever a new container
//     shares a namespace with, so a dial into one that had exited would start
//     the session again with no pane on it, and a page whose server went away
//     asks again every second. What is left is a session that ends by itself
//     between podman's answer and the helper's start, a fraction of a second.
//
// Nothing about the container but its name is taken from the caller: the
// name is checked against the hub's own registry and the container is derived
// from it (podman.js sandboxNames), as files.js derives the volume. The image
// is the one podman says that container was made from, so a box moved to
// another variant since does not pull one for a phone, and it is never
// pulled at all (`--pull=never`).
//
// A HELPER ENDS WITH ITS CONNECTION, and is not counted gone until it has.
// Ending the hub's `podman run` does not end the container it started, and
// a `node` that is its container's first process ignores a signal it has no
// handler for, so the first version left a helper running whenever a
// session's server held a connection the caller had ended, and gave its
// place in the 64 to the next one: 90 were measured running at once. Now the
// image's own tini is first, so the signal podman passes on when the hub is
// stopped ends it; a helper that has not gone two seconds after its caller
// is removed by name with no grace (`rm -f -t 0`); and a connection counts
// against the 64, and against its session's 16, until podman has said its
// helper is gone. One left by a hub that died goes with the session's
// container (podman.js removePortHelpers).

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

import { isValidName } from './names.js';
import { podmanAsync, portHelperPrefix, sandboxNames } from './podman.js';
import { usernsArgs } from './sandbox-userns.js';
import { emailFromActor } from './accounts.js';

/** The upgrade token both ends name. */
export const SESSION_PORT_UPGRADE = 'fleetwright-port';
/** Ports opened at once into sessions on this box: the box's own bound on connections. */
export const MAX_SESSION_PORTS = 64;
/**
 * Into one session at once. A browser opens six connections to a server and
 * a dev server's reload socket is a seventh, so two pages of one session fit;
 * the rest of the 64 stays for the box's other sessions, since every one of
 * these is a container of its own.
 */
export const MAX_PORTS_PER_SESSION = 16;
/** How long a connection inside the container may take to be made. */
const CONNECT_MS = 15_000;
/** How long podman may take to say whether the session's container runs. */
const ASK_MS = 10_000;
/** How long the hub waits for a helper to go by itself once its caller has. */
const GRACE_MS = 2_000;
/**
 * A connection that has carried nothing for this long is closed: the
 * sidecar's own (src/fleet/host/browse.js), for a caller that is not it.
 */
const IDLE_MS = 30 * 60_000;
/** How often, and how many times, removing a helper podman would not remove is tried again. */
const REMOVE_RETRY_MS = 30_000;
const REMOVE_TRIES = 10;
/** What a helper may hold, where the box limits its sessions at all. */
const HELPER_PIDS = '16';
const HELPER_MEMORY = '128m';

/**
 * What the helper runs: connect to the port on the session's loopback, say
 * whether it worked in one byte (1, or 0 and the error's code), then pump.
 * No shell, and the port arrives as an argument, never as text in the script.
 */
export const DIAL_SCRIPT = [
  "const net=require('net');const port=Number(process.argv[1]);const hosts=['127.0.0.1','::1'];let i=0;let why='';",
  '(function go(){let up=false;const s=net.connect({host:hosts[i],port});',
  "s.on('connect',()=>{up=true;process.stdout.write(Buffer.from([1]));process.stdin.pipe(s);s.pipe(process.stdout);process.stdin.on('end',()=>s.end());});",
  // THE REFUSAL WINS: a port refused on IPv4 and unreachable on IPv6 (a
  // container with no IPv6) is a port nothing listens on, not a network fault.
  "s.on('error',(e)=>{if(!up&&(!why||e.code==='ECONNREFUSED'))why=String(e.code||'failed');if(!up&&++i<hosts.length)return go();if(!up){process.stdout.write(Buffer.concat([Buffer.from([0]),Buffer.from(why)]));process.exitCode=3;}process.stdin.destroy();});",
  "s.on('close',()=>process.stdin.destroy());})();",
].join('');

/**
 * A new helper's name: the session's prefix and a random tail, so two at once
 * never share one, nor one left by a hub that has since gone.
 *
 * @param {string} session
 */
function helperName(session) {
  return `${portHelperPrefix(session)}${randomBytes(4).toString('hex')}`;
}

/**
 * The podman command line for one connection: a helper called `helper`, made
 * from `image`, joined to the session's network namespace.
 *
 * TINI FIRST, the image's own (sandbox/Containerfile), so `node` is not the
 * container's first process and a SIGTERM ends it; and no grace when it is
 * stopped, because it holds nothing worth a wait.
 *
 * A LIMIT ONLY WHERE THE BOX SETS ONE. An empty FLEETWRIGHT_SANDBOX_MEMORY or
 * _PIDS_LIMIT takes that limit off the box's sessions (config.js), which is
 * what a box needs whose podman cannot set one for its user, and a helper
 * given one there would be refused, closing every page into every session.
 *
 * @param {import('../config.js').Config} cfg @param {string} session
 * @param {number} port @param {string} image @param {string} helper
 * @returns {[string, string[]]}
 */
export function dialArgv(cfg, session, port, image, helper) {
  const { container } = sandboxNames(session);
  return [
    cfg.podmanBin,
    [
      'run', '--rm', '-i', '--name', helper, '--pull=never',
      ...usernsArgs(cfg), '--network', `container:${container}`,
      '--read-only', '--cap-drop=all', '--security-opt=no-new-privileges',
      ...(cfg.sandboxPidsLimit ? [`--pids-limit=${HELPER_PIDS}`] : []),
      ...(cfg.sandboxMemory ? [`--memory=${HELPER_MEMORY}`] : []),
      '--stop-timeout=0', '--log-driver=none', '--entrypoint', '["/usr/bin/tini","--","node"]',
      image, '-e', DIAL_SCRIPT, String(port),
    ],
  ];
}

/**
 * Remove a helper by its name, at once, and resolve once podman says it is
 * not there. A podman that will not is asked again, a few times, before the
 * hub gives up and leaves it counted: a place in the 64 held by a helper that
 * may still be running is the bound doing its job.
 *
 * @param {import('../config.js').Config} cfg @param {string} helper
 * @param {{ warn?: Function }} [log]
 * @returns {Promise<boolean>} whether it is gone
 */
async function removeHelper(cfg, helper, log) {
  for (let tries = 1; ; tries++) {
    const r = await podmanAsync(cfg, ['rm', '-f', '-i', '-t', '0', helper], { timeout: ASK_MS });
    if (r.status === 0) return true;
    if (tries === 1) log?.warn?.(`session-port: ${helper} was not removed: ${(r.stderr || r.stdout).trim().split('\n').pop()}`);
    if (tries >= REMOVE_TRIES) return false;
    await new Promise((done) => setTimeout(done, REMOVE_RETRY_MS).unref?.());
  }
}

/**
 * Whether the session's container is running, and what it was made from.
 *
 * @param {import('../config.js').Config} cfg @param {string} session
 * @returns {Promise<{ image: string } | { status: number, text: string }>}
 */
async function askContainer(cfg, session) {
  const r = await podmanAsync(cfg, ['container', 'inspect', '--format', '{{.State.Running}} {{.Image}}', sandboxNames(session).container], { timeout: ASK_MS });
  const [running, image] = r.stdout.trim().split(/\s+/);
  if (r.status !== 0 || !image) return { status: 502, text: `This machine could not reach inside ${session}.` };
  if (running !== 'true') return { status: 409, text: `${session} is not running, so nothing is listening in it.` };
  return { image };
}

/**
 * Whether a request is the session-port upgrade.
 *
 * @param {import('node:http').IncomingMessage} req
 */
export function isSessionPortUpgrade(req) {
  const url = new URL(req.url || '/', 'http://localhost');
  return url.pathname === '/api/session-port' && String(req.headers.upgrade || '').toLowerCase() === SESSION_PORT_UPGRADE;
}

/**
 * @typedef {object} SessionPortDeps
 * @property {'operator'|'sidecar'|null} principal  who the request's token says it is
 * @property {boolean} contained  whether this box contains its sessions (http.js uncontained is empty)
 * @property {(name: string) => { status?: string, createdBy?: string|null, startedBy?: string|null }|undefined} record  the hub's own record of a session
 * @property {import('../config.js').Config} cfg  podman, the user namespace and the limits a helper is started with
 * @property {{ info: Function, warn: Function }} [log]
 */

let open = 0;
/** Connections counted per session, for MAX_PORTS_PER_SESSION. @type {Map<string, number>} */
const perSession = new Map();

/**
 * Answer one upgrade: refuse it with a status and a sentence, or switch
 * protocols and join the socket to a connection into the session.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:stream').Duplex} socket
 * @param {Buffer} head
 * @param {SessionPortDeps} deps
 */
export function answerSessionPort(req, socket, head, deps) {
  const url = new URL(req.url || '/', 'http://localhost');
  // FROM THE FIRST LINE: Node takes its own error listener off a socket it
  // hands to an upgrade handler, so a caller that resets before anything is
  // answered was an uncaught exception, and one that left before the
  // connection inside was made left that connection, and its process,
  // running with nobody at the other end.
  let gone = false;
  /** @type {() => void} */
  let onGone = () => {};
  socket.on('error', () => {
    gone = true;
    onGone();
  });
  socket.on('close', () => {
    gone = true;
    onGone();
  });
  /** @param {number} status @param {string} text */
  const refuse = (status, text) => {
    const body = JSON.stringify({ ok: false, text });
    try {
      socket.end(`HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : 'Refused'}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
    } catch { /* already gone */ }
  };
  if (!deps.principal) return refuse(401, 'A session’s port is opened for the fleet’s sidecar, with its token.');
  if (!deps.contained) return refuse(409, 'This machine does not run sessions in containers, so a session here shares the machine’s own addresses and its ports are not opened from a phone.');
  const name = url.searchParams.get('name') || '';
  const owner = (url.searchParams.get('owner') || '').toLowerCase();
  const portText = url.searchParams.get('port') || '';
  if (!isValidName(name) || !owner || !/^[0-9]{1,5}$/.test(portText) || Number(portText) < 1 || Number(portText) > 65535) {
    return refuse(400, 'Say which session, whose, and which port.');
  }
  const port = Number(portText);
  const rec = deps.record(name);
  const whose = rec ? (emailFromActor(rec.createdBy ?? null) ?? String(rec.createdBy || '').toLowerCase()) : null;
  // A session started as a member is the member's; the person who started it
  // opens its ports as they would their own (docs/members.md).
  const startedBy = rec ? emailFromActor(rec.startedBy ?? null) : null;
  if (!rec || (whose !== owner && startedBy !== owner)) return refuse(404, `This machine has no session of yours called ${name}.`);
  if (rec.status !== 'running') return refuse(409, `${name} is not running, so nothing is listening in it.`);
  if (open >= MAX_SESSION_PORTS) return refuse(429, `This machine already has ${MAX_SESSION_PORTS} connections open into sessions.`);

  if ((perSession.get(name) ?? 0) >= MAX_PORTS_PER_SESSION) return refuse(429, `${name} already has ${MAX_PORTS_PER_SESSION} connections open into it.`);

  // COUNTED FROM HERE until podman says the helper is gone: the bound is on
  // what this box runs, and a check in flight is on its way to running one.
  open += 1;
  perSession.set(name, (perSession.get(name) ?? 0) + 1);
  let counted = true;
  const release = () => {
    if (!counted) return;
    counted = false;
    open -= 1;
    const left = (perSession.get(name) ?? 1) - 1;
    if (left > 0) perSession.set(name, left);
    else perSession.delete(name);
  };
  const cfg = deps.cfg;
  askContainer(cfg, name).then(
    (answer) => {
      if (gone) return release();
      if ('status' in answer) {
        release();
        return refuse(answer.status, answer.text);
      }
      // AGAIN, after podman: a stop runs whole while this waited (it is
      // synchronous, sessions.js), so the record says so by now if one did.
      if (deps.record(name)?.status !== 'running') {
        release();
        return refuse(409, `${name} is not running, so nothing is listening in it.`);
      }
      const helper = helperName(name);
      /** @type {import('node:child_process').ChildProcessWithoutNullStreams} */
      let child;
      try {
        const [bin, args] = dialArgv(cfg, name, port, answer.image, helper);
        child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
      } catch {
        release();
        return refuse(502, `This machine could not reach inside ${name}.`);
      }
      join(child, helper);
    },
    () => {
      release();
      refuse(502, `This machine could not reach inside ${name}.`);
    },
  );

  /**
   * @param {import('node:child_process').ChildProcessWithoutNullStreams} child
   * @param {string} helper
   */
  function join(child, helper) {
    let settled = false;
    /** @type {any} */
    let timer = null;
    /** @type {Promise<boolean>|null} */
    let removing = null;
    let started = true;
    // BY NAME, with no grace, and the client after it: the client is the
    // hub's, the helper is podman's, and only removing the helper ends both.
    const remove = () => {
      removing ??= removeHelper(cfg, helper, deps.log).then((goneNow) => {
        try {
          child.kill('SIGKILL');
        } catch { /* already gone */ }
        return goneNow;
      });
      return removing;
    };
    // THE CALLER WENT: stdin ends first, which podman passes to the helper, so
    // the script sees its end, closes its side of the connection and exits
    // when the session's server closes the other. One that holds it open is
    // removed after a moment.
    let stopping = false;
    const stopChild = () => {
      if (stopping) return;
      stopping = true;
      try {
        child.stdin.end();
      } catch { /* already closed */ }
      const grace = setTimeout(() => void remove(), GRACE_MS);
      grace.unref?.();
      child.once('close', () => clearTimeout(grace));
    };
    onGone = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
      }
      stopChild();
    };
    let first = Buffer.alloc(0);
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void remove();
      refuse(504, `Nothing answered on port ${port} in ${name} within ${CONNECT_MS / 1000} seconds.`);
    }, CONNECT_MS);
    timer.unref?.();
    child.stderr.resume();
    child.on('error', () => {
      // Podman did not start, so neither did a helper.
      started = false;
      release();
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      refuse(502, `This machine could not reach inside ${name}.`);
    });
    child.on('close', (code) => {
      // GONE WHEN PODMAN SAYS SO: a `run --rm` that returned the script's own
      // status removed its container first; anything else is removed by name.
      if (started) {
        const done = removing ?? (code === 0 || code === 3 ? Promise.resolve(true) : remove());
        void done.then((goneNow) => { if (goneNow) release(); });
      }
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        const code_ = first.length > 1 && first[0] === 0 ? first.subarray(1).toString('latin1').replace(/[^A-Z_]/g, '').slice(0, 32) : '';
        refuse(502, code_ === 'ECONNREFUSED' ? `Nothing is listening on port ${port} in ${name}.` : `Port ${port} in ${name} could not be reached${code_ ? ` (${code_})` : ''}.`);
        return;
      }
      // END, not destroy: what the helper wrote last is still in the
      // socket's buffer, and the page's last bytes are usually the ones that
      // finish it.
      socket.end();
    });
    /** @param {Buffer} chunk */
    const onFirst = (chunk) => {
      if (settled) return;
      first = Buffer.concat([first, chunk]);
      if (first[0] !== 1) return; // a 0 and its code, read on close
      settled = true;
      if (gone) return stopChild();
      clearTimeout(timer);
      child.stdout.off('data', onFirst);
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: ${SESSION_PORT_UPGRADE}\r\nconnection: Upgrade\r\n\r\n`);
      if (first.length > 1) socket.write(first.subarray(1));
      if (head?.length) child.stdin.write(head);
      child.stdout.pipe(/** @type {any} */ (socket));
      socket.pipe(child.stdin);
      child.stdin.on('error', () => socket.destroy());
      /** @type {any} */ (socket).setTimeout?.(IDLE_MS, () => socket.destroy());
      deps.log?.info?.(`session-port: ${name}:${port} opened for ${owner}`);
    };
    child.stdout.on('data', onFirst);
  }
}
