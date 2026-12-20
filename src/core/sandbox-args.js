// FLEETWRIGHT_SANDBOX_ARGS, checked.
//
// The escape hatch is real and worth keeping: extra mounts, --device=/dev/kvm
// for an emulator, a --network somebody's deployment needs. But it is spliced
// straight into `podman run`, and a handful of the things it can say do not
// extend the sandbox — they REMOVE it, quietly, while every document in this
// repository goes on describing a session as contained.
//
// That is the shape this project keeps producing: true where it was written,
// quietly false one layer up. `docs/design.md` says a session gets root inside
// a container that maps to an unprivileged host user. `--privileged` in an env
// file makes that sentence false and changes nothing anybody can see.
//
// So the sandbox-defeating ones are refused BY NAME, at startup, before a
// session exists. Loudly, because a host whose sandbox is not a sandbox should
// not start quietly — and with an escape hatch that has to be typed, because
// somebody with a real reason should not be forced to patch the source.
//
// WHAT THIS IS NOT: a defence against whoever can write the env file. They own
// the box. It is a defence against the option someone pasted from a forum three
// months ago and nobody re-read.

/**
 * The spellings a boolean flag is on in, as podman's flag parser takes them
 * (pflag, through Go's strconv.ParseBool): `--flag` alone, or `--flag=` one of
 * these. `--privileged=true` is `--privileged`, and a check that knew only
 * the bare form passed it (review of R1-H); `--privileged=false` is not.
 */
const TRUE_WORDS = new Set(['1', 't', 'T', 'TRUE', 'true', 'True']);

/** Is this argument the boolean flag `name`, set on? @param {string} arg @param {string} name */
function flagOn(arg, name) {
  if (arg === name) return true;
  return arg.startsWith(`${name}=`) && TRUE_WORDS.has(arg.slice(name.length + 1));
}

/**
 * The capabilities a `--cap-add` value names, as podman reads it: a CSV
 * record (a string slice flag, so quotes are stripped and commas separate),
 * each name case-insensitive with or without `CAP_`. Upper case, without the
 * prefix. One reading for both lists below, because two had drifted:
 * `--cap-add=sys_admin,chown` and `--cap-add=CAP_SYS_ADMIN` passed the
 * containment check, and `--cap-add='"NET_ADMIN"'` the limit's.
 *
 * @param {string} value
 * @returns {string[]}
 */
export function capsNamed(value) {
  /** @type {string[]} */
  const out = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (quoted) {
      if (c === '"' && value[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { out.push(field); field = ''; }
    else field += c;
  }
  out.push(field);
  return out.map((f) => f.trim().toUpperCase().replace(/^CAP_/, '')).filter(Boolean);
}

/** Does this `--cap-add` (either spelling) add one of `caps`? @param {string} a @param {string|undefined} next @param {string[]} caps */
const addsCap = (a, next, caps) => /^--cap-add(=|$)/.test(a) && capsNamed(val(a, next) ?? '').some((c) => caps.includes(c));

/**
 * The short flags of `podman run` a cluster may hold, as its flag parser
 * reads one (pflag): `-dP`, `-itP` and `-tp2222:22` are `-d -P`, `-i -t -P`
 * and `-t -p 2222:22`. Booleans go on; the first flag that takes a value
 * takes the rest of the token (after an `=`, if one follows it) or, when
 * there is no rest, the next argument, and ends the cluster. A letter that is
 * neither is not read at all, so a token this does not know is never taken
 * for one it does (review of R1-H: `-dP` published every port unflagged).
 */
const SHORT_BOOLEANS = new Set(['d', 'i', 't', 'q', 'P']);
const SHORT_VALUED = new Set(['a', 'c', 'e', 'h', 'l', 'm', 'p', 'u', 'v', 'w']);

/**
 * A single-dash cluster of short flags, read: the booleans it sets, and the
 * flag that takes a value with that value and whether it came from the next
 * argument. Null for a long option or a letter this does not know.
 *
 * @param {string} a @param {string|undefined} next
 * @returns {{ on: Set<string>, flag: string|null, value: string|undefined, fromNext: boolean }|null}
 */
function shortFlags(a, next) {
  if (!/^-[A-Za-z]/.test(a)) return null;
  const on = new Set();
  for (let i = 1; i < a.length; i++) {
    const c = a[i];
    if (SHORT_VALUED.has(c)) {
      const rest = a.slice(i + 1).replace(/^=/, '');
      return rest ? { on, flag: c, value: rest, fromNext: false } : { on, flag: c, value: next, fromNext: true };
    }
    if (!SHORT_BOOLEANS.has(c)) return null;
    on.add(c);
  }
  return { on, flag: null, value: undefined, fromNext: false };
}

/** Does this flag take its value from the next argument, `--flag value`? @param {string} a */
const valueNext = (a) => !a.includes('=');
/** A flag that takes no value: nothing after it is its. */
const noValue = () => false;

/**
 * Options that end containment rather than adjust it.
 *
 * Each entry is [matcher, why, whether its value is the next argument]. `why`
 * is shown to a person, so it says what the option does to this system, not
 * what the manual says it does.
 *
 * @type {Array<[(arg: string, next: string|undefined) => boolean, string, (arg: string) => boolean]>}
 */
const UNSAFE = [
  [(a) => flagOn(a, '--privileged'), 'gives the session every capability on the host — the container stops being a boundary', noValue],
  [
    (a, next) => /^--(net|network)(=|$)/.test(a) && val(a, next) === 'host',
    'puts the session on the host network: it can reach 127.0.0.1:8790, the hub\'s own loopback API — tokened, but a session should not have a route to it at all',
    valueNext,
  ],
  [(a, next) => /^--pid(=|$)/.test(a) && val(a, next) === 'host', 'lets the session see and signal every process on the box, including fleetwright', valueNext],
  [(a, next) => /^--ipc(=|$)/.test(a) && val(a, next) === 'host', 'shares the host IPC namespace with the session', valueNext],
  [(a, next) => /^--uts(=|$)/.test(a) && val(a, next) === 'host', 'shares the host UTS namespace with the session', valueNext],
  [
    (a, next) => /^--userns(=|$)/.test(a) && val(a, next) === 'host',
    'turns off the user namespace, so container root IS host root — this is the single line that makes IS_SANDBOX a lie',
    valueNext,
  ],
  [
    (a, next) => addsCap(a, next, ['ALL', 'SYS_ADMIN', 'SYS_PTRACE', 'SYS_MODULE', 'SYS_RAWIO']),
    'adds a capability that is equivalent to host root from inside a container',
    valueNext,
  ],
  [
    (a, next) => /^--security-opt(=|$)/.test(a) && /^(seccomp=unconfined|apparmor=unconfined|label=disable)$/i.test(val(a, next) || ''),
    'removes the kernel-level confinement the container runtime applies by default',
    valueNext,
  ],
  [
    (a, next) => (/^(--volume|--mount)(=|$)/.test(a) && mountsSensitiveHostPath(val(a, next) || ''))
      || (shortFlags(a, next)?.flag === 'v' && mountsSensitiveHostPath(shortFlags(a, next)?.value || '')),
    'bind-mounts a host path that hands the session the box itself — the root, the container socket, /etc, a credential directory',
    (a) => /^--(volume|mount)$/.test(a) || Boolean(shortFlags(a, undefined)?.fromNext),
  ],
];

/** `--flag=value` or `--flag value`. @param {string} arg @param {string|undefined} next */
function val(arg, next) {
  const eq = arg.indexOf('=');
  return eq >= 0 ? arg.slice(eq + 1) : next;
}

/**
 * Host paths a session must never be handed, however the mount is spelled.
 *
 * The first version refused exactly one host side, `/`, and drew the line
 * there because it was the unarguable one. It was also the one nobody types:
 * the mount that actually defeats the sandbox is the container runtime's own
 * socket — `-v /run/podman/podman.sock:/run/podman.sock` is a forum snippet
 * for "let the agent build images", and inside a root-capable container it
 * is the whole host. The others below are the same shape: a directory whose
 * presence inside the session means the session has the box's keys, its
 * accounts, or its process table, and the escape hatch this guards is pitched
 * for "an extra mount" in so many words.
 *
 * STILL A LIST OF NAMES, and still deliberately short. A mount under /srv or
 * /home/agent/shared is what the hatch is for, and refusing the operator's
 * own choice of directory is how a check gets deleted. What is here is what
 * cannot be a deliberate choice for a contained session.
 */
const NEVER_MOUNT = [
  // The whole box.
  '/',
  // The container runtime's socket: root on the host, one API call away.
  '/run/podman',
  '/var/run/podman',
  '/run/docker.sock',
  '/var/run/docker.sock',
  // Every credential the box holds, and the sudoers rules that make it root.
  '/etc',
  '/root',
  // The process table, the kernel, the devices — the namespaces exist to hide
  // exactly these.
  '/proc',
  '/sys',
  '/dev',
  // Runtime state: sockets for every service on the box, including this one.
  '/run',
  '/var/run',
];

/** Dot-directories that are a credential store wherever they live. */
const NEVER_MOUNT_DIRS = new Set(['.ssh', '.gnupg', '.aws', '.claude', '.config', '.kube', '.docker']);

/**
 * The host side of a mount spec, in either spelling.
 *
 *   -v /host/path:/in/container[:opts]
 *   --mount type=bind,source=/host/path,target=/in/container
 *
 * @param {string} spec
 */
function hostSideOf(spec) {
  if (!spec) return '';
  if (spec.includes('=')) return /(?:^|,)(?:source|src)=([^,]*)/.exec(spec)?.[1] || '';
  return spec.split(':')[0];
}

/**
 * Does this mount hand the session a path it must never have?
 *
 * Matched by path segment, so `/etc` refuses `/etc/ssh` and does not refuse
 * `/etcetera`. `~` and `$HOME` are left alone: podman does not expand them
 * either, so a spec that uses them fails at podman with its own message.
 *
 * @param {string} spec
 */
function mountsSensitiveHostPath(spec) {
  const host = hostSideOf(spec).replace(/\/+$/, '') || (spec ? '/' : '');
  if (!host) return false;
  if (host === '/') return true;
  const segments = host.split('/').filter(Boolean);
  for (const never of NEVER_MOUNT) {
    if (never === '/') continue;
    const want = never.split('/').filter(Boolean);
    if (want.every((seg, i) => segments[i] === seg)) return true;
  }
  return segments.some((seg) => NEVER_MOUNT_DIRS.has(seg));
}

/**
 * @param {string[]} args
 * @returns {Array<{ arg: string, why: string }>} empty when nothing is wrong
 */
export function unsafeSandboxArgs(args) {
  return matching(UNSAFE, args);
}

/**
 * Every argument one of `list` matches, as typed: with its value when the
 * value is the next argument, so a refusal names what the operator wrote.
 *
 * @param {Array<[(arg: string, next: string|undefined) => boolean, string, (arg: string) => boolean]>} list
 * @param {string[]} args
 * @returns {Array<{ arg: string, why: string }>}
 */
function matching(list, args) {
  const found = [];
  for (let i = 0; i < args.length; i++) {
    for (const [matches, why, takesNext] of list) {
      if (matches(args[i], args[i + 1])) {
        found.push({ arg: args[i + 1] !== undefined && takesNext(args[i]) ? `${args[i]} ${args[i + 1]}` : args[i], why });
        break;
      }
    }
  }
  return found;
}

/**
 * The message a host refuses to start with.
 *
 * Names every offending option and what it does, then the one way to proceed
 * anyway — because a refusal a person cannot act on gets worked around by
 * deleting the check.
 *
 * @param {Array<{ arg: string, why: string }>} found
 */
export function unsafeSandboxMessage(found) {
  return [
    `FLEETWRIGHT_SANDBOX_ARGS contains ${found.length === 1 ? 'an option that removes' : 'options that remove'} the sandbox:`,
    ...found.map((f) => `  ${f.arg}\n    ${f.why}`),
    '',
    'Sessions run root-capable code, and every document here describes them as contained.',
    'Refusing to start rather than describing a box that way while it is not.',
    '',
    'If this is deliberate, say so explicitly:',
    '  FLEETWRIGHT_SANDBOX_ALLOW_UNSAFE_ARGS=1',
    'It stays in the log on every start, so nobody inherits it by accident.',
  ].join('\n');
}

/**
 * Options that give a session a way out that is not its person's proxy, when
 * the box limits where sessions may reach (core/egress.js, docs/security.md
 * G18).
 *
 * A LIMIT IS A ROUTING FACT, and these change the routing. The limit puts a
 * session on its person's internal network and nowhere else, so its only path
 * out is the proxy; FLEETWRIGHT_SANDBOX_ARGS is appended after that on the
 * launch line, so a `--network` here put the session on a second network
 * beside it with a route of its own, while the box went on saying its
 * sessions were limited. An address or a MAC chosen here lets a session take
 * another's place on its network, and NET_ADMIN or NET_RAW lets it add a
 * route or forge a source address, where the proxy knows a session by its
 * address.
 *
 * NOT IN UNSAFE ABOVE, on purpose. None of these ends containment: a box
 * with `--network mynet` still contains its sessions, and saying otherwise
 * would bar every member from it (docs/security.md G8). They end the LIMIT,
 * so config.js resolveEgress refuses them only where there is a limit to end,
 * and a box whose operator says so is open and says why (`egressWhy: args`).
 *
 * `--cap-add all` and `--privileged` are here as well as there: both hold
 * NET_ADMIN, and with the unsafe escape hatch typed they would otherwise pass
 * this list while the box called its sessions limited. (config.js
 * resolveEgress counts every unsafe option as a route around the limit as
 * well: a session that is not contained is not limited either.)
 *
 * A PUBLISHED PORT is a way IN rather than out: whatever a session listens on
 * is reachable from outside the box, past the network the limit put it on.
 *
 * @type {Array<[(arg: string, next: string|undefined) => boolean, string, (arg: string) => boolean]>}
 *   matcher, what it does to a person, and whether its value is the next argument
 */
const BYPASS = [
  [
    (a) => /^--(net|network)(=|$)/.test(a),
    'puts the session on a second network, which is a route around the limit on where it may reach',
    valueNext,
  ],
  [
    (a) => /^--(ip|ip6|mac-address)(=|$)/.test(a),
    'chooses the session’s own address, so it can take another session’s place on its network, and the proxy knows a session by its address',
    valueNext,
  ],
  [
    (a, next) => addsCap(a, next, ['NET_ADMIN', 'NET_RAW', 'ALL']),
    'lets the session add a route of its own or forge the address it sends from, which is a way around the proxy',
    valueNext,
  ],
  [(a) => flagOn(a, '--privileged'), 'holds every network capability, so the session can add a route of its own around the proxy', noValue],
  [
    // `-p 8080:80`, `-p8080:80`, `-p=…`, `-tp2222:22`, `--publish …`; never `--pid`.
    (a, next) => shortFlags(a, next)?.flag === 'p' || /^--publish(=|$)/.test(a),
    'publishes a port of the session’s on this machine, a way in from outside past the network the limit puts it on',
    (a) => a === '--publish' || Boolean(shortFlags(a, undefined)?.fromNext),
  ],
  [
    // `-P`, and inside a cluster: `-dP`, `-itP`.
    (a, next) => Boolean(shortFlags(a, next)?.on.has('P')) || flagOn(a, '--publish-all'),
    'publishes every port the session’s image declares on this machine, a way in from outside past the network the limit puts it on',
    noValue,
  ],
];

/**
 * The options in FLEETWRIGHT_SANDBOX_ARGS that would route a session around a
 * limit on where it may reach (BYPASS, above).
 *
 * @param {string[]} args
 * @returns {Array<{ arg: string, why: string }>} empty when nothing would
 */
export function egressBypassArgs(args) {
  return matching(BYPASS, args);
}

/**
 * The message a box with a limit refuses to start with when its
 * FLEETWRIGHT_SANDBOX_ARGS would route sessions around it: the shape of
 * unsafeSandboxMessage, every option and what it does, then the ways on.
 *
 * @param {Array<{ arg: string, why: string }>} found
 * @param {string} mode  the limit asked for, as FLEETWRIGHT_SANDBOX_EGRESS says it
 */
export function egressBypassMessage(found, mode) {
  // OBSERVE IS REFUSED THE SAME WAY (config.js resolveEgress): a session with
  // a way around its proxy is neither watched nor kept from the addresses the
  // proxy never connects to, and the machine would say it was.
  const watching = mode === 'observe';
  return [
    `FLEETWRIGHT_SANDBOX_EGRESS=${mode} ${watching ? 'sends sessions through a proxy that watches where they go' : 'limits where sessions may reach'}, and FLEETWRIGHT_SANDBOX_ARGS contains ${found.length === 1 ? 'an option that gives' : 'options that give'} them a way around it:`,
    ...found.map((f) => `  ${f.arg}\n    ${f.why}`),
    '',
    `Refusing to start rather than report sessions here as ${watching ? 'watched' : 'limited'} while they are not.`,
    '',
    'Take the option out, or set FLEETWRIGHT_SANDBOX_EGRESS=open. If it is deliberate, say so explicitly:',
    '  FLEETWRIGHT_SANDBOX_ALLOW_UNSAFE_ARGS=1',
    'and sessions here reach any site, which this machine then tells the fleet.',
  ].join('\n');
}

/**
 * Split FLEETWRIGHT_SANDBOX_ARGS the way a shell would, minus the shell.
 *
 * It was `split(/\s+/)`, which is right until a mount path has a space in it
 * or somebody writes `--label="my session"`. The naive split handed podman
 * two arguments where the operator meant one, and the unsafe-args check saw
 * the same two, so what was checked and what was meant quietly disagreed.
 * Quotes group, a backslash escapes the next character, and nothing else is
 * interpreted — no variables, no globs, no subshells, because this is an
 * argument list and not a script.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function splitArgs(text) {
  /** @type {string[]} */
  const out = [];
  let current = '';
  let inWord = false;
  /** @type {'"' | "'" | null} */
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && i + 1 < text.length) current += text[++i];
      else current += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      inWord = true;
    } else if (c === '\\' && i + 1 < text.length) {
      current += text[++i];
      inWord = true;
    } else if (/\s/.test(c)) {
      if (inWord) out.push(current);
      current = '';
      inWord = false;
    } else {
      current += c;
      inWord = true;
    }
  }
  if (inWord) out.push(current);
  return out;
}
