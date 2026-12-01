// Fleetwright's reconnect watchdog, the xo-server plugin in
// xo-plugin/xo-server-fleetwright-reconnect (docs/hypervisors.md, "When Xen
// Orchestra loses a pool"). Driven against a stand-in for xo-server's app
// that keeps the rules the real one keeps (xen-servers.mjs): connect refuses
// anything not `disconnected`, disconnect turns `enabled` off on its way.
// Its hosts, SRs and PBDs are as xo-server's object list has them
// (xapi-object-to-xo.mjs), reached in process as a plugin reaches them
// (`getObjects`, `getXapi(object).callAsync`), with XAPI's rules for the two
// calls the watchdog makes: `host.enable` and `PBD.plug` refuse a host that
// is not live, and `PBD.plug` does not ask whether it is plugged already.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { installerConfig } from '../src/fleet/host/xo-deploy.js';

const DIR = fileURLToPath(new URL('../xo-plugin/xo-server-fleetwright-reconnect/', import.meta.url));
const plugin = createRequire(import.meta.url)(DIR);
const { Watchdog, DISCONNECTED_GRACE_MS, CONNECTING_STUCK_MS, MAX_BACKOFF_MS, HOST_STUCK_MS, UNPLUGGED_GRACE_MS, NO_RECONNECT_TAG } = plugin;
const MIN = 60e3;

/** What an iSCSI SR's PBD keeps in `device_config`, unmasked by xo-server: never to be read. */
const CHAP = 'chap-secret-for-the-stand-in-only';

/**
 * A stand-in xo-server: servers by id, and every call made of it. `pool`,
 * when given, is its hosts, SRs and PBDs by id, each as xo-server's object
 * list has it; `plugFails` and `enableFails` say why XAPI refuses a call on
 * one (the NAS down, say), and `reads` records every time anything reads a
 * PBD's `device_config` or `otherConfig`.
 */
function fakeXo(servers, { connectFails = () => null, pool = null, plugFails = () => null, enableFails = () => null } = {}) {
  const calls = [];
  const byId = new Map(servers.map((s) => [s.id, { ...s }]));
  /** @type {string[]} */
  const reads = [];
  const objects = new Map();
  for (const h of pool?.hosts ?? []) objects.set(h.id, { type: 'host', $pool: 'p1', _xapiRef: `OpaqueRef:${h.id}`, power_state: 'Running', enabled: true, agentStartTime: 1000, tags: [], ...h });
  for (const sr of pool?.srs ?? []) objects.set(sr.id, { type: 'SR', $pool: 'p1', inMaintenanceMode: false, tags: [], ...sr });
  for (const p of pool?.pbds ?? []) objects.set(p.id, { type: 'PBD', $pool: 'p1', _xapiRef: `OpaqueRef:${p.id}`, ...p });
  /** What xo-server hands a plugin: the object, with the PBD's secrets where they are. */
  const handed = (o) => {
    const copy = { ...o };
    if (o.type === 'PBD') {
      for (const [k, v] of [['device_config', { target: '10.0.0.9', chapuser: 'fleet', chapsecret: CHAP }], ['otherConfig', { note: CHAP }]]) {
        Object.defineProperty(copy, k, { enumerable: true, get: () => (reads.push(`${o.id}.${k}`), v) });
      }
    }
    return copy;
  };
  const byRef = (ref) => [...objects.values()].find((o) => o._xapiRef === ref);
  const live = (hostId) => objects.get(hostId)?.power_state === 'Running';
  return {
    calls,
    byId,
    objects,
    reads,
    ...(pool
      ? {
          getObjects({ filter }) {
            return Object.fromEntries([...objects.values()].filter((o) => filter(o)).map((o) => [o.id, handed(o)]));
          },
          getXapi(object) {
            assert.equal(object.$pool, 'p1', 'an object of a pool xo-server knows');
            return {
              async callAsync(method, ref) {
                const o = byRef(ref);
                calls.push([method, o?.id]);
                if (method === 'host.enable') {
                  if (!live(o.id)) throw new Error('HOST_OFFLINE()');
                  const why = enableFails(o.id);
                  if (why) throw why;
                  o.enabled = true;
                  return '';
                }
                if (method === 'PBD.plug') {
                  // Not asked whether it is plugged already, as XAPI does not.
                  if (!live(o.host)) throw new Error(`HOST_OFFLINE(OpaqueRef:${o.host})`);
                  const why = plugFails(o.id);
                  if (why) throw why;
                  o.attached = true;
                  return '';
                }
                throw new Error(`MESSAGE_METHOD_UNKNOWN(${method})`);
              },
            };
          },
        }
      : {}),
    async getAllXenServers() {
      return [...byId.values()].map((s) => ({ ...s }));
    },
    async getXenServer(id) {
      return { ...byId.get(id) };
    },
    async updateXenServer(id, props) {
      calls.push(['update', id, props]);
      Object.assign(byId.get(id), props);
    },
    async disconnectXenServer(id) {
      calls.push(['disconnect', id]);
      Object.assign(byId.get(id), { enabled: false, status: 'disconnected' });
    },
    async connectXenServer(id, opts) {
      calls.push(['connect', id, opts]);
      const s = byId.get(id);
      if (s.status !== 'disconnected') throw new Error('incorrect state');
      if (opts?.enable) s.enabled = true;
      const fail = connectFails(id);
      if (fail) throw fail;
      Object.assign(s, { status: 'connected', error: null });
    },
  };
}

function watch(xo) {
  let now = 0;
  const said = [];
  const log = { info: (m) => said.push(m), warn: (m) => said.push(m) };
  const w = new Watchdog(xo, { now: () => now, log });
  return { w, said, at: (t) => (now = t) };
}

test('xo-server loads it as it finds it: a factory, with no settings to wait on', async () => {
  const mod = (await import(`${DIR}index.js`)).default;
  assert.equal(typeof mod, 'function');
  // No schema is what makes Xen Orchestra count it configured and load it.
  assert.equal(mod.configurationSchema, undefined);
  const instance = mod({ xo: fakeXo([]) });
  assert.equal(typeof instance.load, 'function');
  assert.equal(typeof instance.unload, 'function');
  instance.load();
  instance.unload();
});

test('a server stuck connecting is disconnected and connected again, as Reconnect in the app does', async () => {
  const xo = fakeXo([{ id: 's1', label: 'tn-pool', enabled: true, status: 'connecting' }]);
  const { w, at } = watch(xo);
  at(0);
  await w.check();
  at(CONNECTING_STUCK_MS - 1);
  await w.check();
  assert.deepEqual(xo.calls, [], 'not before it has been stuck long enough');
  at(CONNECTING_STUCK_MS);
  await w.check();
  assert.deepEqual(xo.calls.map((c) => c[0]), ['disconnect', 'connect']);
  assert.equal(xo.byId.get('s1').status, 'connected');
  assert.equal(xo.byId.get('s1').enabled, true);
});

test('a cycle that fails still leaves the server turned on, for Xen Orchestra to keep trying', async () => {
  const xo = fakeXo([{ id: 's1', enabled: true, status: 'connecting' }], { connectFails: () => new Error('host unreachable') });
  const { w, at, said } = watch(xo);
  at(0);
  await w.check();
  at(CONNECTING_STUCK_MS);
  await w.check();
  assert.equal(xo.byId.get('s1').enabled, true);
  assert.ok(said.some((m) => /did not connect: host unreachable/.test(m)));
});

test('a server left disconnected is connected after Xen Orchestra had its own first tries, never enabling it', async () => {
  const xo = fakeXo([{ id: 's1', enabled: true, status: 'disconnected' }]);
  const { w, at } = watch(xo);
  at(0);
  await w.check();
  at(DISCONNECTED_GRACE_MS - 1);
  await w.check();
  assert.deepEqual(xo.calls, []);
  at(DISCONNECTED_GRACE_MS);
  await w.check();
  assert.deepEqual(xo.calls, [['connect', 's1', { enable: false }]]);
});

test('a server a person turned off is left off, whatever its state', async () => {
  const xo = fakeXo([
    { id: 'off', enabled: false, status: 'disconnected' },
    { id: 'off2', enabled: false, status: 'connecting' },
  ]);
  const { w, at } = watch(xo);
  for (const t of [0, 60 * MIN, 120 * MIN]) {
    at(t);
    await w.check();
  }
  assert.deepEqual(xo.calls, []);
});

test('a wrong stored password is never retried, and is said once', async () => {
  const xo = fakeXo([{ id: 's1', label: 'tn-pool', enabled: true, status: 'disconnected', error: { code: 'SESSION_AUTHENTICATION_FAILED', message: 'wrong password' } }]);
  const { w, at, said } = watch(xo);
  for (const t of [0, 10 * MIN, 60 * MIN]) {
    at(t);
    await w.check();
  }
  assert.deepEqual(xo.calls, []);
  assert.equal(said.filter((m) => /not reconnecting tn-pool: wrong password/.test(m)).length, 1);
});

test('a second server for a pool another holds stands by, and is connected once that one drops', async () => {
  // A pool master that answers on two addresses by turns, listed twice:
  // `a` holds the pool, `b` was turned away for it. Xen Orchestra never
  // retries `b` (the error ends its loop), and before this neither did the
  // watchdog, so when the host moved and `a` dropped, the pool stayed gone.
  const turnedAway = { name: 'PoolAlreadyConnected', message: 'this pool is already connected', poolId: 'p1', connectedServerId: 'a', connectingServerId: 'b' };
  const xo = fakeXo(
    [
      { id: 'a', label: 'pool at .11', enabled: true, status: 'connected', poolId: 'p1' },
      { id: 'b', label: 'pool at .12', enabled: true, status: 'disconnected', error: turnedAway },
    ],
    { connectFails: (id) => (id === 'a' ? new Error('connect ECONNREFUSED') : null) },
  );
  const { w, at, said } = watch(xo);
  for (const t of [0, 10 * MIN, 60 * MIN]) {
    at(t);
    await w.check();
  }
  assert.deepEqual(xo.calls, [], 'left alone while a holds the pool');
  assert.equal(said.filter((m) => /pool at \.12 stands by: its pool is connected through pool at \.11/.test(m)).length, 1);
  // The host moves: a drops and will not come back on its address.
  Object.assign(xo.byId.get('a'), { status: 'disconnected', error: { message: 'connect ECONNREFUSED' } });
  delete xo.byId.get('a').poolId;
  const t0 = 61 * MIN;
  at(t0);
  await w.check();
  at(t0 + DISCONNECTED_GRACE_MS - 1);
  await w.check();
  assert.ok(!xo.calls.some((c) => c[1] === 'b'), 'the usual grace first');
  at(t0 + DISCONNECTED_GRACE_MS);
  await w.check();
  assert.ok(xo.calls.some((c) => c[0] === 'connect' && c[1] === 'b'), `b is connected: ${JSON.stringify(xo.calls)}`);
  assert.equal(xo.byId.get('b').status, 'connected');
});

test('a server turned away by an error that names no holder is left alone, as before', async () => {
  const xo = fakeXo([
    { id: 'a', enabled: true, status: 'disconnected', error: { message: 'connect ECONNREFUSED' } },
    { id: 'b', enabled: true, status: 'disconnected', error: { message: 'this pool is already connected' } },
  ]);
  const { w, at } = watch(xo);
  for (const t of [0, 10 * MIN, 60 * MIN]) {
    at(t);
    await w.check();
  }
  assert.ok(!xo.calls.some((c) => c[1] === 'b'), `nothing guessed for b: ${JSON.stringify(xo.calls)}`);
});

test('it waits longer after each try that does not take, up to half an hour', async () => {
  const xo = fakeXo([{ id: 's1', enabled: true, status: 'disconnected' }], { connectFails: () => new Error('host unreachable') });
  const { w, at } = watch(xo);
  const tries = [];
  for (let t = 0; t <= 6 * 60 * MIN; t += MIN) {
    at(t);
    const before = xo.calls.length;
    await w.check();
    // A failed connect leaves the stand-in disconnected, as xo-server does.
    xo.byId.get('s1').status = 'disconnected';
    if (xo.calls.length > before) tries.push(t / MIN);
  }
  const gaps = tries.slice(1).map((t, i) => t - tries[i]);
  assert.deepEqual(gaps.slice(0, 3), [6, 12, 24], `tries at ${tries}`);
  assert.ok(gaps.every((g) => g <= MAX_BACKOFF_MS / MIN), `no wait over half an hour: ${gaps}`);
});

test('a server that comes back is forgotten, so a later drop starts from the short wait again', async () => {
  const xo = fakeXo([{ id: 's1', enabled: true, status: 'disconnected' }]);
  const { w, at } = watch(xo);
  at(0);
  await w.check();
  at(DISCONNECTED_GRACE_MS);
  await w.check();
  assert.equal(xo.byId.get('s1').status, 'connected');
  at(DISCONNECTED_GRACE_MS + MIN);
  await w.check();
  xo.byId.get('s1').status = 'disconnected';
  const t0 = DISCONNECTED_GRACE_MS + 2 * MIN;
  at(t0);
  await w.check();
  at(t0 + DISCONNECTED_GRACE_MS);
  await w.check();
  assert.equal(xo.calls.filter((c) => c[0] === 'connect').length, 2);
});

// HOSTS AND THEIR STORAGE, after the servers. Asked for: "Just like we have
// the reconnect watchdog for pools have watchdog for hosts followed by
// sr[s]". The clock is the test's, a look a minute as the plugin's own.

/** Looks once a minute from `from` to `to` minutes, each after `before(t)`. */
async function looks(w, at, from, to, before = () => {}) {
  for (let t = from; t <= to; t++) {
    before(t);
    at(t * MIN);
    await w.check();
  }
}

/** The XAPI calls made, by kind. */
const xapi = (xo, method) => xo.calls.filter((c) => c[0] === method).map((c) => c[1]);

test('a host seen enabled that came back disabled, from a reboot or a toolstack restart, is enabled once it has stayed so ten minutes', async () => {
  const xo = fakeXo([], { pool: { hosts: [{ id: 'h1', name_label: 'rack-1' }, { id: 'h2', name_label: 'rack-2' }] } });
  const { w, at, said } = watch(xo);
  const h1 = xo.objects.get('h1');
  const h2 = xo.objects.get('h2');
  await looks(w, at, 0, 0);
  // h1 goes away and comes back disabled; h2's toolstack restarts between
  // two looks and leaves it disabled.
  Object.assign(h1, { power_state: 'Halted' });
  await looks(w, at, 1, 1);
  Object.assign(h1, { power_state: 'Running', enabled: false, agentStartTime: 2000 });
  Object.assign(h2, { enabled: false, agentStartTime: 2000 });
  await looks(w, at, 2, 2 + HOST_STUCK_MS / MIN - 1);
  assert.deepEqual(xapi(xo, 'host.enable'), [], 'not before ten minutes of it');
  await looks(w, at, 2 + HOST_STUCK_MS / MIN, 2 + HOST_STUCK_MS / MIN);
  assert.deepEqual(xapi(xo, 'host.enable'), ['h1', 'h2']);
  assert.deepEqual([h1.enabled, h2.enabled], [true, true]);
  assert.equal(said.filter((m) => /rack-1 came back disabled and has stayed so since .*; enabling it/.test(m)).length, 1);
  await looks(w, at, 13, 60);
  assert.equal(xapi(xo, 'host.enable').length, 2, 'once each');
});

test('a host disabled before it went away is a person’s, through a reboot too, and is left disabled, said once', async () => {
  // XO's maintenance mode writes no flag: it is host.disable, then evacuate.
  // Only having seen it disabled while it was up tells it from a stuck one.
  const xo = fakeXo([], { pool: { hosts: [{ id: 'h1', name_label: 'rack-1' }] } });
  const { w, at, said } = watch(xo);
  const h1 = xo.objects.get('h1');
  await looks(w, at, 0, 0);
  h1.enabled = false;
  await looks(w, at, 1, 3);
  h1.power_state = 'Halted';
  await looks(w, at, 4, 5);
  Object.assign(h1, { power_state: 'Running', agentStartTime: 2000 });
  await looks(w, at, 6, 90);
  assert.deepEqual(xo.calls, []);
  assert.equal(said.filter((m) => /rack-1 came back disabled, as it was before it went away \(maintenance mode, say\); leaving it for a person/.test(m)).length, 1);
});

test('with no history, as when xo-server has just started, nothing is done to a disabled host', async () => {
  const xo = fakeXo([], { pool: { hosts: [{ id: 'h1', enabled: false }, { id: 'h2', enabled: false, power_state: 'Halted' }] } });
  const { w, at } = watch(xo);
  await looks(w, at, 0, 5);
  Object.assign(xo.objects.get('h2'), { power_state: 'Running', agentStartTime: 2000 });
  await looks(w, at, 6, 90);
  assert.deepEqual(xo.calls, []);
});

test('a host tagged to be left alone is left disabled, said once', async () => {
  const xo = fakeXo([], { pool: { hosts: [{ id: 'h1', name_label: 'rack-1', tags: [NO_RECONNECT_TAG] }] } });
  const { w, at, said } = watch(xo);
  await looks(w, at, 0, 0);
  Object.assign(xo.objects.get('h1'), { enabled: false, agentStartTime: 2000 });
  await looks(w, at, 1, 60);
  assert.deepEqual(xo.calls, []);
  assert.equal(said.filter((m) => /rack-1 came back disabled and is tagged fleetwright-no-reconnect; leaving it disabled/.test(m)).length, 1);
});

test('a host that will not enable is tried again after longer each time, up to half an hour, and from ten minutes once it has been well', async () => {
  let refuse = true;
  const xo = fakeXo([], { pool: { hosts: [{ id: 'h1' }] }, enableFails: () => (refuse ? new Error('HOST_CANNOT_ENABLE') : null) });
  const { w, at, said } = watch(xo);
  const h1 = xo.objects.get('h1');
  await looks(w, at, 0, 0);
  Object.assign(h1, { enabled: false, agentStartTime: 2000 });
  /** @type {number[]} */
  const tries = [];
  await looks(w, at, 1, 200, (t) => {
    if (xo.calls.length > tries.length) tries.push(t - 1);
  });
  const gaps = tries.slice(1).map((t, i) => t - tries[i]);
  assert.equal(tries[0], 1 + HOST_STUCK_MS / MIN);
  assert.deepEqual(gaps.slice(0, 3), [20, 30, 30], `tries at ${tries}`);
  assert.ok(gaps.every((g) => g <= MAX_BACKOFF_MS / MIN));
  assert.ok(said.some((m) => /did not enable: HOST_CANNOT_ENABLE/.test(m)));
  // WELL AGAIN, then back disabled after a restart: the short wait.
  refuse = false;
  h1.enabled = true;
  await looks(w, at, 201, 202);
  Object.assign(h1, { enabled: false, agentStartTime: 3000 });
  const before = xo.calls.length;
  await looks(w, at, 203, 203 + HOST_STUCK_MS / MIN);
  assert.equal(xo.calls.length, before + 1);
  assert.equal(h1.enabled, true);
});

test('storage unplugged on a running host is plugged in three minutes after the look that found it, and on a host that was down, three minutes after it is up', async () => {
  const xo = fakeXo([], {
    pool: {
      hosts: [{ id: 'h1', name_label: 'rack-1' }, { id: 'h2', name_label: 'rack-2', power_state: 'Halted' }],
      srs: [{ id: 'nas', name_label: 'NAS', $PBDs: ['p1', 'p2'], shared: true }],
      pbds: [{ id: 'p1', SR: 'nas', host: 'h1', attached: false }, { id: 'p2', SR: 'nas', host: 'h2', attached: false }],
    },
  });
  const { w, at, said } = watch(xo);
  await looks(w, at, 0, UNPLUGGED_GRACE_MS / MIN - 1);
  assert.deepEqual(xo.calls, []);
  await looks(w, at, UNPLUGGED_GRACE_MS / MIN, UNPLUGGED_GRACE_MS / MIN);
  assert.deepEqual(xapi(xo, 'PBD.plug'), ['p1']);
  assert.equal(xo.objects.get('p1').attached, true);
  assert.equal(said.filter((m) => /NAS has not been connected on rack-1 since .*; plugging it in/.test(m)).length, 1);
  // rack-2 starts, and its own start gets three minutes to plug it.
  await looks(w, at, 4, 20);
  assert.deepEqual(xapi(xo, 'PBD.plug'), ['p1'], 'never on a host that is down');
  Object.assign(xo.objects.get('h2'), { power_state: 'Running', agentStartTime: 2000 });
  await looks(w, at, 21, 21 + UNPLUGGED_GRACE_MS / MIN - 1);
  assert.deepEqual(xapi(xo, 'PBD.plug'), ['p1']);
  await looks(w, at, 21 + UNPLUGGED_GRACE_MS / MIN, 60);
  assert.deepEqual(xapi(xo, 'PBD.plug'), ['p1', 'p2']);
  assert.deepEqual(xo.calls.map((c) => c[0]).filter((m) => m !== 'PBD.plug'), [], 'nothing is unplugged, and no host is touched');
});

test('storage in maintenance mode, tagged, or seen unplugged while its host stayed up is left as it is, each said once', async () => {
  const xo = fakeXo([], {
    pool: {
      hosts: [{ id: 'h1', name_label: 'rack-1' }, { id: 'h2', name_label: 'rack-2', tags: [NO_RECONNECT_TAG] }],
      srs: [
        { id: 'mm', name_label: 'Being moved', inMaintenanceMode: true },
        { id: 'tg', name_label: 'Spare', tags: [NO_RECONNECT_TAG] },
        { id: 'nfs', name_label: 'NFS' },
      ],
      pbds: [
        { id: 'p-mm', SR: 'mm', host: 'h1', attached: false },
        { id: 'p-tg', SR: 'tg', host: 'h1', attached: false },
        { id: 'p-h2', SR: 'nfs', host: 'h2', attached: false },
        { id: 'p-on', SR: 'nfs', host: 'h1', attached: true },
      ],
    },
  });
  const { w, at, said } = watch(xo);
  await looks(w, at, 0, 0);
  // Somebody unplugs NFS from rack-1, which stays up and does not restart.
  xo.objects.get('p-on').attached = false;
  await looks(w, at, 1, 90);
  assert.deepEqual(xo.calls, []);
  const once = (re) => assert.equal(said.filter((m) => re.test(m)).length, 1, String(re));
  once(/Being moved is not connected on rack-1 and is in maintenance mode; leaving it unplugged/);
  once(/Spare is not connected on rack-1 and is tagged fleetwright-no-reconnect; leaving it unplugged/);
  once(/NFS is not connected on rack-2, which is tagged fleetwright-no-reconnect; leaving it unplugged/);
  once(/NFS was unplugged from rack-1 while the host stayed up, so somebody meant it; leaving it unplugged/);
});

test('a plug that fails is tried again after longer each time, up to half an hour, and from three minutes once its host has restarted', async () => {
  let nasDown = true;
  const xo = fakeXo([], {
    pool: { hosts: [{ id: 'h1', name_label: 'rack-1' }], srs: [{ id: 'nas', name_label: 'NAS' }], pbds: [{ id: 'p1', SR: 'nas', host: 'h1', attached: false }] },
    plugFails: () => (nasDown ? new Error('SR_BACKEND_FAILURE_73(, NFS mount error, )') : null),
  });
  const { w, at, said } = watch(xo);
  /** @type {number[]} */
  const tries = [];
  await looks(w, at, 0, 200, (t) => {
    if (xo.calls.length > tries.length) tries.push(t - 1);
  });
  const gaps = tries.slice(1).map((t, i) => t - tries[i]);
  assert.equal(tries[0], UNPLUGGED_GRACE_MS / MIN);
  assert.deepEqual(gaps.slice(0, 4), [6, 12, 24, 30], `tries at ${tries}`);
  assert.ok(gaps.every((g) => g <= MAX_BACKOFF_MS / MIN));
  assert.ok(said.some((m) => /NAS did not plug in on rack-1: SR_BACKEND_FAILURE_73/.test(m)));
  // THE NAS IS BACK and the next try plugs it; then the host restarts and
  // comes up without it, and the wait is the short one again.
  nasDown = false;
  await looks(w, at, 201, 240);
  assert.equal(xo.objects.get('p1').attached, true);
  Object.assign(xo.objects.get('h1'), { power_state: 'Halted' });
  xo.objects.get('p1').attached = false;
  await looks(w, at, 241, 242);
  Object.assign(xo.objects.get('h1'), { power_state: 'Running', agentStartTime: 2000 });
  const before = xo.calls.length;
  await looks(w, at, 243, 243 + UNPLUGGED_GRACE_MS / MIN);
  assert.equal(xo.calls.length, before + 1);
  assert.equal(xo.objects.get('p1').attached, true);
});

test('no PBD’s device_config or otherConfig is ever read, kept or logged, on any path', async () => {
  // AN iSCSI CHAP PASSWORD sits there unmasked. Every path that reads a PBD:
  // plugged, failing, left for each reason, seen deliberately unplugged.
  let fail = true;
  const xo = fakeXo([], {
    pool: {
      hosts: [{ id: 'h1', name_label: 'rack-1' }, { id: 'h2', tags: [NO_RECONNECT_TAG] }],
      srs: [{ id: 'iscsi', name_label: 'iSCSI' }, { id: 'mm', inMaintenanceMode: true }, { id: 'tg', tags: [NO_RECONNECT_TAG] }],
      pbds: [
        { id: 'a', SR: 'iscsi', host: 'h1', attached: false },
        { id: 'b', SR: 'mm', host: 'h1', attached: false },
        { id: 'c', SR: 'tg', host: 'h1', attached: false },
        { id: 'd', SR: 'iscsi', host: 'h2', attached: false },
        { id: 'e', SR: 'iscsi', host: 'h1', attached: true },
      ],
    },
    plugFails: () => (fail ? new Error('SR_BACKEND_FAILURE_141(, Unable to connect to iSCSI service on target, )') : null),
  });
  const { w, at, said } = watch(xo);
  await looks(w, at, 0, 0);
  xo.objects.get('e').attached = false;
  await looks(w, at, 1, 20);
  fail = false;
  await looks(w, at, 21, 40);
  assert.ok(xapi(xo, 'PBD.plug').length >= 2, 'a plug failed and one took');
  assert.deepEqual(xo.reads, []);
  assert.ok(said.length >= 5);
  for (const m of said) assert.ok(!m.includes(CHAP) && !m.includes('chapuser') && !m.includes('10.0.0.9'), m);
  assert.ok(!JSON.stringify([...w._pbds, ...w._hosts]).includes(CHAP));
});

// ADDING IT TO A XEN ORCHESTRA INSTALLED WITHOUT IT, the script a person runs
// as root on that machine. It checks it is root before anything else, so this
// runs only where the tests do.
const ADD = fileURLToPath(new URL('../xo-plugin/add-reconnect-watchdog.sh', import.meta.url));
const isRoot = process.getuid?.() === 0;

/** A built xo-server and the installer beside it, with this xo-install.cfg. */
function xoMachine(/** @type {string} */ cfg) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'fw-xo-add-'));
  const xoServer = path.join(root, 'xo-server');
  mkdirSync(path.join(xoServer, 'node_modules'), { recursive: true });
  writeFileSync(path.join(xoServer, 'package.json'), '{\n  "name": "xo-server"\n}\n');
  const installer = path.join(root, 'installer');
  mkdirSync(installer);
  writeFileSync(path.join(installer, 'xo-install.sh'), 'BUNDLED_PLUGINS="${BUNDLED_PLUGINS:-"none"}"\n');
  writeFileSync(path.join(installer, 'xo-install.cfg'), cfg);
  const run = () => spawnSync('bash', [ADD, '--xo-server', xoServer, '--installer', installer, '--no-restart'], { encoding: 'utf8' });
  const named = () => spawnSync('bash', ['-c', 'source "$1"; printf %s "$BUNDLED_PLUGINS"', 'bash', path.join(installer, 'xo-install.cfg')], { encoding: 'utf8' }).stdout;
  return { xoServer, installer, run, named, cfg: () => readFileSync(path.join(installer, 'xo-install.cfg'), 'utf8') };
}

/** xo-install.cfg as xo-remote-deploy.sh writes it: the configuration, then its own two lines. */
const asWritten = (/** @type {string} */ config) => `${config}\nSELFUPGRADE=false\nBUNDLED_PLUGINS="xo-server-installer-updates"\n`;

test('an install from before the watchdog gets it now and in every later build, once', { skip: !isRoot && 'needs root' }, () => {
  const old = installerConfig().split('# The installer')[0];
  const xo = xoMachine(asWritten(old));
  assert.equal(xo.named(), 'xo-server-installer-updates');
  const first = xo.run();
  assert.equal(first.status, 0, first.stderr);
  assert.ok(existsSync(path.join(xo.xoServer, 'node_modules', 'xo-server-fleetwright-reconnect', 'index.js')));
  assert.ok(existsSync(path.join(xo.installer, 'plugins', 'xo-server-fleetwright-reconnect', 'package.json')));
  // ADDED TO what the file named, not instead of it.
  assert.equal(xo.named(), 'xo-server-installer-updates,xo-server-fleetwright-reconnect');
  const after = xo.cfg();
  assert.equal(xo.run().status, 0);
  assert.equal(xo.cfg(), after, 'a second run adds no second line');
});

test('an install that already builds it in is left as it was', { skip: !isRoot && 'needs root' }, () => {
  const xo = xoMachine(asWritten(installerConfig()));
  const before = xo.cfg();
  const ran = xo.run();
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /already names it/);
  assert.equal(xo.cfg(), before);
});

test('the script refuses a directory that is not xo-server, and changes nothing', { skip: !isRoot && 'needs root' }, () => {
  const xo = xoMachine(asWritten(installerConfig()));
  writeFileSync(path.join(xo.xoServer, 'package.json'), '{ "name": "something-else" }\n');
  const ran = xo.run();
  assert.notEqual(ran.status, 0);
  assert.match(ran.stderr, /^Not added: .* is not xo-server's directory/m);
  assert.ok(!existsSync(path.join(xo.xoServer, 'node_modules', 'xo-server-fleetwright-reconnect')));
});
