// One branch moved on github.com with two requests and no `git push`.
//
// A checkpoint (checkpoint.js) is a commit this machine built from a session's
// checkout. Getting it to GitHub with `git push` would mean a process that
// holds the owner's token AND an open network AND parses objects a session
// wrote, in that order of how much each is worth to somebody who has taken the
// session over. On a machine with an egress allowlist it would also be a way
// around the list. So the part that reads the repository (checkpoint-build.mjs)
// has no network and no credential and ends by printing a pack, and this file
// is the other half: the hub, which already talks to GitHub with `fetch`
// (archive.js), sends that pack itself.
//
// THE PROTOCOL IS GIT'S OWN SMART HTTP, the same two requests `git push` makes:
//
//   GET  /<owner>/<repo>.git/info/refs?service=git-receive-pack
//        what the remote holds: one line per ref, and on the first its
//        capabilities. An empty repository has no refs and says so.
//   POST /<owner>/<repo>.git/git-receive-pack
//        one command, `<old> <new> <ref>`, a flush, and the pack.
//
// NEVER FORCED, AND THE SERVER IS THE ONE THAT HOLDS THAT. `old` is the tip
// this push was built on, as the advertisement gave it. The server takes the
// ref's lock, compares, and swaps only from that tip: a branch that moved
// between the two requests is refused there, with its own words ("cannot lock
// ref ... is at ... but expected ..."). There is no force flag in this
// protocol to leave out. A raw receive-pack does NOT refuse a new tip that
// merely fails to descend from the old one, which is why the caller builds
// the commit on the advertised tip and checks the descent itself before it
// calls this.
//
// The token rides in one header of these two requests and nowhere else: not a
// command line, not an environment, not a file, not a container.
//
// NEVER THROWS. Every failure is a code from a short list and a sentence.

/** What `old` is for a branch that does not exist yet. */
export const ZERO_ID = '0'.repeat(40);

/** The most of an advertisement this reads. 16MB is some 250,000 refs. */
export const MAX_ADVERTISEMENT_BYTES = 16 * 1024 * 1024;

/** The most of a push's answer this reads: a status, and the remote's words. */
const MAX_RESULT_BYTES = 1024 * 1024;

const ADVERTISE_TIMEOUT_MS = 30_000;
const PUSH_TIMEOUT_MS = 150_000;

/**
 * Said the way git says it. github.com answered a client that did not (it
 * was tried, against a real repository), but its documentation promises the
 * smart protocol only to git, and a proxy in between may hold it to that.
 */
const USER_AGENT = 'git/2.0 (fleetwright-checkpoint)';

const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * One pkt-line: four hex digits of length, counting themselves, then the bytes.
 * @param {string|Buffer} data
 */
export function pktLine(data) {
  const b = Buffer.isBuffer(data) ? data : Buffer.from(data);
  return Buffer.concat([Buffer.from((b.length + 4).toString(16).padStart(4, '0')), b]);
}

/** The pkt-line that ends a section. */
export const FLUSH = Buffer.from('0000');

/**
 * Read pkt-lines out of a buffer. `null` is a flush. Stops, and says it
 * stopped, at the first length that is not one: the bytes after it cannot be
 * told apart from anything.
 *
 * @param {Buffer} buf
 * @returns {{ lines: Array<Buffer|null>, whole: boolean }}
 */
export function readPktLines(buf) {
  /** @type {Array<Buffer|null>} */
  const lines = [];
  let i = 0;
  while (i + 4 <= buf.length) {
    const head = buf.subarray(i, i + 4).toString('latin1');
    if (!/^[0-9a-f]{4}$/i.test(head)) return { lines, whole: false };
    const n = parseInt(head, 16);
    if (n === 0) {
      lines.push(null);
      i += 4;
      continue;
    }
    // 1 (delimiter) and 2 (response end) belong to protocol v2, which
    // receive-pack does not speak; 3 is no length at all.
    if (n < 4 || i + n > buf.length) return { lines, whole: false };
    lines.push(buf.subarray(i + 4, i + n));
    i += n;
  }
  return { lines, whole: i === buf.length };
}

/**
 * A remote's own words, as one bounded line a person can read: no control
 * characters (it is the other end's text and a terminal would obey them), no
 * `remote:` prefixes, runs of space folded.
 *
 * @param {string} text @param {number} [max]
 */
export function oneLine(text, max = 240) {
  const flat = String(text ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * What the remote said beside its status, less the progress it draws over
 * itself ("Resolving deltas: 40%" and a carriage return): the last state of
 * each line, and no line that is only a count.
 *
 * @param {string} said
 */
export function remoteWords(said) {
  const kept = String(said ?? '')
    .split('\n')
    .map((l) => l.split('\r').filter((part) => part.trim()).pop() ?? '')
    .map((l) => l.replace(/^remote: ?/, '').trim())
    .filter((l) => l && !/^(Resolving deltas|Processing changes|Checking connectivity|Counting objects|Compressing objects|Writing objects|Unpacking objects|Analyzing objects)\b/.test(l));
  return oneLine(kept.join(' '));
}

/** @param {string} token */
function authorization(token) {
  return `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
}

/**
 * Read a response's body, up to `cap` bytes. Over it is `null`: half an
 * advertisement would be a list of refs with some missing, and a branch that
 * looks absent is one this would then try to create.
 *
 * @param {Response} res @param {number} cap
 * @returns {Promise<Buffer|null>}
 */
async function bounded(res, cap) {
  if (!res.body) return Buffer.alloc(0);
  /** @type {Buffer[]} */
  const parts = [];
  let size = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > cap) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(Buffer.from(value));
  }
  return Buffer.concat(parts);
}

/**
 * @typedef {'no-credential'|'read-only'|'unreachable'|'rejected'|'could-not-read'} ReceiveWhy
 * @typedef {{ ok: true, refs: Map<string, string>, haves: string[], caps: string[], empty: boolean }} Advertisement
 * @typedef {{ ok: false, why: ReceiveWhy, text: string }} ReceiveRefusal
 */

/**
 * What a status means when GitHub answers one of these two requests with it.
 * @param {number} status @param {string} repo
 * @returns {ReceiveRefusal}
 */
function refusedStatus(status, repo) {
  if (status === 401) return { ok: false, why: 'no-credential', text: `GitHub rejected the credential for ${repo} (401). Reconnect GitHub.` };
  if (status === 403) return { ok: false, why: 'read-only', text: `The credential this machine has for ${repo} can read it and not push (403).` };
  if (status === 404) return { ok: false, why: 'rejected', text: `GitHub says there is no ${repo} that this credential can push to (404).` };
  if (status >= 500) return { ok: false, why: 'unreachable', text: `GitHub answered ${status} for ${repo}, so nothing was pushed.` };
  return { ok: false, why: 'rejected', text: `GitHub answered ${status} for ${repo}, so nothing was pushed.` };
}

/**
 * Ask what `repo` holds, as a push would: every ref and its tip, and what the
 * remote's receive-pack can do.
 *
 * @param {{ repo: string, token: string, fetchImpl?: typeof globalThis.fetch, timeoutMs?: number }} args
 * @returns {Promise<Advertisement | ReceiveRefusal>}
 */
export async function advertisedRefs({ repo, token, fetchImpl = fetch, timeoutMs = ADVERTISE_TIMEOUT_MS }) {
  let res;
  let body;
  try {
    res = await fetchImpl(`https://github.com/${repo}.git/info/refs?service=git-receive-pack`, {
      headers: { authorization: authorization(token), 'user-agent': USER_AGENT, accept: '*/*', 'cache-control': 'no-cache' },
      // A REDIRECT IS NOT FOLLOWED. A repository that moved answers 301, and
      // following it would push to a name nobody pinned.
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      if (res.status >= 300 && res.status < 400) {
        return { ok: false, why: 'rejected', text: `GitHub says ${repo} has moved (${res.status}), so nothing was pushed to it.` };
      }
      return refusedStatus(res.status, repo);
    }
    body = await bounded(res, MAX_ADVERTISEMENT_BYTES);
  } catch (e) {
    return { ok: false, why: 'unreachable', text: `Could not reach GitHub: ${oneLine(/** @type {Error} */ (e).message, 120)}` };
  }
  if (body === null) {
    return { ok: false, why: 'could-not-read', text: `${repo} has more branches and tags than a checkpoint reads (over 16MB of them), so nothing was pushed.` };
  }
  const type = String(res.headers.get('content-type') || '');
  if (!/^application\/x-git-receive-pack-advertisement\b/i.test(type)) {
    return { ok: false, why: 'could-not-read', text: `GitHub did not answer for ${repo} the way a push expects, so nothing was pushed.` };
  }
  const { lines, whole } = readPktLines(body);
  if (!whole || !lines.length || !lines[0] || !/^# service=git-receive-pack\n?$/.test(lines[0].toString('latin1'))) {
    return { ok: false, why: 'could-not-read', text: `GitHub's list of what ${repo} holds could not be read, so nothing was pushed.` };
  }
  /** @type {Map<string, string>} */
  const refs = new Map();
  /** @type {Set<string>} */
  const haves = new Set();
  /** @type {string[]} */
  let caps = [];
  let sawCaps = false;
  for (const line of lines.slice(1)) {
    if (!line) continue;
    let text = line.toString('utf8');
    const nul = text.indexOf('\0');
    if (nul !== -1) {
      if (!sawCaps) {
        caps = text.slice(nul + 1).trim().split(' ').filter(Boolean);
        sawCaps = true;
      }
      text = text.slice(0, nul);
    }
    const sp = text.indexOf(' ');
    if (sp === -1) continue;
    const id = text.slice(0, sp);
    const name = text.slice(sp + 1).replace(/\n$/, '');
    if (!SHA_RE.test(id)) {
      return { ok: false, why: 'could-not-read', text: `GitHub's list of what ${repo} holds could not be read, so nothing was pushed.` };
    }
    // `capabilities^{}` is how a repository with no refs carries the line its
    // capabilities ride on; `.have` is an object the remote holds through a
    // fork network, with no ref of its own here.
    if (name === 'capabilities^{}') continue;
    haves.add(id);
    if (name === '.have') continue;
    refs.set(name, id);
  }
  return { ok: true, refs, haves: [...haves], caps, empty: refs.size === 0 };
}

/**
 * Move `ref` in `repo` from `old` to `tip`, sending `pack`. `old` is the tip
 * the advertisement gave (ZERO_ID for a branch that is not there), and the
 * server moves the ref only if it is still there.
 *
 * @param {{ repo: string, token: string, ref: string, old: string, tip: string, pack: Buffer, caps: string[],
 *   fetchImpl?: typeof globalThis.fetch, timeoutMs?: number }} args
 * @returns {Promise<{ ok: true, said: string } | (ReceiveRefusal & { said?: string })>}
 */
export async function pushPack({ repo, token, ref, old, tip, pack, caps, fetchImpl = fetch, timeoutMs = PUSH_TIMEOUT_MS }) {
  if (!SHA_RE.test(old) || !SHA_RE.test(tip) || old === tip || tip === ZERO_ID) {
    return { ok: false, why: 'could-not-read', text: 'The checkpoint that was built is not one a push can describe, so nothing was pushed.' };
  }
  // WITHOUT report-status THERE IS NO ANSWER TO READ: a push that could not
  // say whether it landed is one this does not make.
  if (!caps.includes('report-status')) {
    return { ok: false, why: 'could-not-read', text: `GitHub would not say whether a push to ${repo} landed, so none was made.` };
  }
  const sideband = caps.includes('side-band-64k');
  const want = ['report-status', ...(sideband ? ['side-band-64k'] : []), 'agent=fleetwright'];
  const body = Buffer.concat([pktLine(`${old} ${tip} ${ref}\0${want.join(' ')}\n`), FLUSH, pack]);
  let res;
  let out;
  try {
    res = await fetchImpl(`https://github.com/${repo}.git/git-receive-pack`, {
      method: 'POST',
      headers: {
        authorization: authorization(token),
        'user-agent': USER_AGENT,
        'content-type': 'application/x-git-receive-pack-request',
        accept: 'application/x-git-receive-pack-result',
      },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      if (res.status >= 300 && res.status < 400) {
        return { ok: false, why: 'rejected', text: `GitHub says ${repo} has moved (${res.status}), so nothing was pushed to it.` };
      }
      return refusedStatus(res.status, repo);
    }
    out = await bounded(res, MAX_RESULT_BYTES);
  } catch (e) {
    // THE PUSH MAY HAVE LANDED. The next pass reads the branch again and finds
    // out; this one says only what it knows.
    return { ok: false, why: 'unreachable', text: `GitHub did not answer the push to ${repo}, so it is not known whether it landed: ${oneLine(/** @type {Error} */ (e).message, 120)}` };
  }
  const unread = { ok: /** @type {const} */ (false), why: /** @type {const} */ ('could-not-read'), text: `GitHub's answer to the push to ${repo} could not be read, so it is not known whether it landed.` };
  if (out === null) return unread;
  const outer = readPktLines(out);
  /** @type {Buffer} */
  let status = Buffer.alloc(0);
  let said = '';
  let fatal = '';
  if (sideband) {
    /** @type {Buffer[]} */
    const band1 = [];
    for (const line of outer.lines) {
      if (!line || !line.length) continue;
      if (line[0] === 1) band1.push(line.subarray(1));
      else if (line[0] === 2) said += line.subarray(1).toString('utf8');
      else if (line[0] === 3) fatal += line.subarray(1).toString('utf8');
    }
    status = Buffer.concat(band1);
  } else {
    status = out;
  }
  const report = readPktLines(status).lines.filter((l) => l !== null).map((l) => /** @type {Buffer} */ (l).toString('utf8').replace(/\n$/, ''));
  const words = remoteWords(said);
  if (fatal) return { ok: false, why: 'rejected', text: `GitHub refused the push to ${repo}: ${oneLine(fatal, 200)}`, said: words };
  const unpack = report.find((l) => l.startsWith('unpack '));
  if (!unpack) return { ...unread, said: words };
  if (unpack !== 'unpack ok') {
    return { ok: false, why: 'rejected', text: `GitHub could not take the checkpoint's objects for ${repo}: ${oneLine(unpack.slice(7), 200)}`, said: words };
  }
  if (report.includes(`ok ${ref}`)) return { ok: true, said: words };
  const ng = report.find((l) => l.startsWith(`ng ${ref} `));
  if (ng) {
    const reason = oneLine(ng.slice(`ng ${ref} `.length), 200);
    return { ok: false, why: 'rejected', text: `GitHub refused the push: ${reason}${words && words !== reason ? ` (${words})` : ''}`, said: words };
  }
  return { ...unread, said: words };
}
