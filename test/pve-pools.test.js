// The Proxmox driver (src/fleet/host/pve-pools.js) against a stand-in Proxmox
// over real TLS, with a certificate signed by a CA made for the run, so the
// trust the record carries is exercised and not assumed. docs/proxmox.md.
//
// What the stand-in cannot prove is that a live Proxmox answers these paths
// as it does; it answers them as Proxmox VE 9's API documentation has them,
// and the first run on a real cluster is listed in docs/proxmox.md as not done.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PveApi, connectTrusted } from '../src/fleet/host/pve-api.js';
import {
  PvePools, parseConnection, connectionOf, pveProblem, certsOf, pveRecord, markOf, markText, wideOf, agentAddress, pveIdOf, pveVendorConfig, pveBuildConfig, vmidsOf,
  nestedOfImage, bootDiskOf, lastingOf, lastingMarkText,
  CONNECTION_PREFIX, PVE_FENCE_GROUP, PVE_GROUP_ZONE, PVE_LAB_ZONE, PVE_ALLOW_SET, PVE_ROLE_PRIVS, PVE_STORAGE_PRIVS, PVE_NET_PRIVS, PVE_ROOT_PRIVS,
} from '../src/fleet/host/pve-pools.js';
import { poolRecord } from '../src/fleet/host/xo-pools.js';
import { Pools } from '../src/fleet/host/pools.js';
import { IMAGES } from '../src/fleet/host/vm-image.js';
import { REQUIRED_HOSTS } from '../src/core/egress.js';
import * as pveSetup from '../src/fleet/host/pve-setup.js';

const openssl = spawnSync('openssl', ['version']).status === 0;
const skip = !openssl && 'needs openssl to make certificates for the stand-in';
const OWNER = 'eli@example.com';
const TOKEN = 'fleetwright@pve!fleet=0b8e6f0e-6a3e-4c55-9f4c-7c5d2b1a9e01';
const TICKET = `fwt_0123456789ab_${'c'.repeat(48)}`;
const NOW = 1_800_000_000_000;

/** A CA and a leaf it signed, and a second CA nobody chose. */
function certificates() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pve-'));
  const run = (/** @type {string[]} */ args) => {
    const r = spawnSync('openssl', args, { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  const ca = (/** @type {string} */ n) => run(['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', `${n}.key`, '-out', `${n}.pem`, '-days', '1', '-subj', `/CN=${n}`]);
  ca('cluster');
  ca('other');
  const leaf = (/** @type {string} */ by) => {
    run(['req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', `${by}-leaf.key`, '-out', `${by}-leaf.csr`, '-subj', '/CN=pve1']);
    run(['x509', '-req', '-in', `${by}-leaf.csr`, '-CA', `${by}.pem`, '-CAkey', `${by}.key`, '-CAcreateserial', '-out', `${by}-leaf.pem`, '-days', '1']);
  };
  leaf('cluster');
  leaf('other');
  const f = (/** @type {string} */ n) => readFileSync(path.join(dir, n), 'utf8');
  return { ca: f('cluster.pem'), leaf: { key: f('cluster-leaf.key'), cert: f('cluster-leaf.pem') }, stranger: { key: f('other-leaf.key'), cert: f('other-leaf.pem') }, strangerRoot: f('other.pem') };
}

/**
 * A Proxmox with one node, a pool, a template, and whatever VMs a test puts
 * in it. `asked` is every request, `authorized` whether any carried a token.
 */
async function standIn({ cert, firewall = true, perms = null, version = '9.0.3' } = /** @type {any} */ ({})) {
  const state = {
    authorized: 0,
    /** @type {string[]} */ asked: [],
    nextid: 200,
    firewall,
    /** @type {Map<number, any>} */ vms: new Map([
      [100, { vmid: 100, node: 'pve1', name: 'fleetwright-debian-13', template: 1, tags: 'fleetwright-image', status: 'stopped', config: { meta: 'creation-qemu=9.0.2,ctime=1790000000', net0: 'virtio=BC:24:11:00:00:01,bridge=vmbr0,firewall=1', smbios1: 'uuid=11111111-2222-3333-4444-555555555555' } }],
    ]),
    perms: perms ?? {
      '/pool/fleetwright': Object.fromEntries(PVE_ROLE_PRIVS.map((p) => [p, 1])),
      '/storage/local-lvm': { 'Datastore.AllocateSpace': 1, 'Datastore.Audit': 1 },
      '/sdn/zones/localnetwork/vmbr1': { 'SDN.Use': 1 },
      '/sdn/zones/fwgrp/fwgrp1': { 'SDN.Use': 1, 'SDN.Audit': 1 },
      '/sdn/zones/fwlab/fwlab1': { 'SDN.Use': 1, 'SDN.Audit': 1 },
      '/sdn/zones/fwlab/fwlab2': { 'SDN.Use': 1, 'SDN.Audit': 1 },
      '/': { 'Sys.Audit': 1 },
    },
    /** @type {any[]} */ rules: [],
    /** @type {Record<number, string[]>} */ ipsets: {},
    vnets: [
      { vnet: 'fwgrp1', zone: 'fwgrp', alias: 'fleetwright-group' },
      { vnet: 'fwlab1', zone: 'fwlab', alias: 'fleetwright-lab:open' },
      { vnet: 'fwlab2', zone: 'fwlab', alias: 'fleetwright-lab:closed' },
    ],
  };
  const upid = (/** @type {string} */ what) => `UPID:pve1:0000ABCD:00000001:6700000:${what}:100:fleetwright@pve!fleet:`;
  const server = https.createServer(cert, (req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.headers.authorization === `PVEAPIToken=${TOKEN}`) state.authorized++;
      const url = new URL(req.url ?? '/', 'https://pve1');
      const p = url.pathname.replace(/^\/api2\/json/, '');
      const params = Object.fromEntries(new URLSearchParams(req.method === 'GET' || req.method === 'DELETE' ? url.search : body));
      state.asked.push(`${req.method} ${p}`);
      const ok = (/** @type {any} */ data) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data }));
      const vmAt = /^\/nodes\/pve1\/qemu\/(\d+)(\/.*)?$/.exec(p);
      if (p === '/access/permissions') return ok(state.perms);
      if (p === '/version') return ok({ version });
      // AS PROXMOX ANSWERS: a pool's members carry no tags (pve-manager,
      // PVE/API2/Pool.pm); the cluster's resources carry them and the pool.
      // The first version of this stand-in gave the pool tags, and the box's
      // reading of them passed here and saw nothing on a real node.
      if (p === '/pools/fleetwright') return ok({ members: [...state.vms.values()].map((v) => ({ type: 'qemu', vmid: v.vmid, node: v.node, name: v.name, template: v.template, status: v.status })) });
      if (p === '/cluster/resources') {
        const vms = [...state.vms.values()].map((v) => ({ id: `qemu/${v.vmid}`, type: 'qemu', vmid: v.vmid, node: v.node, name: v.name, template: v.template, tags: v.tags, status: v.status, ...(v.pool === null ? {} : { pool: v.pool ?? 'fleetwright' }) }));
        return ok(params.type === 'vm' || !params.type ? [...vms, { id: 'qemu/999', type: 'qemu', vmid: 999, node: 'pve1', name: 'someone-elses', template: 1, tags: 'fleetwright-image', status: 'stopped' }] : []);
      }
      if (p === '/cluster/firewall/options') return ok({ enable: state.firewall ? 1 : 0 });
      if (p === '/cluster/firewall/groups') return ok([{ group: PVE_FENCE_GROUP }]);
      // A NUMBER ASKED ABOUT is free or a parameter error, as Proxmox answers.
      if (p === '/cluster/nextid' && params.vmid) {
        return state.vms.has(Number(params.vmid))
          ? res.writeHead(400, 'Parameter verification failed.', { 'content-type': 'application/json' }).end(JSON.stringify({ data: null, errors: { vmid: `VM ${params.vmid} already exists` } }))
          : ok(String(params.vmid));
      }
      if (p === '/cluster/nextid') return ok(String(state.nextid++));
      if (p === '/cluster/sdn/vnets') return ok(state.vnets);
      const subnets = /^\/cluster\/sdn\/vnets\/fwlab(\d)\/subnets$/.exec(p);
      if (subnets) return ok([{ subnet: `fwlab-10.250.${subnets[1]}.0-24`, gateway: `10.250.${subnets[1]}.1` }]);
      if (p.startsWith('/nodes/pve1/tasks/')) return ok({ status: 'stopped', exitstatus: 'OK' });
      if (vmAt) {
        const v = state.vms.get(Number(vmAt[1]));
        const rest = vmAt[2] ?? '';
        if (!v) return res.writeHead(500, `VM ${vmAt[1]} does not exist`).end();
        if (rest === '/clone' && req.method === 'POST') {
          const id = Number(params.newid);
          state.vms.set(id, { vmid: id, node: 'pve1', name: params.name, template: 0, tags: '', status: 'stopped', cloned: params, config: { ...v.config, description: params.description, smbios1: 'uuid=99999999-8888-7777-6666-555555555555' } });
          return ok(upid('qmclone'));
        }
        if (rest === '/config' && req.method === 'GET') return ok({ ...v.config, name: v.name });
        // PUT only: Proxmox's POST here queues a task, and the driver must not
        // read its 200 as done.
        if (rest === '/config' && req.method === 'PUT') {
          if (params.tags !== undefined) v.tags = params.tags;
          Object.assign(v.config, params);
          return ok(null);
        }
        // A disk made larger: a task, as Proxmox VE 9 answers it.
        if (rest === '/resize' && req.method === 'PUT') return (v.config.resized = `${params.disk} ${params.size}`), ok(upid('resize'));
        if (rest === '/firewall/options') return (v.firewall = params), ok(null);
        if (rest === '/firewall/rules') return state.rules.push({ vmid: v.vmid, ...params }), ok(null);
        if (rest === '/firewall/ipset') return (state.ipsets[v.vmid] = []), ok(null);
        if (rest === '/firewall/ipset/fwallow' && req.method === 'GET') return ok((state.ipsets[v.vmid] ?? []).map((cidr) => ({ cidr })));
        if (rest === '/firewall/ipset/fwallow') return (state.ipsets[v.vmid] ??= []).push(params.cidr), ok(null);
        if (rest === '/status/start') {
          // A node that will not start it (not that much memory free), as a test asks.
          const why = state.startRefuses?.(v);
          if (why) return res.writeHead(500, why).end();
          return (v.status = 'running'), ok(upid('qmstart'));
        }
        if (rest === '/status/stop') return (v.status = 'stopped'), ok(upid('qmstop'));
        if (rest === '/status/shutdown') return (v.status = 'stopped'), ok(upid('qmshutdown'));
        if (rest === '' && req.method === 'DELETE') return state.vms.delete(v.vmid), ok(upid('qmdestroy'));
      }
      res.writeHead(501, `the stand-in has no ${req.method} ${p}`).end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(null)));
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  return { state, address: `127.0.0.1:${port}`, close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r(null)); }) };
}

/** @param {string} address @param {string} ca */
const recordFor = (address, ca) => ({ kind: 'proxmox', address, token: TOKEN, pool: 'fleetwright', ca });
/** @param {any} record */
const vaultWith = (record, extra = []) => [{ email: OWNER, items: [{ name: `hypervisor:${record.address}`, value: JSON.stringify(record) }, { name: 'claude', value: 'sk-ant-oat01-' + 'x'.repeat(40) }, ...extra] }];
const fast = { sleep: async () => {} };

// A PUBLIC CERTIFICATE, AT AN IP. Asked: "for pools with valid certs like we
// have on proxmox should we ... use the IP or host file resolution". The line
// gives the IP, and the certificate was issued to a name, so a browser's
// check against the IP refused it on every box. Now the record names the host
// and the certificate is held to it while the IP is dialled, which is what a
// hosts-file entry would do, for this connection alone. A name it does not
// cover, or none, is still refused, and the token is never sent.
test('a public certificate at an IP is checked as the name it was issued to, and refused as any other', { skip }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pve-public-'));
  const run = (/** @type {string[]} */ args) => {
    const r = spawnSync('openssl', args, { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  run(['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', 'root.key', '-out', 'root.pem', '-days', '1', '-subj', '/CN=a public CA']);
  run(['req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=pve01.example.test']);
  writeFileSync(path.join(dir, 'san.cnf'), 'subjectAltName=DNS:pve01.example.test\n');
  run(['x509', '-req', '-in', 'leaf.csr', '-CA', 'root.pem', '-CAkey', 'root.key', '-CAcreateserial', '-out', 'leaf.pem', '-days', '1', '-extfile', 'san.cnf']);
  const f = (/** @type {string} */ n) => readFileSync(path.join(dir, n), 'utf8');
  const server = await standIn({ cert: { key: f('leaf.key'), cert: f('leaf.pem') } });
  const roots = [f('root.pem')];
  const connect = (/** @type {any} */ o) => connectTrusted({ ...o, roots });
  try {
    const named = new PveApi({ address: server.address, token: TOKEN, trust: { trust: 'public', name: 'pve01.example.test' }, connect });
    assert.equal((await named.get('/version')).version, '9.0.3');
    const before = server.state.authorized;
    for (const name of [null, 'pve02.example.test']) {
      const api = new PveApi({ address: server.address, token: TOKEN, trust: { trust: 'public', name }, connect });
      await assert.rejects(api.get('/version'), /altnames|does not match|Hostname\/IP/);
    }
    assert.equal(server.state.authorized, before, 'the token reached a server whose certificate did not name the host');
  } finally {
    await server.close();
  }
  // THE RECORD carries the name only for public trust, and only a host name.
  const line = (/** @type {any} */ r) => CONNECTION_PREFIX + Buffer.from(JSON.stringify(r)).toString('base64url');
  const pub = { kind: 'proxmox', address: '10.69.10.10:8006', token: TOKEN, pool: 'fleetwright', trust: 'public' };
  assert.equal(parseConnection(line({ ...pub, name: 'PVE01.example.test' }))?.name, 'pve01.example.test');
  assert.equal(parseConnection(line(pub))?.name, undefined);
  assert.match(connectionOf(line({ ...pub, name: 'not a name' })).problem ?? '', /host name/);
  assert.equal(parseConnection(line({ ...recordFor('10.69.10.10:8006', '-----BEGIN CERTIFICATE-----\n' + 'A'.repeat(120) + '\n-----END CERTIFICATE-----\n'), name: 'pve01.example.test' }))?.name, undefined, 'a name means nothing beside the cluster\'s own CA');
});

test('a cluster is trusted by its own CA, and a server another CA signed is never sent the token', { skip }, async () => {
  const certs = certificates();
  const real = await standIn({ cert: certs.leaf });
  const fake = await standIn({ cert: certs.stranger });
  try {
    const good = new PveApi({ address: real.address, token: TOKEN, trust: { ca: certs.ca } });
    assert.equal((await good.get('/version')).version, '9.0.3');
    const bad = new PveApi({ address: fake.address, token: TOKEN, trust: { ca: certs.ca } });
    await assert.rejects(bad.get('/version'), /this cluster's CA did not sign/);
    assert.equal(fake.state.authorized, 0, 'the token reached a server the cluster did not vouch for');
    assert.deepEqual(fake.state.asked, []);
    // A CERTIFICATE OF SOMEBODY'S OWN is reached by handing over its file with
    // its root, as the setup does, and still with the chain checked.
    const own = new PveApi({ address: fake.address, token: TOKEN, trust: { ca: certs.stranger.cert + certs.strangerRoot } });
    assert.equal((await own.get('/version')).version, '9.0.3');
  } finally {
    await real.close();
    await fake.close();
  }
});

test('the line the setup prints is a record the vault keeps; one that says no way to trust the server is none', () => {
  const ca = '-----BEGIN CERTIFICATE-----\n' + 'A'.repeat(120) + '\n-----END CERTIFICATE-----\n';
  const rec = recordFor('pve.lan:8006', ca);
  const line = CONNECTION_PREFIX + Buffer.from(JSON.stringify(rec)).toString('base64url');
  assert.deepEqual(parseConnection(line), { address: 'pve.lan:8006', token: TOKEN, pool: 'fleetwright', ca, trust: 'ca' });
  assert.ok(pveRecord('hypervisor:pve.lan:8006', JSON.stringify(rec)));
  const { ca: _, ...untrusted } = rec;
  assert.equal(parseConnection(CONNECTION_PREFIX + Buffer.from(JSON.stringify(untrusted)).toString('base64url')), null);
  // NOR IS A PIN ALONE: reaching it would mean turning the chain check off.
  assert.equal(parseConnection(CONNECTION_PREFIX + Buffer.from(JSON.stringify({ ...untrusted, pin: 'a'.repeat(64) })).toString('base64url')), null);
  // XEN ORCHESTRA'S DRIVER passes over it, rather than dial a WebSocket at Proxmox.
  assert.equal(poolRecord('hypervisor:pve.lan:8006', JSON.stringify({ ...rec, pin: 'a'.repeat(64) })), null);
});

// A CERTIFICATE FILE AS TOOLS WRITE THEM: Windows line ends, and subject= or
// Bag Attributes lines around each block. OpenSSL reads them, so the script's
// check passed and the phone kept the line, and every box refused it in
// silence. The first real node's cluster never appeared anywhere.
test('a certificate file with text around its blocks or Windows line ends is read for its certificates', () => {
  const body = 'MIIB' + 'A'.repeat(116);
  const block = `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`;
  const messy = `Bag Attributes\r\n    friendlyName: pve\r\nsubject=/CN=pve\r\n${block.replace(/\n/g, '\r\n')}issuer=/CN=root\n${block}`;
  assert.equal(certsOf(messy), block + block);
  assert.equal(certsOf(block), block);
  assert.equal(certsOf('subject=/CN=pve\n'), null);
  assert.equal(certsOf(block.repeat(9)), null, 'more certificates than a chain holds');
  const rec = recordFor('pve.lan:8006', messy);
  const line = CONNECTION_PREFIX + Buffer.from(JSON.stringify(rec)).toString('base64url');
  assert.equal(parseConnection(line)?.ca, block + block);
  assert.equal(pveRecord('hypervisor:pve.lan:8006', JSON.stringify(rec))?.ca, block + block);
});

// WHY A LINE IS REFUSED, in words, and never with the token in them: a hand-
// over that stopped said only "not one the fleet reads".
test('a line that is not one says which part, without the token', () => {
  const ca = '-----BEGIN CERTIFICATE-----\n' + 'A'.repeat(120) + '\n-----END CERTIFICATE-----\n';
  const rec = recordFor('pve.lan:8006', ca);
  const lineOf = (/** @type {any} */ r) => CONNECTION_PREFIX + Buffer.from(JSON.stringify(r)).toString('base64url');
  assert.equal(connectionOf(lineOf(rec)).problem, null);
  const said = [
    connectionOf(''),
    connectionOf('something else'),
    connectionOf(lineOf(rec).slice(0, 60)),
    connectionOf(lineOf({ ...rec, token: `${rec.token}x` })),
    connectionOf(lineOf({ ...rec, ca: 'subject=/CN=pve\n' })),
    connectionOf(lineOf({ ...rec, ca: undefined })),
  ].map((r) => r.problem);
  assert.match(said[0] ?? '', /empty/);
  assert.match(said[1] ?? '', /does not start/);
  assert.match(said[2] ?? '', /does not decode|cut/);
  assert.match(said[3] ?? '', /token/);
  assert.match(said[4] ?? '', /certificate/);
  assert.match(said[5] ?? '', /trust/);
  for (const w of said) assert.ok(!String(w).includes(rec.token.split('=')[1]), 'the token was in the words');
  // FROM THE VAULT: a Proxmox record the box passes over is said; a Xen
  // Orchestra pool's, which is not this driver's, is not.
  assert.match(pveProblem('hypervisor:pve.lan:8006', JSON.stringify({ ...rec, ca: 'x' })) ?? '', /certificate/);
  assert.equal(pveProblem('hypervisor:pve.lan:8006', JSON.stringify(rec)), null);
  assert.equal(pveProblem('hypervisor:xo.lan', JSON.stringify({ address: 'xo.lan', token: 't' })), null);
});

test('a Proxmox record the box cannot use is said in its journal, once while it stays so', () => {
  /** @type {string[]} */
  const warned = [];
  const pools = new PvePools({ log: { info() {}, warn: (/** @type {string} */ m) => warned.push(m) } });
  const bad = { ...recordFor('pve.lan:8006', '-----BEGIN CERTIFICATE-----\n' + 'A'.repeat(120) + '\n-----END CERTIFICATE-----\n'), token: 'not-a-token' };
  const accounts = [{ email: 'a@x.example', items: [{ name: 'hypervisor:pve.lan:8006', value: JSON.stringify(bad) }] }];
  pools.adopt(accounts);
  pools.adopt(accounts);
  assert.equal(warned.length, 1, warned.join('\n'));
  assert.match(warned[0], /pve\.lan:8006 in a@x\.example's vault: its token/);
  assert.equal(pools.held.size, 0);
});

test('a machine is cloned into the pool with its join in its SMBIOS, put behind the fence, and started', { skip }, async () => {
  const certs = certificates();
  const pve = await standIn({ cert: certs.leaf });
  try {
    const pools = new PvePools({ now: () => NOW, ...fast });
    pools.adopt(vaultWith(recordFor(pve.address, certs.ca), [{ name: 'secret:SSH_AUTHORIZED_KEYS', value: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq eli@laptop' }]));
    await pools.refresh();
    const [seen] = pools.report();
    assert.equal(seen.reachable, true);
    assert.equal(seen.fenced, true);
    assert.deepEqual(seen.wide, []);
    const image = seen.images[0];
    // An image from before there was a choice of system, tagged nothing
    // more, is Debian 13, and named as Xen Orchestra names its images.
    assert.deepEqual([image.key, image.os, image.name], ['debian-13', 'Debian 13', 'Fleetwright Debian 13']);
    assert.match(image.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.deepEqual(seen.networks.map((/** @type {any} */ n) => [n.name, n.group, n.lab ?? null]), [['fwgrp1', true, null], ['fwlab1', false, 'open'], ['fwlab2', false, 'closed'], ['vmbr1', false, null]]);

    const r = await pools.make({ owner: OWNER, template: image.id, ticket: TICKET, minutes: 90, coordinatorUrl: 'https://fleet.example.com/x' });
    assert.equal(r.ok, true, r.text);
    const vm = pve.state.vms.get(200);
    assert.equal(vm.name, 'vm-0123456789ab');
    assert.equal(vm.status, 'running');
    assert.equal(vm.tags, 'fleetwright-session');
    // ITS OWN UUID KEPT, and the join readable as the guest reads its serial.
    assert.match(vm.config.smbios1, /^uuid=99999999-8888-7777-6666-555555555555,base64=1,serial=/);
    const join = JSON.parse(Buffer.from(/serial=([^,]+)/.exec(vm.config.smbios1)?.[1] ?? '', 'base64').toString('utf8'));
    assert.deepEqual({ coordinator: join.coordinator, ticket: join.ticket, owner: join.owner }, { coordinator: 'https://fleet.example.com', ticket: TICKET, owner: OWNER });
    assert.equal(decodeURIComponent(vm.config.sshkeys), 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq eli@laptop');
    assert.match(vm.config.net0, /bridge=vmbr0/);
    assert.match(vm.config.net0, /firewall=1/);
    assert.deepEqual(pve.state.rules, [{ vmid: 200, type: 'group', action: PVE_FENCE_GROUP, pos: '0', enable: '1' }]);
    const mark = markOf(vm.config.description);
    assert.equal(mark?.for, OWNER);
    assert.equal(mark?.until, NOW / 1000 + 90 * 60);
    assert.ok(!JSON.stringify(vm.config).includes('sk-ant-'), 'the Claude login went on the machine');
  } finally {
    await pve.close();
  }
});

// THE PERSON'S RANGE, asked for: "vmid range user deserves a choice". A
// cluster set up with --vmids has its machines numbered in it, the first
// free one from the bottom; a full range is said, and nothing is made.
test('a machine takes the first free number in the range the cluster was given, and a full range is said', { skip }, async () => {
  const certs = certificates();
  const pve = await standIn({ cert: certs.leaf });
  try {
    // The template is 100; 9000 is somebody else's machine.
    pve.state.vms.set(9000, { vmid: 9000, node: 'pve1', name: 'theirs', template: 0, tags: '', status: 'running', config: {} });
    const pools = new PvePools({ now: () => NOW, ...fast });
    pools.adopt(vaultWith({ ...recordFor(pve.address, certs.ca), vmids: { from: 9000, to: 9001 } }));
    await pools.refresh();
    const [seen] = pools.report();
    const first = await pools.make({ owner: OWNER, template: seen.images[0].id, ticket: TICKET, coordinatorUrl: 'https://fleet.example.com' });
    assert.equal(first.ok, true, first.text);
    assert.ok(pve.state.vms.get(9001)?.name.startsWith('vm-'), 'the machine was not numbered in the range');
    assert.ok(!pve.state.vms.has(200), 'the cluster’s next free number was taken instead');
    const full = await pools.make({ owner: OWNER, template: seen.images[0].id, ticket: TICKET, coordinatorUrl: 'https://fleet.example.com' });
    assert.equal(full.ok, false);
    assert.match(full.text, /Every number from 9000 to 9001 .* is taken/);
  } finally {
    await pve.close();
  }
  // A range Proxmox does not number in is no range.
  assert.equal(vmidsOf({ from: 99, to: 200 }), null);
  assert.equal(vmidsOf({ from: 300, to: 200 }), null);
  assert.deepEqual(vmidsOf({ from: 9000, to: 9099 }), { from: 9000, to: 9099 });
});

test('with the datacenter firewall off, no machine is made where it would reach the person’s network unasked', { skip }, async () => {
  const certs = certificates();
  const pve = await standIn({ cert: certs.leaf, firewall: false });
  try {
    const pools = new PvePools({ now: () => NOW, ...fast });
    pools.adopt(vaultWith(recordFor(pve.address, certs.ca)));
    await pools.refresh();
    const [seen] = pools.report();
    assert.equal(seen.fenced, false);
    const r = await pools.make({ owner: OWNER, template: seen.images[0].id, ticket: TICKET, coordinatorUrl: 'https://fleet.example.com' });
    assert.equal(r.ok, false);
    assert.match(r.text, /firewall is off/);
    assert.ok(!pve.state.asked.some((a) => a.endsWith('/clone')), 'a clone was made anyway');
    // ON A NETWORK THE PERSON CHOSE, it is made, on that bridge.
    const chosen = await pools.make({ owner: OWNER, template: seen.images[0].id, ticket: TICKET, network: seen.networks.find((/** @type {any} */ n) => n.name === 'vmbr1').id, coordinatorUrl: 'https://fleet.example.com' });
    assert.equal(chosen.ok, true, chosen.text);
    assert.match(pve.state.vms.get(200).config.net0, /bridge=vmbr1/);
    assert.deepEqual(pve.state.rules, []);
  } finally {
    await pve.close();
  }
});

test('a cluster older than Proxmox VE 9 is reported as such, and no machine is made on it', { skip }, async () => {
  const certs = certificates();
  const pve = await standIn({ cert: certs.leaf, version: '8.4.1' });
  try {
    const pools = new PvePools({ now: () => NOW, ...fast });
    pools.adopt(vaultWith(recordFor(pve.address, certs.ca)));
    await pools.refresh();
    const [seen] = pools.report();
    assert.equal(seen.supported, false);
    const r = await pools.make({ owner: OWNER, template: seen.images[0].id, ticket: TICKET, coordinatorUrl: 'https://fleet.example.com' });
    assert.equal(r.ok, false);
    assert.match(r.text, /runs Proxmox VE 8\.4\.1/);
    assert.ok(!pve.state.asked.some((a) => a.endsWith('/clone')), 'a clone was made on an unsupported cluster');
  } finally {
    await pve.close();
  }
});

test('the sweep removes a machine past its end, and leaves a VM somebody named like one but the fleet did not mark', { skip }, async () => {
  const certs = certificates();
  const pve = await standIn({ cert: certs.leaf });
  const made = NOW / 1000 - 3 * 3600;
  pve.state.vms.set(300, { vmid: 300, node: 'pve1', name: 'vm-aaaaaaaaaaaa', template: 0, tags: 'fleetwright-session', status: 'running', config: { description: markText({ for: OWNER, until: made + 3600, made }) } });
  pve.state.vms.set(301, { vmid: 301, node: 'pve1', name: 'vm-bbbbbbbbbbbb', template: 0, tags: 'fleetwright-session', status: 'stopped', config: { description: 'mine, leave it' } });
  pve.state.vms.set(302, { vmid: 302, node: 'pve1', name: 'vm-cccccccccccc', template: 0, tags: 'fleetwright-session', status: 'running', config: { description: markText({ for: OWNER, until: NOW / 1000 + 3600, made: NOW / 1000 - 60 }) } });
  try {
    const pools = new PvePools({ now: () => NOW, ...fast });
    pools.adopt(vaultWith(recordFor(pve.address, certs.ca)));
    await pools.refresh();
    assert.deepEqual([...pve.state.vms.keys()].sort(), [100, 301, 302]);
    // CLEANLY, so it says goodbye and is retired at once (#1532), not cut off.
    assert.ok(pve.state.asked.includes('POST /nodes/pve1/qemu/300/status/shutdown'));
    assert.ok(!pve.state.asked.includes('POST /nodes/pve1/qemu/300/status/stop'));
    assert.deepEqual(pools.report()[0].machines.map((/** @type {any} */ m) => m.name), ['vm-cccccccccccc']);
  } finally {
    await pve.close();
  }
});

test('the Claude login is handed once, sealed, to a running machine marked as the person’s, and to nothing else', { skip }, async () => {
  const certs = certificates();
  const pve = await standIn({ cert: certs.leaf });
  pve.state.vms.set(302, { vmid: 302, node: 'pve1', name: 'vm-cccccccccccc', template: 0, tags: 'fleetwright-session', status: 'running', config: { description: markText({ for: OWNER, until: NOW / 1000 + 3600, made: NOW / 1000 - 60 }) } });
  pve.state.vms.set(303, { vmid: 303, node: 'pve1', name: 'vm-dddddddddddd', template: 0, tags: 'fleetwright-session', status: 'running', config: { description: markText({ for: 'someone@else.com', until: NOW / 1000 + 3600, made: NOW / 1000 - 60 }) } });
  try {
    const pools = new PvePools({ now: () => NOW, ...fast });
    pools.adopt(vaultWith(recordFor(pve.address, certs.ca)));
    // The key a machine sends: a raw P-256 public key, as seal.js takes one.
    const pair = /** @type {CryptoKeyPair} */ (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']));
    const key = Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64url');
    const first = await pools.handLogin({ owner: OWNER, name: 'vm-cccccccccccc', key });
    assert.equal(first.ok, true, first.text);
    assert.ok(first.sealed && !JSON.stringify(first.sealed).includes('sk-ant-'));
    assert.equal((await pools.handLogin({ owner: OWNER, name: 'vm-cccccccccccc', key })).ok, false);
    const theirs = await pools.handLogin({ owner: OWNER, name: 'vm-dddddddddddd', key });
    assert.equal(theirs.ok, false);
    assert.equal(theirs.notHere, true);
  } finally {
    await pve.close();
  }
});

test('a machine is given longer from when it was made, refused past the cap, and ended with a clean shutdown', { skip }, async () => {
  const certs = certificates();
  const pve = await standIn({ cert: certs.leaf });
  const made = NOW / 1000 - 60;
  pve.state.vms.set(302, { vmid: 302, node: 'pve1', name: 'vm-cccccccccccc', template: 0, tags: 'fleetwright-session', status: 'running', config: { description: markText({ for: OWNER, until: made + 3600, made }) } });
  try {
    const pools = new PvePools({ now: () => NOW, ...fast });
    pools.adopt(vaultWith(recordFor(pve.address, certs.ca)));
    const hour = await pools.control({ owner: OWNER, name: 'vm-cccccccccccc', action: 'extend', minutes: 60 });
    assert.equal(hour.ok, true, hour.text);
    assert.equal(hour.until, (made + 7200) * 1000);
    const cap = await pools.control({ owner: OWNER, name: 'vm-cccccccccccc', action: 'extend', minutes: 400 });
    assert.equal(cap.ok, true, cap.text);
    assert.equal(cap.until, (made + 350 * 60) * 1000);
    const past = await pools.control({ owner: OWNER, name: 'vm-cccccccccccc', action: 'extend', minutes: 60 });
    assert.equal(past.ok, false);
    assert.match(past.text, /longest a machine can/);
    const end = await pools.control({ owner: OWNER, name: 'vm-cccccccccccc', action: 'stop' });
    assert.equal(end.ok, true, end.text);
    assert.ok(pve.state.asked.includes('POST /nodes/pve1/qemu/302/status/shutdown'));
    assert.ok(!pve.state.asked.includes('POST /nodes/pve1/qemu/302/status/stop'));
    // Ended now, as on Xen Orchestra: removed with its disk, not left for the next look.
    assert.ok(pve.state.asked.includes('DELETE /nodes/pve1/qemu/302'));
    assert.equal(pve.state.vms.has(302), false);
    assert.match(end.text, /removed with its disk/);
  } finally {
    await pve.close();
  }
});

test('a machine in a group gets a second interface at its own address, let through before the fence', { skip }, async () => {
  const certs = certificates();
  const pve = await standIn({ cert: certs.leaf });
  try {
    const pools = new PvePools({ now: () => NOW, ...fast });
    pools.adopt(vaultWith(recordFor(pve.address, certs.ca)));
    await pools.refresh();
    const [seen] = pools.report();
    const grp = seen.networks.find((/** @type {any} */ n) => n.group);
    assert.equal(grp?.name, 'fwgrp1');
    const r = await pools.make({ owner: OWNER, template: seen.images[0].id, ticket: TICKET, group: grp.id, coordinatorUrl: 'https://fleet.example.com' });
    assert.equal(r.ok, true, r.text);
    const vm = pve.state.vms.get(200);
    assert.match(vm.config.net1, /^virtio=02:01:23:45:67:89,bridge=fwgrp1,firewall=1$/);
    assert.match(vm.config.ipconfig1, /^ip=10\.200\.\d+\.\d+\/16$/);
    assert.deepEqual(pve.state.rules.map((/** @type {any} */ x) => [x.pos, x.type, x.iface ?? x.action]), [['0', 'in', 'net1'], ['1', 'out', 'net1'], ['2', 'group', PVE_FENCE_GROUP]]);
    const mark = markOf(vm.config.description);
    assert.equal(mark?.grp, 'fwgrp1');
    assert.equal(`ip=${mark?.gip}/16`, vm.config.ipconfig1);
  } finally {
    await pve.close();
  }
});

test('a closed lab machine is alone on its lab, asks only its gateway for names, and reaches only the fleet and Claude', { skip }, async () => {
  const certs = certificates();
  const pve = await standIn({ cert: certs.leaf });
  /** @type {string[]} */
  const asked = [];
  try {
    const pools = new PvePools({ now: () => NOW, ...fast, resolve: async (h) => (asked.push(h), h === 'fleet.example.com' ? ['203.0.113.7'] : ['198.51.100.9']) });
    pools.adopt(vaultWith(recordFor(pve.address, certs.ca)));
    await pools.refresh();
    const [seen] = pools.report();
    const closed = seen.networks.find((/** @type {any} */ n) => n.lab === 'closed');
    assert.equal(closed?.name, 'fwlab2');
    assert.equal(closed?.taken, false);
    const r = await pools.make({ owner: OWNER, template: seen.images[0].id, ticket: TICKET, lab: true, network: closed.id, coordinatorUrl: 'https://fleet.example.com' });
    assert.equal(r.ok, true, r.text);
    const vm = pve.state.vms.get(200);
    assert.match(vm.config.net0, /bridge=fwlab2/);
    assert.equal(vm.firewall.policy_out, 'DROP');
    assert.deepEqual(pve.state.rules.map((/** @type {any} */ x) => [x.type, x.proto ?? '', x.dport ?? '', x.dest ?? '']), [
      ['out', 'udp', '67:68', ''],
      ['out', 'udp', '53', '10.250.2.1'],
      ['out', 'tcp', '53', '10.250.2.1'],
      ['out', 'tcp', '443', '+guest/fwallow'],
    ]);
    assert.ok(!pve.state.rules.some((/** @type {any} */ x) => x.type === 'group'), 'a closed lab went behind the fence, which lets the internet through');
    assert.deepEqual(pve.state.ipsets[200].sort(), ['198.51.100.9', '203.0.113.7']);
    // Exactly the names a closed lab may reach: the coordinator and Claude's own.
    assert.deepEqual([...new Set(asked)].sort(), ['fleet.example.com', ...REQUIRED_HOSTS].sort());
    await pools.refresh();
    assert.equal(pools.report()[0].networks.find((/** @type {any} */ n) => n.name === 'fwlab2')?.taken, true);
    const again = await pools.make({ owner: OWNER, template: seen.images[0].id, ticket: `fwt_0123456789ac_${'d'.repeat(48)}`, lab: true, network: closed.id, coordinatorUrl: 'https://fleet.example.com' });
    assert.equal(again.ok, false);
    assert.match(again.text, /has a machine on it/);
  } finally {
    await pve.close();
  }
});

test('an open lab machine asks only its gateway for names and is fenced from everything private', { skip }, async () => {
  const certs = certificates();
  const pve = await standIn({ cert: certs.leaf });
  try {
    const pools = new PvePools({ now: () => NOW, ...fast });
    pools.adopt(vaultWith(recordFor(pve.address, certs.ca)));
    await pools.refresh();
    const [seen] = pools.report();
    const open = seen.networks.find((/** @type {any} */ n) => n.lab === 'open');
    const r = await pools.make({ owner: OWNER, template: seen.images[0].id, ticket: TICKET, lab: true, network: open.id, coordinatorUrl: 'https://fleet.example.com' });
    assert.equal(r.ok, true, r.text);
    assert.equal(pve.state.vms.get(200).firewall.policy_out, 'ACCEPT');
    assert.deepEqual(pve.state.rules.map((/** @type {any} */ x) => [x.type, x.action, x.dport ?? '', x.dest ?? '']), [
      ['out', 'ACCEPT', '53', '10.250.1.1'],
      ['out', 'ACCEPT', '53', '10.250.1.1'],
      ['out', 'DROP', '53', ''],
      ['out', 'DROP', '53', ''],
      ['group', PVE_FENCE_GROUP, '', ''],
    ]);
  } finally {
    await pve.close();
  }
});

test('a token that can do more than the fleet needs is reported, by path and privilege', () => {
  const wide = wideOf({
    '/pool/fleetwright': { 'VM.Allocate': 1, 'VM.Clone': 1 },
    '/': { 'Sys.Audit': 1, 'Permissions.Modify': 1, 'Sys.Modify': 1 },
    '/vms/104': { 'VM.Migrate': 1 },
  }, 'fleetwright');
  assert.deepEqual(wide, [{ path: '/', privs: ['Permissions.Modify', 'Sys.Modify'] }, { path: '/vms/104', privs: ['VM.Migrate'] }]);
});

test('Proxmox records go to the Proxmox driver and out of the hub’s bundle, and its images are made there', { skip }, async () => {
  const certs = certificates();
  const pve = await standIn({ cert: certs.leaf });
  try {
    const pools = new Pools({ pve: new PvePools({ now: () => NOW, ...fast }) });
    const stripped = pools.adopt(vaultWith(recordFor(pve.address, certs.ca)));
    assert.deepEqual(stripped[0].items.map((/** @type {any} */ i) => i.name), ['claude']);
    assert.equal(pools.xo.held.size, 0);
    assert.equal(pools.held.size, 1);
    await pools.refresh();
    const image = pools.report()[0].images[0];
    const r = await pools.make({ owner: OWNER, template: image.id, ticket: TICKET, coordinatorUrl: 'https://fleet.example.com' });
    assert.equal(r.ok, true, r.text);
  } finally {
    await pve.close();
  }
});

// THE SCRIPT HAS NO FLEETWRIGHT TO IMPORT FROM, so what it embeds is held to
// the code that relies on it: the snippets a clone boots with, every privilege
// the width check allows, and the pinned image.
test('the setup script embeds the snippets, privileges and image the driver expects', () => {
  const script = readFileSync(new URL('../install/fleetwright-pve-setup', import.meta.url), 'utf8');
  const heredoc = (/** @type {string} */ tag) => {
    const m = new RegExp(`<<'${tag}'[^\\n]*\\n([\\s\\S]*?)\\n${tag}\\n`).exec(script);
    assert.ok(m, `no ${tag} heredoc`);
    return `${m[1]}\n`;
  };
  assert.equal(heredoc('VENDOR'), pveVendorConfig());
  assert.equal(heredoc('BUILD'), pveBuildConfig());
  // THE ACCOUNT THE PACKAGE IS TOLD TO RUN AS IS MADE: without it the
  // installer will not run its own node, and the first real build failed in
  // cloud-init's final stage. Held to the user the debconf line names.
  const preseeded = /fleetwright\/user string (\S+)'/.exec(pveBuildConfig())?.[1];
  assert.ok(preseeded, 'the build no longer preseeds a run user');
  assert.match(pveBuildConfig(), new RegExp(`^users:\\n  - default\\n  - name: ${preseeded}\\n    shell: /bin/bash\\n    lock_passwd: true$`, 'm'));
  const privs = (/** @type {string} */ v) => /** @type {string} */ (new RegExp(`^${v}="([^"]+)"`, 'm').exec(script)?.[1]).split(' ');
  assert.deepEqual(privs('ROLE_PRIVS'), [...PVE_ROLE_PRIVS]);
  assert.deepEqual(privs('STORAGE_PRIVS'), [...PVE_STORAGE_PRIVS]);
  assert.deepEqual(privs('NET_PRIVS'), [...PVE_NET_PRIVS]);
  assert.deepEqual(privs('ROOT_PRIVS'), [...PVE_ROOT_PRIVS]);
  // Whole lines compared as text: a URL made into a pattern is a pattern of
  // whatever characters the URL happens to hold.
  const lines = script.split('\n');
  // EVERY IMAGE THE CATALOGUE HAS, pinned the same: the address and the
  // digest Xen Orchestra pools build from, and nothing the catalogue lacks.
  for (const i of Object.values(IMAGES)) {
    const sum = i.algorithm === 'sha512' ? i.sha512 : i.sha256;
    assert.ok(lines.includes(`    ${i.key}) OS="${i.os}" URL=${i.url} SUM=${i.algorithm}:${sum} ;;`), `the script pins ${i.os} differently`);
  }
  assert.equal(/^IMAGE_KEYS="([^"]+)"/m.exec(script)?.[1], Object.keys(IMAGES).join(' '));
  assert.equal(lines.filter((l) => /^ {4}[a-z0-9.-]+\) OS=/.test(l)).length, Object.keys(IMAGES).length);
  assert.equal(spawnSync('bash', ['-n', fileURLToPathSafe('../install/fleetwright-pve-setup')]).status, 0);
  // A CLOSED LAB'S NAMES are the sandbox's required hosts, as the edge router's are.
  assert.deepEqual(/^REQUIRED="([^"]+)"/m.exec(script)?.[1].split(' '), [...REQUIRED_HOSTS]);
  // NAMES PROXMOX TAKES, within its own limits: a security group's at most 18
  // characters, an SDN zone's and a VNet's at most 8 (fwgrp4, fwlab8 the
  // longest the options allow). The first real run stopped on a group name of
  // 19, which the stand-in above accepted, so the limits are held here.
  assert.ok(lines.includes(`FENCE=${PVE_FENCE_GROUP}`), 'the script makes another firewall group than the boxes put machines behind');
  assert.match(PVE_FENCE_GROUP, /^[A-Za-z][A-Za-z0-9_-]{1,17}$/);
  for (const zone of [PVE_GROUP_ZONE, PVE_LAB_ZONE]) assert.ok(`${zone}8`.length <= 8, `${zone} leaves no room for a VNet number`);
  assert.ok(PVE_ALLOW_SET.length <= 64);
});

test('a template says which system it is by its tag, and an unknown one is not taken for Debian', async () => {
  const { pveImageKeyOf } = await import('../src/fleet/host/pve-pools.js');
  assert.equal(pveImageKeyOf(['fleetwright-image']), 'debian-13');
  assert.equal(pveImageKeyOf(['fleetwright-image', 'fleetwright-os-ubuntu-24.04']), 'ubuntu-24.04');
  assert.equal(pveImageKeyOf(['fleetwright-image', 'fleetwright-os-ubuntu-26.04']), 'ubuntu-26.04');
  // C-5: a key this box's catalogue does not have is "could not tell".
  assert.equal(pveImageKeyOf(['fleetwright-image', 'fleetwright-os-rocky-10']), null);
  // Every key the script tags with is one this reads.
  for (const key of Object.keys(IMAGES)) assert.equal(pveImageKeyOf([`fleetwright-os-${key}`]), key);
});

/** @param {string} rel */
function fileURLToPathSafe(rel) {
  return new URL(rel, import.meta.url).pathname;
}

test('ids are UUIDs that tell two templates under one number apart', () => {
  const a = pveIdOf('pve.lan:8006', 'image', '100:1790000000');
  const b = pveIdOf('pve.lan:8006', 'image', '100:1790000001');
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.notEqual(a, b);
});

// THE LINE CROSSES THREE LANGUAGES: the script prints it, both phones read
// it, and the boxes read it again. The Swift and Kotlin compile only in CI,
// so what they read is held to the JavaScript here, as text: the prefix a
// line must start with, and the one command both phones show for the node.
test('both phones read the line the boxes read, and show the same command for the node', () => {
  const ios = readFileSync(new URL('../apps/ios/Fleetwright/AddProxmoxView.swift', import.meta.url), 'utf8');
  const android = readFileSync(new URL('../apps/android/app/src/main/java/network/thetech/fleetwright/ProxmoxSheet.kt', import.meta.url), 'utf8');
  assert.equal(/static let prefix = "([^"]+)"/.exec(ios)?.[1], CONNECTION_PREFIX);
  assert.equal(/const val PREFIX = "([^"]+)"/.exec(android)?.[1], CONNECTION_PREFIX);
  const url = (/static let scriptURL = "([^"]+)"/.exec(ios) ?? [])[1];
  assert.equal((/const val SCRIPT_URL = "([^"]+)"/.exec(android) ?? [])[1], url);
  assert.ok(url?.endsWith('/install/fleetwright-pve-setup'), 'the command fetches something other than the setup script');
  // The same command with the fleet's address after it, which closed labs need.
  const ran = (/** @type {string} */ s, /** @type {RegExp} */ re) =>
    (re.exec(s)?.[1] ?? '').replace(/\\\(scriptURL\)|\$SCRIPT_URL/, url ?? '').replace(/\\\(coordinator\)|\$coordinator/, 'https://fleet.example');
  const iosRan = ran(ios, /static func setupCommand\(coordinator: String\) -> String \{\s*"([^"]+)"/);
  assert.equal(iosRan, ran(android, /fun setupCommand\(coordinator: String\): String = "([^"]+)"/));
  assert.ok(iosRan.endsWith('--coordinator https://fleet.example'), iosRan);
  assert.equal(iosRan, pveSetup.setupCommand('https://fleet.example'));
});

// SETUP FROM THE PHONE runs the same commands on the node from either app,
// and the script takes what they pass it. Read as text, as above.
test('both phones start, follow and take the setup on the node with the same commands', () => {
  const ios = readFileSync(new URL('../apps/ios/Fleetwright/ProxmoxSSH.swift', import.meta.url), 'utf8');
  const android = readFileSync(new URL('../apps/android/app/src/main/java/network/thetech/fleetwright/ProxmoxSsh.kt', import.meta.url), 'utf8');
  const script = readFileSync(new URL('../install/fleetwright-pve-setup', import.meta.url), 'utf8');
  const constant = (/** @type {string} */ s, /** @type {string} */ name) => new RegExp(`(?:static let|const val) ${name} = "([^"]+)"`).exec(s)?.[1];
  assert.equal(constant(ios, 'unit'), constant(android, 'UNIT'));
  assert.equal(constant(ios, 'lineFile'), constant(android, 'LINE_FILE'));
  // The commands, with each language's interpolation written one way.
  const norm = (/** @type {string} */ s) => s
    .replace(/\\\((unit|lineFile|since|run)\)/g, (_, n) => `{${n}}`)
    .replace(/\$\{?(UNIT|LINE_FILE|since|run)\}?/g, (_, n) => `{${({ UNIT: 'unit', LINE_FILE: 'lineFile' })[n] ?? n}}`)
    .replace(/"\s*\+\s*"/g, '')
    .replace(/\\"/g, '"');
  const grab = (/** @type {string} */ s, /** @type {RegExp} */ re) => norm(re.exec(s)?.[1] ?? '');
  // To the end of the return statement, which either language may break
  // across lines with a `+`.
  assert.equal(
    grab(ios, /static func startCommand[\s\S]*?return ("[\s\S]*?")\n\s*\}/),
    grab(android, /fun startCommand[\s\S]*?return ("[\s\S]*?")\n\s*\}/),
  );
  assert.equal(
    grab(ios, /static func pollCommand[\s\S]*?\{\s*("[\s\S]*?")\n\s*\}/),
    grab(android, /fun pollCommand\(since: Long\): String =\s*("[\s\S]*?")\n\n/),
  );
  assert.equal(norm(constant(ios, 'takeLine') ?? ''), norm(constant(android, 'TAKE_LINE') ?? ''));
  // AND A MACHINE OF THE FLEET runs the same ones, for a phone that cannot
  // reach the node (pve-setup.js): the phones' text, filled in, is what it sends.
  const fill = (/** @type {string} */ t) => t.replace(/^"|"$/g, '')
    .replaceAll('{unit}', pveSetup.UNIT).replaceAll('{lineFile}', pveSetup.LINE_FILE).replaceAll('{since}', '1700000000')
    .replaceAll('{run}', `${pveSetup.setupCommand('https://fleet.example')} --line-file ${pveSetup.LINE_FILE}`);
  assert.equal(constant(ios, 'unit'), pveSetup.UNIT);
  assert.equal(constant(ios, 'lineFile'), pveSetup.LINE_FILE);
  assert.equal(fill(grab(ios, /static func startCommand[\s\S]*?return ("[\s\S]*?")\n\s*\}/)).replace(/^let run = .*?\n/, ''), pveSetup.startCommand('https://fleet.example'));
  assert.equal(fill(grab(ios, /static func pollCommand[\s\S]*?\{\s*("[\s\S]*?")\n\s*\}/)), pveSetup.pollCommand(1700000000));
  assert.equal(fill(norm(constant(ios, 'takeLine') ?? '')), pveSetup.TAKE_LINE);
  // What they pass the script is what it takes, and the lines it prints are
  // the ones they read.
  assert.match(script, /--line-file\) LINE_FILE=/);
  assert.match(script, /--coordinator\) COORDINATOR=/);
  assert.match(script, /step\(\) \{ printf 'fleetwright-step: %s\\n'/);
  assert.match(script, /fleetwright-error: %s/);
  for (const step of ['pool', 'user', 'token', 'fence', 'networks', 'image', 'line', 'done']) {
    assert.match(script, new RegExp(`^step ${step}$`, 'm'), `the script has no step ${step}`);
    assert.ok(ios.includes(`case "${step}":`) && android.includes(`"${step}" ->`), `a phone has no words for ${step}`);
  }
});

// THE ADDRESS ITS GUEST AGENT REPORTS, on the interface the fleet gave it.
// "No address yet" stayed for good on every Proxmox VE machine: the box never
// asked. A second interface on a group network is not the machine's own, and
// loopback and link-local are never an address to reach.
test('a machine’s address is its guest agent’s IPv4 on net0, and nothing else is', () => {
  const net0 = 'virtio=BC:24:11:00:00:07,bridge=vmbr0,firewall=1';
  const nic = (/** @type {string} */ mac, /** @type {string[]} */ ips) => ({ name: 'x', 'hardware-address': mac, 'ip-addresses': ips.map((ip) => ({ 'ip-address-type': ip.includes(':') ? 'ipv6' : 'ipv4', 'ip-address': ip, prefix: 24 })) });
  const answer = { result: [nic('00:00:00:00:00:00', ['127.0.0.1']), nic('bc:24:11:00:00:09', ['10.200.0.5']), nic('bc:24:11:00:00:07', ['fe80::1', '169.254.3.3', '10.69.10.57'])] };
  assert.equal(agentAddress(answer, net0), '10.69.10.57');
  // C-5: no agent, no such interface, or no address yet is cannot tell.
  assert.equal(agentAddress(null, net0), null);
  assert.equal(agentAddress({ result: [nic('bc:24:11:00:00:09', ['10.200.0.5'])] }, net0), null);
  assert.equal(agentAddress({ result: [nic('bc:24:11:00:00:07', ['fe80::1'])] }, net0), null);
  assert.equal(agentAddress(answer, 'bridge=vmbr0'), null);
});

// A CONSOLE FROM AWAY dials a node this box holds for THAT person, and no
// other address: a tunnel is never a way into the box's network. The phone
// opens TLS through it, held to the cluster's CA, and signs in with its own
// copy of the token; the box carries ciphertext.
test('a console from away reaches only a cluster this box holds for that person', async () => {
  const { Pools } = await import('../src/fleet/host/pools.js');
  const { XoPools } = await import('../src/fleet/host/xo-pools.js');
  const certs = certificates();
  const pools = new Pools({ xo: new XoPools({}), pve: new PvePools(fast) });
  pools.adopt(vaultWith(recordFor('10.69.10.10:8006', certs.ca)));
  assert.deepEqual(pools.consoleAddress(OWNER, '10.69.10.10:8006'), { host: '10.69.10.10', port: 8006 });
  assert.equal(pools.consoleAddress('sam@example.com', '10.69.10.10:8006'), null, 'another person’s console through this box');
  assert.equal(pools.consoleAddress(OWNER, '10.69.10.11:8006'), null, 'an address this box holds nothing at');
  assert.equal(pools.consoleAddress(OWNER, '10.69.10.10:22'), null, 'another port at the node');
});

// WHERE SSH FROM AWAY GOES: a running machine made for the person asking, at
// the address a look saw, port 22, and nothing for anybody else's machine,
// one not running or one with no address yet. A phone's own key is a second
// item beside the pasted list, and a machine takes both.
test('SSH from away reaches only the asker’s running machine, and a phone’s key joins the pasted ones', async () => {
  const { sshTarget, isSshKeysItem, SSH_PHONE_KEY_PREFIX } = await import('../src/fleet/host/xo-pools.js');
  const seen = new Map([[`${OWNER} pve.lan:8006`, { address: 'pve.lan:8006', owner: OWNER, machines: [
    { name: 'vm-aaaaaaaaaaaa', state: 'Running', ip: '10.69.10.57' },
    { name: 'vm-bbbbbbbbbbbb', state: 'Running', ip: '10.69.10.58' },
    { name: 'vm-cccccccccccc', state: 'Halted', ip: '10.69.10.59' },
    { name: 'vm-dddddddddddd', state: 'Running', ip: null },
  ] }]]);
  const owners = new Map([['pve.lan:8006 vm-aaaaaaaaaaaa', OWNER], ['pve.lan:8006 vm-bbbbbbbbbbbb', 'sam@example.com'], ['pve.lan:8006 vm-cccccccccccc', OWNER], ['pve.lan:8006 vm-dddddddddddd', OWNER]]);
  assert.deepEqual(sshTarget(seen, owners, OWNER, 'pve.lan:8006', 'vm-aaaaaaaaaaaa'), { host: '10.69.10.57', port: 22 });
  for (const name of ['vm-bbbbbbbbbbbb', 'vm-cccccccccccc', 'vm-dddddddddddd', 'vm-eeeeeeeeeeee']) assert.equal(sshTarget(seen, owners, OWNER, 'pve.lan:8006', name), null, name);
  assert.equal(sshTarget(seen, owners, OWNER, 'other.lan:8006', 'vm-aaaaaaaaaaaa'), null);
  assert.equal(isSshKeysItem('secret:SSH_AUTHORIZED_KEYS'), true);
  assert.equal(isSshKeysItem(`${SSH_PHONE_KEY_PREFIX}iphone-1a2b`), true);
  assert.equal(isSshKeysItem(`${SSH_PHONE_KEY_PREFIX}../x`), false);
  assert.equal(isSshKeysItem('secret:GITHUB_TOKEN'), false);
});


// THE CLUSTER'S OWN MACHINE, as the setup made it: outside the pool, which
// is the one thing the token cannot reach into, and tagged. One in the pool
// with the tag is anybody's who may tag the pool's machines.
test('the look says the cluster’s own machine, and the box that is it says so', { skip }, async () => {
  const certs = certificates();
  const pve = await standIn({ cert: certs.leaf });
  try {
    pve.state.vms.set(150, { vmid: 150, node: 'pve1', name: 'holder-0a0b0c', template: 0, tags: 'fleetwright-holder', status: 'running', pool: null, config: {} });
    pve.state.vms.set(151, { vmid: 151, node: 'pve1', name: 'planted', template: 0, tags: 'fleetwright-holder', status: 'running', config: {} });
    // BY ITS FLEET NAME, the one Machines lists it under, whichever name its
    // VM has: the bare one from before the convention, `fw-pve-` and the
    // fleet name since. A name somebody gave it is still the machine there.
    pve.state.vms.set(152, { vmid: 152, node: 'pve2', name: 'fw-pve-holder-0d0e0f', template: 0, tags: 'fleetwright-holder', status: 'stopped', pool: null, config: {} });
    pve.state.vms.set(153, { vmid: 153, node: 'pve2', name: 'my holder', template: 0, tags: 'fleetwright-holder', status: 'stopped', pool: null, config: {} });
    const pools = new PvePools({ now: () => NOW, ...fast });
    pools.adopt(vaultWith(recordFor(pve.address, certs.ca)));
    await pools.refresh();
    const [seen] = pools.report();
    assert.deepEqual(seen.holders.map((/** @type {any} */ h) => [h.name, h.running]), [['holder-0a0b0c', true], ['holder-0d0e0f', false], ['my holder', false]]);
    assert.equal(seen.holder, undefined, 'only the box that is the cluster’s own machine says it is');
    const it = new PvePools({ now: () => NOW, holderFor: pve.address, ...fast });
    it.adopt(vaultWith(recordFor(pve.address, certs.ca)));
    await it.refresh();
    assert.equal(it.report()[0].holder, true);
  } finally {
    await pve.close();
  }
});

// AND BEFORE IT HAS LOOKED, AND WHILE THE CLUSTER DOES NOT ANSWER, as Xen
// Orchestra's own machine says it (test/xo-holder.test.js). Only a look that
// answered said it, so a holder cut off from its cluster stopped naming the
// cluster it holds, and the owner's Machines list could not say which
// hypervisor that machine was for.
test('the cluster’s own machine says so before its first look and while its cluster does not answer', async () => {
  const record = { ...recordFor('10.69.10.10:8006', null), trust: 'public' };
  const down = () => ({ get: async () => { throw new Error('connect ECONNREFUSED 10.69.10.10:8006'); } });
  const it = new PvePools({ now: () => NOW, holderFor: record.address, api: /** @type {any} */ (down), ...fast });
  it.adopt(vaultWith(record));
  assert.equal(it.report()[0].holder, true, 'before its first look');
  await it.refresh();
  const [seen] = it.report();
  assert.equal(seen.reachable, false);
  assert.equal(seen.holder, true, 'while the cluster does not answer');
  const laptop = new PvePools({ now: () => NOW, api: /** @type {any} */ (down), ...fast });
  laptop.adopt(vaultWith(record));
  await laptop.refresh();
  assert.equal(laptop.report()[0].holder, undefined, 'a box that is not it never says so');
});

// BEHIND THE EDGE ROUTER, while one is up (docs/proxmox.md, "The edge
// router"): a machine made on the default network goes on the router's LAN,
// whose rules hold it to the internet, so it is made there even with the
// datacenter's firewall off.
test('a machine goes behind the edge router while one is up, and the look says it is there', { skip }, async () => {
  const certs = certificates();
  const pve = await standIn({ cert: certs.leaf, firewall: false });
  try {
    pve.state.perms['/sdn/zones/fwedge/fwedge'] = { 'SDN.Use': 1, 'SDN.Audit': 1 };
    pve.state.vnets.push({ vnet: 'fwedge', zone: 'fwedge', alias: 'fleetwright-edge-uplink' });
    pve.state.vms.set(160, { vmid: 160, node: 'pve1', name: 'fleetwright-edge', template: 0, tags: 'fleetwright-edge;fleetwright-edge-blocks', status: 'running', pool: null, config: {} });
    const pools = new PvePools({ now: () => NOW, ...fast });
    pools.adopt(vaultWith(recordFor(pve.address, certs.ca)));
    await pools.refresh();
    const [seen] = pools.report();
    assert.deepEqual(seen.edges.map((/** @type {any} */ e) => [e.name, e.running, e.blocks]), [['fleetwright-edge', true, true]]);
    assert.equal(seen.networks.find((/** @type {any} */ n) => n.name === 'fwedge')?.edge, true);
    const r = await pools.make({ owner: OWNER, template: seen.images[0].id, ticket: TICKET, minutes: 90, coordinatorUrl: 'https://fleet.example.com' });
    assert.equal(r.ok, true, r.text);
    assert.match(r.text, /behind the edge router/);
    assert.match(pve.state.vms.get(200).config.net0, /bridge=fwedge/);
    assert.match(pve.state.vms.get(200).config.net0, /firewall=1/, 'still behind the cluster’s firewall too');
    // A ROUTER THAT IS OFF is no way out: the machine is not put behind it.
    pve.state.vms.get(160).status = 'stopped';
    await pools.refresh();
    const off = await pools.make({ owner: OWNER, template: pools.report()[0].images[0].id, ticket: `fwt_0123456789ac_${'c'.repeat(48)}`, minutes: 90, coordinatorUrl: 'https://fleet.example.com' });
    assert.equal(off.ok, false, 'with the firewall off and no router up, nothing is made by default');
  } finally {
    await pve.close();
  }
});

test('a resize the node will not start goes back to the old size, and a machine that will not start at all is kept, not swept', { skip }, async () => {
  const certs = certificates();
  const pve = await standIn({ cert: certs.leaf });
  const made = NOW / 1000 - 600;
  pve.state.vms.set(302, { vmid: 302, node: 'pve1', name: 'vm-cccccccccccc', template: 0, tags: 'fleetwright-session', status: 'running', config: { cores: 2, sockets: 1, memory: 4096, description: markText({ for: OWNER, until: made + 3600, made }) } });
  try {
    const pools = new PvePools({ now: () => NOW, ...fast });
    pools.adopt(vaultWith(recordFor(pve.address, certs.ca)));
    const vm = () => pve.state.vms.get(302);

    // More memory than the node has free: refused, and back at 4 GiB, running.
    pve.state.startRefuses = (/** @type {any} */ v) => (Number(v.config.memory) > 32768 ? 'not enough memory' : null);
    const big = await pools.control({ owner: OWNER, name: 'vm-cccccccccccc', action: 'resize', cpus: 8, memory: 64 });
    assert.equal(big.ok, false);
    assert.match(big.text, /restarted at its old size/);
    assert.equal(vm().status, 'running');
    assert.equal(Number(vm().config.memory), 4096);
    assert.equal(Number(vm().config.cores), 2);
    assert.equal(markOf(vm().config.description)?.busy, null);

    // One value alone is a resize too, and the other is left as it was.
    pve.state.startRefuses = null;
    const cpus = await pools.control({ owner: OWNER, name: 'vm-cccccccccccc', action: 'resize', cpus: 4 });
    assert.equal(cpus.ok, true, cpus.text);
    assert.equal(Number(vm().config.cores), 4);
    assert.equal(Number(vm().config.memory), 4096);

    // Will not start at any size: stopped, still busy, and the next look leaves it.
    pve.state.startRefuses = () => 'the node is out of memory';
    const stuck = await pools.control({ owner: OWNER, name: 'vm-cccccccccccc', action: 'resize', memory: 8 });
    assert.equal(stuck.ok, false);
    assert.match(stuck.text, /It was not removed/);
    assert.equal(vm().status, 'stopped');
    assert.ok(markOf(vm().config.description)?.busy);
    await pools.refresh();
    assert.equal(pve.state.vms.has(302), true, 'the sweep took a machine stopped by a resize');
  } finally {
    await pve.close();
  }
});

// A LASTING MACHINE (protocol 32, docs/hypervisors.md "A lasting machine").

const JOIN_TOKEN = `fwj_${'a'.repeat(12)}_${'b'.repeat(48)}`;

/**
 * A cluster whose setup measured nested virtualization at `pve1` as `on`, or
 * did not measure it, with a 16 GiB boot disk on the template, held for OWNER.
 *
 * @param {{ nested?: boolean|null, perms?: any, firewall?: boolean }} [opts]
 */
async function lastingCluster({ nested = true, perms = null, firewall = true } = {}) {
  const certs = certificates();
  const pve = await standIn({ cert: certs.leaf, perms, firewall });
  Object.assign(pve.state.vms.get(100).config, { boot: 'order=scsi0', scsi0: 'local-lvm:base-100-disk-0,discard=on,size=16G' });
  const record = { ...recordFor(pve.address, certs.ca), ...(nested === null ? {} : { nested: { node: 'pve1', on: nested, vendor: 'intel' } }) };
  const pools = new PvePools({ now: () => NOW, ...fast });
  pools.adopt(vaultWith(record));
  await pools.refresh();
  const image = pools.report()[0].images[0];
  /** @param {Record<string, unknown>} [over] */
  const make = (over = {}) => pools.makeLasting({ owner: OWNER, name: 'lab-box', template: image.id, token: JOIN_TOKEN, cpus: 4, memory: 8, coordinatorUrl: 'https://fleet.example.com/x', ...over });
  return { pve, pools, image, make };
}

test('nested virtualization is measured at setup, carried in the line, and said per image; not measured is not checked, never off', () => {
  const line = (/** @type {any} */ r) => CONNECTION_PREFIX + Buffer.from(JSON.stringify(r)).toString('base64url');
  const base = recordFor('10.69.10.10:8006', '-----BEGIN CERTIFICATE-----\n' + 'A'.repeat(120) + '\n-----END CERTIFICATE-----\n');
  assert.deepEqual(parseConnection(line({ ...base, nested: { node: 'pve1', on: true, vendor: 'intel' } }))?.nested, { node: 'pve1', on: true, vendor: 'intel' });
  assert.equal(parseConnection(line({ ...base, nested: { node: 'pve1', on: 'yes' } }))?.nested, undefined, 'a measurement not in its shape is none');
  const record = /** @type {any} */ (parseConnection(line({ ...base, nested: { node: 'pve1', on: false, vendor: 'amd' } })));
  assert.deepEqual(nestedOfImage(record, { node: 'pve1' }), { nested: 'no', nestedWhy: 'node_off', nestedNode: 'pve1', nestedVendor: 'amd' });
  assert.deepEqual(nestedOfImage(record, { node: 'pve2' }), { nested: null, nestedWhy: null, nestedNode: 'pve2', nestedVendor: null }, 'measured on another node is cannot tell');
  assert.equal(nestedOfImage(/** @type {any} */ (parseConnection(line(base))), { node: 'pve1' }).nestedWhy, 'not_checked');
  assert.deepEqual(bootDiskOf({ boot: 'order=scsi0;ide2', scsi0: 'local-lvm:vm-200-disk-0,size=16G', ide2: 'local:cloudinit,media=cdrom' }), { key: 'scsi0', gib: 16 });
  assert.deepEqual(bootDiskOf({ virtio0: 'local:vm-1-disk-0,size=10240M' }), { key: 'virtio0', gib: 10 });
  assert.equal(bootDiskOf({ ide2: 'local:cloudinit,media=cdrom' }), null);
});

test('a lasting machine is a full clone with the node’s own CPU, started at boot, marked with no end, and joined with a token and no ticket', { skip }, async () => {
  const { pve, pools, image, make } = await lastingCluster();
  try {
    assert.deepEqual([image.nested, image.nestedNode, image.disk], ['yes', 'pve1', 16]);
    assert.equal(pools.report()[0].diskResize, true);
    const r = await make({ disk: 64 });
    assert.equal(r.ok, true, r.text);
    assert.equal(r.text, `Making lab-box on ${pve.address}, behind the cluster’s firewall… It joins the fleet in about ten minutes; approve it under Machines to run your sessions there.`);
    const vm = pve.state.vms.get(200);
    assert.equal(vm.name, 'fw-pve-lab-box');
    assert.equal(vm.cloned.full, '1', 'a full clone, so the image can be built again under it');
    assert.equal(vm.tags, 'fleetwright-lasting');
    assert.deepEqual([vm.config.cpu, vm.config.cores, vm.config.memory, vm.config.onboot], ['host', '4', '8192', '1']);
    assert.equal(vm.config.resized, 'scsi0 64G');
    assert.equal(vm.status, 'running');
    assert.deepEqual(pve.state.rules, [{ vmid: 200, type: 'group', action: PVE_FENCE_GROUP, pos: '0', enable: '1' }]);
    const join = JSON.parse(Buffer.from(/serial=([^,]+)/.exec(vm.config.smbios1)?.[1] ?? '', 'base64').toString('utf8'));
    assert.deepEqual(join, { v: 1, coordinator: 'https://fleet.example.com', token: JOIN_TOKEN, hostId: 'lab-box', lasting: 1 });
    assert.ok(vm.config.smbios1.length <= 500, 'it fits in the SMBIOS');
    const mark = lastingOf(vm.config.description);
    assert.deepEqual(mark, { for: OWNER, host: 'lab-box', made: NOW / 1000, from: image.id, on: 'vmbr0', behind: 'fence' });
    assert.equal(markOf(vm.config.description), null, 'never read as a temporary machine’s mark');
    // The same name again is refused before anything is cloned.
    const asked = pve.state.asked.length;
    assert.match((await make()).text, /already has a machine called fw-pve-lab-box/);
    assert.ok(!pve.state.asked.slice(asked).some((a) => a.endsWith('/clone')));
  } finally {
    await pve.close();
  }
});

test('nothing is cloned where nested virtualization was measured off, or never measured, or the disk cannot be made larger', { skip }, async () => {
  for (const [nested, words] of /** @type {Array<[boolean|null, RegExp]>} */ ([
    [false, /^pve1 had nested virtualization off when this cluster was last set up, so a machine there couldn’t run microVMs\. Nothing was made\.$/],
    [null, /^This cluster was set up before Fleetwright checked for nested virtualization\. Set it up again from its page/],
  ])) {
    const { pve, make } = await lastingCluster({ nested });
    try {
      const r = await make();
      assert.equal(r.ok, false);
      assert.match(r.text, words);
      assert.ok(!pve.state.asked.some((a) => a.endsWith('/clone')), 'nothing cloned');
    } finally {
      await pve.close();
    }
  }
  // A token set up before VM.Config.Disk: the image's own size, and no larger.
  const perms = { '/pool/fleetwright': Object.fromEntries(PVE_ROLE_PRIVS.filter((p) => p !== 'VM.Config.Disk').map((p) => [p, 1])), '/': { 'Sys.Audit': 1 } };
  const { pve, pools, make } = await lastingCluster({ perms });
  try {
    assert.equal(pools.report()[0].diskResize, false);
    assert.match((await make({ disk: 64 })).text, /cannot make a disk larger.*Set the cluster up again from its page/);
    assert.match((await make({ disk: 8 })).text, /The image’s disk is 16 GB/);
    assert.ok(!pve.state.asked.some((a) => a.endsWith('/clone')));
    assert.equal((await make({ disk: 16 })).ok, true, 'the image’s own size needs no resize');
    assert.equal(pve.state.vms.get(200).config.resized, undefined);
  } finally {
    await pve.close();
  }
});

test('the sweep never takes a lasting machine; the look lists it and takes its spent join out after an hour; Remove deletes it', { skip }, async () => {
  const certs = certificates();
  const pve = await standIn({ cert: certs.leaf });
  const made = NOW / 1000 - 3 * 3600;
  const serial = 'uuid=12345678-1234-1234-1234-123456789abc,base64=1,serial=eyJ0b2tlbiI6ImZ3al8uLi4ifQ==';
  pve.state.vms.set(310, { vmid: 310, node: 'pve1', name: 'fw-pve-lab-box', template: 0, tags: 'fleetwright-lasting', status: 'stopped', config: { cores: 4, memory: 8192, boot: 'order=scsi0', scsi0: 'local-lvm:vm-310-disk-0,size=64G', smbios1: serial, net0: 'virtio=BC:24:11:00:00:09,bridge=vmbr0,firewall=1', description: lastingMarkText({ for: OWNER, host: 'lab-box', made, on: 'vmbr0', behind: 'fence' }) } });
  pve.state.vms.set(311, { vmid: 311, node: 'pve1', name: 'fw-pve-sams-box', template: 0, tags: 'fleetwright-lasting', status: 'running', config: { description: lastingMarkText({ for: 'sam@example.com', host: 'sams-box', made }) } });
  try {
    const pools = new PvePools({ now: () => NOW, ...fast });
    pools.adopt(vaultWith(recordFor(pve.address, certs.ca)));
    await pools.refresh();
    assert.ok(pve.state.vms.has(310), 'stopped and three hours old, and never swept');
    const [seen] = pools.report();
    assert.deepEqual(seen.lasting, [{ name: 'lab-box', state: 'Halted', cpus: 4, memory: 8 * 1024 ** 3, disk: 64 * 1024 ** 3, network: 'vmbr0', behind: 'fence', node: 'pve1', vmid: 310, madeAt: made * 1000 }], 'only the person’s own');
    assert.equal(pve.state.vms.get(310).config.smbios1, 'uuid=12345678-1234-1234-1234-123456789abc', 'the spent join is gone, its uuid kept');
    assert.equal((await pools.removeLasting({ owner: OWNER, name: 'sams-box' })).notHere, true, 'somebody else’s is not there for you');
    const r = await pools.removeLasting({ owner: OWNER, name: 'lab-box' });
    assert.equal(r.ok, true, r.text);
    assert.equal(pve.state.vms.has(310), false);
    assert.ok(pve.state.vms.has(311));
  } finally {
    await pve.close();
  }
});
