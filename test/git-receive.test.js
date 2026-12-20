// The upload half of a checkpoint: git's smart HTTP receive-pack, spoken by
// the hub itself (src/core/git-receive.js).
//
//   node --test test/git-receive.test.js
//
// Against git's own `http-backend` (helpers/git-http.js), because what this
// client has to get right is what a real receive-pack sends back. What a
// landed push and a moved branch look like is test/checkpoint.test.js's to
// hold; this file is the answers that are NOT a push landing, each of which
// has to become a sentence and never a guess that it worked.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { gitHttp, git, REAL_GIT } from './helpers/git-http.js';
import { advertisedRefs, pushPack, ZERO_ID, MAX_ADVERTISEMENT_BYTES, pktLine, FLUSH } from '../src/core/git-receive.js';

const TOKEN = 'ghu_writer_receive_77c1';
const READER = 'ghu_reader_receive_12ab';

/** @type {string[]} */
const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

/** A remote with one repository that has a commit on main, and a second commit to push. @param {import('node:test').TestContext} t */
async function remoteWithACommit(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'git-receive-'));
  made.push(dir);
  const remote = await gitHttp(path.join(dir, 'remote'), { tokens: { [TOKEN]: 'write', [READER]: 'read' } });
  t.after(() => remote.close());
  remote.repo('acme/app');
  const work = path.join(dir, 'work');
  git(['init', '-q', '--initial-branch=main', work]);
  writeFileSync(path.join(work, 'a.txt'), 'a\n');
  git(['-C', work, 'add', '-A']);
  git(['-C', work, 'commit', '-q', '-m', 'one']);
  git(['-C', work, 'push', '-q', remote.dir('acme/app'), 'main']);
  writeFileSync(path.join(work, 'a.txt'), 'b\n');
  git(['-C', work, 'commit', '-q', '-am', 'two']);
  const tip = git(['-C', work, 'rev-parse', 'HEAD']);
  const r = spawnSync(REAL_GIT, ['-C', work, 'pack-objects', '--revs', '--stdout', '-q'], { input: `${tip}\n`, maxBuffer: 1 << 24 });
  return { dir, remote, tip, pack: r.stdout, main: git(['-C', work, 'rev-parse', 'HEAD^']) };
}

test('what a remote holds is read as a push reads it: every ref, what it can do, and an empty one said to be', async (t) => {
  const w = await remoteWithACommit(t);
  const adv = await advertisedRefs({ repo: 'acme/app', token: TOKEN, fetchImpl: w.remote.fetchImpl });
  assert.equal(adv.ok, true);
  if (!adv.ok) return;
  assert.deepEqual([...adv.refs], [['refs/heads/main', w.main]]);
  assert.deepEqual([adv.empty, adv.caps.includes('report-status'), adv.haves], [false, true, [w.main]]);
  w.remote.repo('acme/empty');
  const none = await advertisedRefs({ repo: 'acme/empty', token: TOKEN, fetchImpl: w.remote.fetchImpl });
  assert.deepEqual([none.ok && none.empty, none.ok && none.refs.size, none.ok && none.haves], [true, 0, []], 'the line an empty repository carries its capabilities on was read as a ref');
});

test('a credential GitHub does not take, one that can only read, and a repository that moved are each said, and the move is not followed', async (t) => {
  const w = await remoteWithACommit(t);
  const bad = await advertisedRefs({ repo: 'acme/app', token: 'ghu_unknown', fetchImpl: w.remote.fetchImpl });
  assert.deepEqual(bad, { ok: false, why: 'no-credential', text: 'GitHub rejected the credential for acme/app (401). Reconnect GitHub.' });
  const reader = await advertisedRefs({ repo: 'acme/app', token: READER, fetchImpl: w.remote.fetchImpl });
  assert.deepEqual(reader, { ok: false, why: 'read-only', text: 'The credential this machine has for acme/app can read it and not push (403).' });

  // A repository that was renamed answers 301. Following it would push to a
  // name nobody pinned.
  w.remote.repo('acme/renamed');
  w.remote.move('acme/app', 'acme/renamed');
  const moved = await advertisedRefs({ repo: 'acme/app', token: TOKEN, fetchImpl: w.remote.fetchImpl });
  assert.deepEqual(moved, { ok: false, why: 'rejected', text: 'GitHub says acme/app has moved (301), so nothing was pushed to it.' });
  const push = await pushPack({ repo: 'acme/app', token: TOKEN, ref: 'refs/heads/x', old: ZERO_ID, tip: w.tip, pack: w.pack, caps: ['report-status'], fetchImpl: w.remote.fetchImpl });
  assert.deepEqual([push.ok, push.text], [false, 'GitHub says acme/app has moved (301), so nothing was pushed to it.']);
  assert.equal(w.remote.seen.some((s) => s.path.startsWith('/acme/renamed.git/')), false, 'the redirect was followed');
  assert.equal(w.remote.ask('acme/renamed', ['for-each-ref']), '');
});

test('a push the remote refuses carries the remote’s own reason and words, on one line', async (t) => {
  const w = await remoteWithACommit(t);
  // The remote's own policy: a hook that says why and refuses, with a control
  // character a terminal would obey and a line of progress drawn over itself.
  const hook = path.join(w.remote.dir('acme/app'), 'hooks', 'update');
  writeFileSync(hook, '#!/bin/sh\nprintf \'checking: 10%%\\rchecking: 100%%\\n\' >&2\nprintf \'GH006: Protected branch update failed for %s.\\033[2J\\n\' "$1" >&2\nexit 1\n');
  chmodSync(hook, 0o755);
  const adv = await advertisedRefs({ repo: 'acme/app', token: TOKEN, fetchImpl: w.remote.fetchImpl });
  assert.equal(adv.ok, true);
  const r = await pushPack({ repo: 'acme/app', token: TOKEN, ref: 'refs/heads/cloud-work', old: ZERO_ID, tip: w.tip, pack: w.pack, caps: adv.ok ? adv.caps : [], fetchImpl: w.remote.fetchImpl });
  assert.equal(r.ok, false);
  assert.equal(r.text, 'GitHub refused the push: hook declined (checking: 100% GH006: Protected branch update failed for refs/heads/cloud-work. [2J error: hook declined to update refs/heads/cloud-work)');
  assert.equal(w.remote.ask('acme/app', ['for-each-ref', 'refs/heads/cloud-work']), '');
});

test('objects the remote cannot take are a refusal in its words, and the branch is not made', async (t) => {
  const w = await remoteWithACommit(t);
  const adv = await advertisedRefs({ repo: 'acme/app', token: TOKEN, fetchImpl: w.remote.fetchImpl });
  // Half a pack: what a build that died while printing would leave.
  const r = await pushPack({ repo: 'acme/app', token: TOKEN, ref: 'refs/heads/cloud-work', old: ZERO_ID, tip: w.tip, pack: w.pack.subarray(0, w.pack.length - 30), caps: adv.ok ? adv.caps : [], fetchImpl: w.remote.fetchImpl });
  assert.deepEqual([r.ok, !r.ok && r.why], [false, 'rejected']);
  assert.match(r.text, /^GitHub could not take the checkpoint's objects for acme\/app: /);
  assert.equal(w.remote.ask('acme/app', ['for-each-ref', 'refs/heads/cloud-work']), '');
});

test('a remote that could not say whether a push landed is not pushed to at all', async (t) => {
  const w = await remoteWithACommit(t);
  const sent = w.remote.seen.length;
  const r = await pushPack({ repo: 'acme/app', token: TOKEN, ref: 'refs/heads/cloud-work', old: ZERO_ID, tip: w.tip, pack: w.pack, caps: ['side-band-64k'], fetchImpl: w.remote.fetchImpl });
  assert.deepEqual([r.ok, r.text], [false, 'GitHub would not say whether a push to acme/app landed, so none was made.']);
  // Nor one that would move a branch to where it already is, or to nowhere.
  for (const [old, tip] of [[w.tip, w.tip], [w.main, ZERO_ID], ['not-an-id', w.tip]]) {
    assert.equal((await pushPack({ repo: 'acme/app', token: TOKEN, ref: 'refs/heads/main', old, tip, pack: w.pack, caps: ['report-status'], fetchImpl: w.remote.fetchImpl })).ok, false);
  }
  assert.equal(w.remote.seen.length, sent, 'a request was made for a push that was never going to be one');
});

test('a list of refs too long to hold, or one that is not a list, is refused: a branch is never taken to be absent because it was cut off', async () => {
  /** @param {Buffer|ReadableStream} body @param {string} [type] */
  const answering = (body, type = 'application/x-git-receive-pack-advertisement') =>
    /** @type {any} */ (async () => new Response(/** @type {any} */ (body), { status: 200, headers: { 'content-type': type } }));
  const line = pktLine(`${'a'.repeat(40)} refs/heads/branch-${'x'.repeat(200)}\n`);
  let sent = 0;
  const endless = new ReadableStream({
    pull(c) {
      sent += line.length;
      c.enqueue(new Uint8Array(line));
    },
  });
  const over = await advertisedRefs({ repo: 'acme/app', token: TOKEN, fetchImpl: answering(endless) });
  assert.deepEqual(over, { ok: false, why: 'could-not-read', text: 'acme/app has more branches and tags than a checkpoint reads (over 16MB of them), so nothing was pushed.' });
  assert.ok(sent < MAX_ADVERTISEMENT_BYTES + 4 * 1024 * 1024, 'the whole of an endless answer was being read');

  const head = Buffer.concat([pktLine('# service=git-receive-pack\n'), FLUSH]);
  const cut = Buffer.concat([head, pktLine(`${'a'.repeat(40)} refs/heads/main\0report-status\n`), Buffer.from('00ffrefs')]);
  for (const body of [cut, Buffer.from('<html>Sign in</html>'), Buffer.concat([head, pktLine('nonsense refs/heads/main\n'), FLUSH])]) {
    const r = await advertisedRefs({ repo: 'acme/app', token: TOKEN, fetchImpl: answering(body) });
    assert.deepEqual([r.ok, !r.ok && r.why], [false, 'could-not-read'], body.toString().slice(0, 40));
  }
  // A page where the protocol should be: not git's answer at all.
  const page = await advertisedRefs({ repo: 'acme/app', token: TOKEN, fetchImpl: answering(Buffer.concat([head, FLUSH]), 'text/html') });
  assert.deepEqual([page.ok, !page.ok && page.text], [false, 'GitHub did not answer for acme/app the way a push expects, so nothing was pushed.']);
});
