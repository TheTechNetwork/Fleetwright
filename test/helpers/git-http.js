// A real remote for a push to land on: git's own `http-backend` behind a CGI
// shim, with bare repositories under it, and the one REST answer a checkpoint
// asks GitHub for beside it.
//
// WHY A REAL ONE. What the checkpoint tests hold still is git's behaviour: a
// ref moved only from the tip the client named, a pack that carries what the
// remote lacks, a branch that is created or refused. A recording of those
// would test the recording. So the repositories here are bare repositories on
// disk, the server is the program git itself ships for this, and every
// assertion about "what the remote holds" is `git` asked of that directory.
//
// WHAT IS A STAND-IN: `GET /repos/{owner}/{repo}`, GitHub's REST description
// of a repository. Its `default_branch` is read from the bare repository's own
// HEAD at the moment of the request, so it is the remote's answer and not the
// test's; `private` and the status are the test's to set, because no git
// repository knows them.
//
// THIS SERVER ACCEPTS A FORCE. `receive.denyNonFastForwards` is left off, the
// way GitHub leaves an unprotected branch: a client that sent a tip which does
// not descend from the old one would have it taken. That is the point: "never
// forced" has to be something the client does, and these tests would see the
// overwrite if it did not.

import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

/** The real git, by its own path, so a `git` wrapped on PATH by a test never serves the remote. */
export const REAL_GIT = (() => {
  for (const dir of String(process.env.PATH || '').split(':')) {
    if (!dir) continue;
    const r = spawnSync(path.join(dir, 'git'), ['--exec-path'], { encoding: 'utf8' });
    if (r.status === 0) return path.join(dir, 'git');
  }
  return 'git';
})();

const CLEAN = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };

/**
 * Run the real git, outside anything a test wrapped.
 * @param {string[]} args @param {{ cwd?: string, env?: Record<string, string>, input?: string }} [opts]
 */
export function git(args, { cwd, env = {}, input } = {}) {
  const r = spawnSync(REAL_GIT, args, {
    cwd,
    input,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
    env: { PATH: process.env.PATH || '', HOME: '/nonexistent', ...CLEAN,
      GIT_AUTHOR_NAME: 'Eli', GIT_AUTHOR_EMAIL: 'eli@example.com', GIT_COMMITTER_NAME: 'Eli', GIT_COMMITTER_EMAIL: 'eli@example.com', ...env },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
}

/**
 * @typedef {{ method: string, path: string, auth: string, status: number }} Seen
 */

/**
 * Start a remote. `root` gets one bare repository per `owner/repo` made with
 * `repo()`.
 *
 * @param {string} root
 * @param {{ tokens?: Record<string, 'write'|'read'> }} [opts]
 */
export async function gitHttp(root, { tokens = {} } = {}) {
  /** @type {Seen[]} */
  const seen = [];
  /** @type {Record<string, { private: boolean, status: number, permissions?: { push: boolean } }>} */
  const about = {};
  /** @type {{ beforePush: null | (() => void) }} */
  const hooks = { beforePush: null };
  /** Repositories that have moved, and where to: answered 301, as GitHub does a renamed one. @type {Record<string, string>} */
  const moved = {};

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://x');
    const auth = String(req.headers.authorization || '');
    /** @param {number} status @param {Record<string, string>} [headers] @param {string} [body] */
    const answer = (status, headers = {}, body = '') => {
      seen.push({ method: req.method || '', path: u.pathname + u.search, auth, status });
      res.writeHead(status, headers);
      res.end(body);
    };
    const basic = /^Basic (.+)$/.exec(auth);
    const bearer = /^Bearer (.+)$/.exec(auth);
    const token = bearer ? bearer[1] : basic ? Buffer.from(basic[1], 'base64').toString().replace(/^x-access-token:/, '') : '';
    const may = tokens[token];

    // --- the REST answer -----------------------------------------------------
    const rest = /^\/repos\/([^/]+\/[^/]+)$/.exec(u.pathname);
    if (rest) {
      if (!bearer || !may) return answer(401, { 'content-type': 'application/json' }, '{"message":"Bad credentials"}');
      const a = about[rest[1]];
      if (!a) return answer(404, { 'content-type': 'application/json' }, '{"message":"Not Found"}');
      if (a.status !== 200) return answer(a.status, { 'content-type': 'application/json' }, '{"message":"no"}');
      // THE REMOTE'S OWN HEAD, read now.
      const head = spawnSync(REAL_GIT, ['--git-dir', path.join(root, `${rest[1]}.git`), 'symbolic-ref', '--short', 'HEAD'], { encoding: 'utf8', env: { ...CLEAN, PATH: process.env.PATH || '' } });
      return answer(200, { 'content-type': 'application/json' }, JSON.stringify({
        full_name: rest[1],
        private: a.private,
        default_branch: head.stdout.trim(),
        permissions: a.permissions ?? { push: may === 'write', pull: true },
      }));
    }

    // --- git's smart HTTP ----------------------------------------------------
    if (!basic || !may) return answer(401, { 'www-authenticate': 'Basic realm="git"' });
    for (const [from, to] of Object.entries(moved)) {
      if (u.pathname.startsWith(`/${from}.git/`)) return answer(301, { location: `${base}/${to}.git/${u.pathname.slice(from.length + 6)}${u.search}` });
    }
    const pushing = u.searchParams.get('service') === 'git-receive-pack' || u.pathname.endsWith('/git-receive-pack');
    if (pushing && may !== 'write') return answer(403);
    if (req.method === 'POST' && pushing && hooks.beforePush) {
      const once = hooks.beforePush;
      hooks.beforePush = null;
      once();
    }
    const child = spawn(REAL_GIT, ['-c', 'http.receivepack=true', '-c', 'receive.denyNonFastForwards=false', 'http-backend'], {
      env: {
        ...CLEAN,
        PATH: process.env.PATH || '',
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: '1',
        REQUEST_METHOD: req.method || 'GET',
        PATH_INFO: u.pathname,
        QUERY_STRING: u.search.slice(1),
        CONTENT_TYPE: String(req.headers['content-type'] || ''),
        CONTENT_LENGTH: String(req.headers['content-length'] || ''),
        REMOTE_USER: 'x',
        REMOTE_ADDR: '127.0.0.1',
      },
    });
    req.pipe(child.stdin);
    child.stdin.on('error', () => {});
    let buf = Buffer.alloc(0);
    let headed = false;
    child.stdout.on('data', (d) => {
      if (headed) return void res.write(d);
      buf = Buffer.concat([buf, d]);
      const at = buf.indexOf('\r\n\r\n');
      if (at === -1) return;
      let status = 200;
      /** @type {Record<string, string>} */
      const headers = {};
      for (const line of buf.subarray(0, at).toString().split('\r\n')) {
        const colon = line.indexOf(': ');
        if (colon === -1) continue;
        if (line.slice(0, colon).toLowerCase() === 'status') status = parseInt(line.slice(colon + 2), 10);
        else headers[line.slice(0, colon)] = line.slice(colon + 2);
      }
      seen.push({ method: req.method || '', path: u.pathname + u.search, auth, status });
      res.writeHead(status, headers);
      headed = true;
      res.write(buf.subarray(at + 4));
    });
    child.stdout.on('end', () => {
      if (!headed) {
        seen.push({ method: req.method || '', path: u.pathname + u.search, auth, status: 500 });
        res.writeHead(500);
      }
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  const base = `http://127.0.0.1:${address.port}`;

  return {
    seen,
    hooks,
    /** Where a repository's bare directory is. @param {string} name */
    dir: (name) => path.join(root, `${name}.git`),
    /**
     * Make a bare repository, with nothing in it.
     * @param {string} name owner/repo
     * @param {{ private?: boolean, status?: number, head?: string, permissions?: { push: boolean } }} [opts]
     */
    repo(name, { private: priv = true, status = 200, head = 'main', permissions } = {}) {
      const dir = path.join(root, `${name}.git`);
      mkdirSync(path.dirname(dir), { recursive: true });
      git(['init', '-q', '--bare', `--initial-branch=${head}`, dir]);
      about[name] = { private: priv, status, ...(permissions ? { permissions } : {}) };
      return dir;
    },
    /** Change what the REST answer says of a repository. @param {string} name @param {Partial<{ private: boolean, status: number }>} patch */
    describe(name, patch) {
      about[name] = { ...about[name], ...patch };
    },
    /** Say a repository has moved. @param {string} from @param {string} to */
    move(from, to) {
      moved[from] = to;
    },
    /** Ask the remote itself. @param {string} name @param {string[]} args */
    ask: (name, args) => git(['--git-dir', path.join(root, `${name}.git`), ...args]),
    /**
     * `fetch`, with github.com and api.github.com meaning this server. The
     * request is otherwise the caller's own, sent over a real socket.
     * @type {typeof globalThis.fetch}
     */
    fetchImpl: /** @type {any} */ ((/** @type {string} */ url, /** @type {any} */ init) =>
      fetch(String(url).replace(/^https:\/\/api\.github\.com/, base).replace(/^https:\/\/github\.com/, base), init)),
    close: () => new Promise((resolve) => server.close(() => resolve(undefined))),
  };
}
