// What a box says its sessions can reach, worked out from its configuration
// (config.js resolveEgress, egress.js egressFact; docs/egress.md).
//
//   node --test test/egress-config.test.js
//
// The box tells every phone in the fleet whether its sessions are limited, so
// the two answers that must never come out of this are a box that says
// "limited" while its sessions have a route around the limit (G18:
// FLEETWRIGHT_SANDBOX_ARGS is appended after the limit on the launch line),
// and a box that quietly goes open while its operator asked for a limit
// (docker has no per-person podman network to put a session on).

import test from 'node:test';
import assert from 'node:assert/strict';

import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveEgress, loadConfig, validateConfig } from '../src/config.js';
import { egressFact } from '../src/core/egress.js';
import { HttpAdapter } from '../src/adapters/http.js';
import { ensureApiToken } from '../src/core/api-token.js';
import { factsFrom } from '../src/fleet/host/sidecar.js';

test('the limit, where it came from and why it is open, for each configuration a box can have', () => {
  const linux = /** @type {const} */ ('linux');
  /** @type {Array<[string, Parameters<typeof resolveEgress>[0], { mode: string, source: string, why: string|null, fact: string, error?: RegExp, note?: RegExp }]>} */
  const rows = [
    ['nothing set', { sandbox: true }, { mode: 'open', source: 'default', why: null, fact: 'open' }],
    ['open asked for', { sandbox: true, requested: 'open' }, { mode: 'open', source: 'env', why: null, fact: 'open' }],
    ['the limit asked for', { sandbox: true, requested: 'allowlist' }, { mode: 'allowlist', source: 'env', why: null, fact: 'allowlist' }],
    ['a word it does not know, ignored and said', { sandbox: true, requested: 'list' }, {
      mode: 'open', source: 'default', why: null, fact: 'open', note: /^FLEETWRIGHT_SANDBOX_EGRESS=list is not a mode this understands \(open, observe or allowlist\); ignoring it\.$/,
    }],
    ['docker with the limit asked for: refused, never quietly open', { sandbox: true, requested: 'allowlist', podmanBin: '/usr/bin/docker' }, {
      mode: 'allowlist', source: 'env', why: null, fact: 'allowlist',
      error: /^FLEETWRIGHT_SANDBOX_EGRESS=allowlist needs podman: the limit puts each person's sessions on a podman network of their own, and FLEETWRIGHT_PODMAN_BIN is docker\. Set it to open, or run podman\.$/,
    }],
    ['docker with nothing set', { sandbox: true, podmanBin: 'docker' }, { mode: 'open', source: 'default', why: null, fact: 'open' }],
    // EVERY UNSAFE OPTION IS A ROUTE AROUND IT TOO (review of R1-H): with the
    // unsafe hatch typed, the podman socket or the host's namespaces passed
    // the containment check and the box still said `allowlist`.
    ['the podman socket with the limit asked for: refused', { sandbox: true, requested: 'allowlist', extraArgs: ['-v', '/run/user/1000/podman/podman.sock:/run/podman/podman.sock'] }, {
      mode: 'allowlist', source: 'env', why: null, fact: 'allowlist', error: /podman\.sock/,
    }],
    ['the host’s namespaces, with both hatches typed: open, and says why', { sandbox: true, requested: 'allowlist', extraArgs: ['--userns=host', '--pid=host', '--cap-add=sys_ptrace'], allowUnsafe: true }, {
      mode: 'open', source: 'env', why: 'args', fact: 'open', note: /\(--userns=host, --pid=host, --cap-add=sys_ptrace\)/,
    }],
    ['--privileged=true, with the hatch: open', { sandbox: true, requested: 'allowlist', extraArgs: ['--privileged=true'], allowUnsafe: true }, { mode: 'open', source: 'env', why: 'args', fact: 'open' }],
    ['a published port with the limit asked for: refused', { sandbox: true, requested: 'allowlist', extraArgs: ['-p', '2222:22'] }, {
      mode: 'allowlist', source: 'env', why: null, fact: 'allowlist', error: /-p 2222:22\n {4}publishes a port/,
    }],
    // THE ADMINS' SETTING. No caller passes it yet; it is in the contract's
    // fixed signature because the release that lets admins set the mode
    // reads their file at each launch and health build through this same
    // function (egress.js egressMode, docs/egress.md), so the order of the
    // sources is held here before that caller exists.
    ['the admins’ setting, where the environment says nothing', { sandbox: true, admins: 'allowlist' }, { mode: 'allowlist', source: 'admins', why: null, fact: 'allowlist' }],
    ['the environment over the admins', { sandbox: true, requested: 'open', admins: 'allowlist' }, { mode: 'open', source: 'env', why: null, fact: 'open' }],
    ['docker with the admins’ limit: refused too', { sandbox: true, admins: 'allowlist', podmanBin: 'docker' }, {
      mode: 'allowlist', source: 'admins', why: null, fact: 'allowlist', error: /needs podman/,
    }],
    ['a second network with the limit asked for: refused (G18)', { sandbox: true, requested: 'allowlist', extraArgs: ['--network', 'x'] }, {
      mode: 'allowlist', source: 'env', why: null, fact: 'allowlist', error: /--network x\n {4}puts the session on a second network/,
    }],
    ['the same, with the escape hatch typed: open, and says why', { sandbox: true, requested: 'allowlist', extraArgs: ['--network', 'x'], allowUnsafe: true }, {
      mode: 'open', source: 'env', why: 'args', fact: 'open', note: /--network x/,
    }],
    ['a second network with nothing to route around', { sandbox: true, requested: 'open', extraArgs: ['--network', 'x'] }, { mode: 'open', source: 'env', why: null, fact: 'open' }],
    // OBSERVE (round 3): the same proxy, watching. A mode now, from the
    // environment, with no warning; and held to everything the limit is,
    // because it puts sessions on the same network behind the same proxy.
    ['a watch asked for, and no warning that it is not a mode', { sandbox: true, requested: 'observe' }, { mode: 'observe', source: 'env', why: null, fact: 'observe', note: /^$/ }],
    ['docker with a watch asked for: refused', { sandbox: true, requested: 'observe', podmanBin: 'docker' }, {
      mode: 'observe', source: 'env', why: null, fact: 'observe',
      error: /^FLEETWRIGHT_SANDBOX_EGRESS=observe needs podman: watching puts each person's sessions on a podman network of their own, and FLEETWRIGHT_PODMAN_BIN is docker\. Set it to open, or run podman\.$/,
    }],
    ['a second network with a watch asked for: refused (G18)', { sandbox: true, requested: 'observe', extraArgs: ['--network', 'x'] }, {
      mode: 'observe', source: 'env', why: null, fact: 'observe', error: /^FLEETWRIGHT_SANDBOX_EGRESS=observe sends sessions through a proxy that watches where they go, and FLEETWRIGHT_SANDBOX_ARGS contains an option that gives them a way around it:\n {2}--network x\n[\s\S]*as watched while they are not\./,
    }],
    ['the same, with the escape hatch typed: open, and says why', { sandbox: true, requested: 'observe', extraArgs: ['--network', 'x'], allowUnsafe: true }, {
      mode: 'open', source: 'env', why: 'args', fact: 'open', note: /FLEETWRIGHT_SANDBOX_EGRESS=observe is not applied/,
    }],
    ['the sandbox off: nothing to limit', { sandbox: false, requested: 'allowlist' }, { mode: 'open', source: 'env', why: null, fact: 'none' }],
    ['a Mac: nothing to limit', { sandbox: true, requested: 'allowlist', os: 'darwin' }, { mode: 'open', source: 'env', why: null, fact: 'none' }],
  ];
  for (const [what, given, want] of rows) {
    const got = resolveEgress({ os: linux, ...given });
    assert.deepEqual([got.mode, got.source, got.why], [want.mode, want.source, want.why], what);
    assert.equal(egressFact({ sandbox: given?.sandbox, sandboxEgress: got.mode }, given?.os ?? linux), want.fact, what);
    if (want.error) assert.match(got.error, want.error, what);
    else assert.equal(got.error, '', what);
    if (want.note) assert.match(got.note, want.note, what);
  }
});

// THE BOX THEN REFUSES TO START, or starts and says so: resolveEgress's answer
// reaches the hub's start-up check, as an unsafe argument does.
test('a box whose arguments route around its limit does not start, and with the escape hatch starts open and says so', () => {
  const base = { FLEETWRIGHT_SANDBOX: '1', FLEETWRIGHT_SANDBOX_EGRESS: 'allowlist', FLEETWRIGHT_SANDBOX_ARGS: '--network=slirp4netns' };
  const refused = validateConfig(loadConfig({ ...base }));
  assert.equal(refused.errors.some((e) => e.startsWith('FLEETWRIGHT_SANDBOX_EGRESS=allowlist limits where sessions may reach') && e.includes('--network=slirp4netns')), true, refused.errors.join('\n'));

  const cfg = loadConfig({ ...base, FLEETWRIGHT_SANDBOX_ALLOW_UNSAFE_ARGS: '1' });
  const allowed = validateConfig(cfg);
  assert.deepEqual([cfg.sandboxEgress, cfg.sandboxEgressSource, cfg.sandboxEgressWhy], ['open', 'env', 'args']);
  assert.equal(allowed.errors.length, 0, allowed.errors.join('\n'));
  assert.equal(allowed.warnings.some((w) => w.startsWith('FLEETWRIGHT_SANDBOX_EGRESS=allowlist is not applied')), true, allowed.warnings.join('\n'));
});

// WHAT THE HUB PUBLISHES, which is the only source of the machine's three
// fields: the sidecar's tests hand it facts, so a hub that stopped publishing
// them would leave every phone saying Unknown with every test green. Through
// /api/state on loopback and the sidecar's reading of it, on Linux.
test('the hub publishes what its sessions reach, and the sidecar carries it as said', async (t) => {
  if (process.platform === 'darwin') return t.skip('a Mac says none, which the table above holds');
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'egress-facts-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const cfg = /** @type {any} */ ({
    stateDir, bind: '127.0.0.1', port: 0, token: '', hostname: 'a-box', workdir: path.join(stateDir, 'work'),
    maxSessions: 5, loginEnabled: true, sandbox: true, sandboxUserns: 'nomap', sandboxCredentialsFile: '',
    sandboxImage: 'ghcr.io/example/fleetwright-session:latest', sandboxImagePinned: false,
    releaseChannel: '', rulesFile: path.join(stateDir, 'CLAUDE.md'), updateConfirmMs: 600_000,
    sandboxEgress: 'open', sandboxEgressSource: 'env', sandboxEgressWhy: 'args',
  });
  const sessions = /** @type {any} */ ({ list: () => [], running: () => [], binned: () => [] });
  const login = /** @type {any} */ ({ status: () => ({ loggedIn: true }), isPending: () => false, pending: null });
  const token = ensureApiToken(cfg);
  const adapter = new HttpAdapter(cfg, { sessions, login, token });
  await adapter.start();
  t.after(() => adapter.server?.close());
  const port = /** @type {any} */ (adapter.server).address().port;
  const state = async () => (await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { authorization: `Bearer ${token}` } })).json();

  const open = factsFrom(await state());
  assert.deepEqual([open.egress, open.egressSource, open.egressWhy], ['open', 'env', 'args']);
  // Open, there is no proxy to record anything: null, never "none reached".
  assert.equal(open.egressSeen, null);
  // Nor any switch for the machine's own network, which only a proxy keeps
  // sessions off (protocol 33): absent, so a phone draws none.
  assert.equal('egressLan' in open, false);
  cfg.sandboxEgress = 'allowlist';
  cfg.sandboxEgressWhy = null;
  const limited = factsFrom(await state());
  assert.deepEqual([limited.egress, limited.egressSource, limited.egressWhy], ['allowlist', 'env', null]);
  // Behind the proxy, recording, and nobody has asked for anything yet.
  assert.deepEqual(limited.egressSeen, { recording: true, readAt: null, people: [] });
  // And kept off this machine's own network, which nobody turned on.
  assert.equal(limited.egressLan, false);
  cfg.sandboxEgress = 'observe';
  const watched = factsFrom(await state());
  assert.deepEqual([watched.egress, watched.egressSource, watched.egressWhy], ['observe', 'env', null]);
  // No container: nothing to limit, and no setting that decided it.
  cfg.sandbox = false;
  const none = factsFrom(await state());
  assert.deepEqual([none.egress, none.egressSource, none.egressWhy], ['none', null, null]);
});
