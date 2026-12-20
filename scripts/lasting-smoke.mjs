#!/usr/bin/env node
// A lasting machine's first boot, for real (protocol 32, docs/hypervisors.md
// "A lasting machine"): the real coordinator, the real join token, the real
// first-boot lines, the real join script and the real installer, in a machine
// prepared the way a machine image is. No hypervisor, and nothing stubbed
// between the token and the machine's row under Machines.
//
// WHY THIS EXISTS. A lasting machine joins by running the installer as root
// with nobody there: `fleetwright-vm-join` reads the join file its first boot
// was handed and runs `install.sh --wizard </dev/null` with the token in its
// environment. test/lasting-host.test.js runs that script with a stand-in for
// the installer, and scripts/container-smoke.sh runs the installer's
// join_with_token cut out of it. Nothing ran the whole of it, on a machine
// that had never joined, against a coordinator that could say no. Its owner
// finds out on a hypervisor, an hour into a token, from a phone that says
// Didn't join.
//
// WHAT IS REAL, AND WHAT STANDS IN.
//
//   real      the coordinator: worker/Containerfile, in workerd, as
//             scripts/container-smoke.sh starts it, with a first admin signed
//             in through a stub issuer
//   real      the join token: minted by the coordinator's own `lasting` verb,
//             for the name, an hour long, marked with where the machine is
//             made, and sent to the box in `token`
//   stand-in  the box that manages the hypervisor: a socket of this script's
//             that reports one Proxmox VE cluster of the admin's and answers
//             the verb. It checks no signature (the real one's check is
//             test/lasting-host.test.js) and makes no VM
//   stand-in  the hypervisor and cloud-init: this script writes the join file
//             where the first boot puts it, from the cloud-config the box's
//             own code writes (xo-pools.js lastingCloudConfig), and runs that
//             cloud-config's runcmd as cloud-init's last stage would: a
//             script `sh` runs, in a unit of systemd's, with no terminal and
//             no HOME
//   stand-in  the fleet's apt repository: a directory in the machine holding
//             a newer build of the package, named by the apt line every image
//             carries. Its signature is not asked; the real one's is apt's
//   real      the machine: Debian 13 under systemd, with the package a
//             machine image installs, installed as an image installs it
//             (vm-image.js: FLEETWRIGHT_NO_SANDBOX=1 FLEETWRIGHT_BUILD_IMAGE=0,
//             no recommends, so no podman), the services disabled, the key
//             and the machine id gone, then booted again as a clone is. And
//             made an image from BEFORE lasting machines: its join script is
//             the one from the commit before them, read out of this
//             repository's history
//   real      everything the first boot runs: LASTING_RUNCMD, apt taking the
//             newer build, root's copy of fleetwright-vm-join, root's copy of
//             install.sh, apt installing podman, the session image's pull,
//             systemd starting both services
//
// WHAT IT ASKS, in the order a person would on hardware:
//
//   1. the old image, on a cluster whose owner said its machines may not
//      update themselves: its join script fails `--can lasting` and is never
//      run into the join. The console says why, the token is dropped
//      unspent, nothing powers the machine off
//   2. the same old image, allowed to update itself: its first boot takes the
//      newer build from apt, and with it a join script that can; it ends 0
//      and says its lasting line
//   3. the coordinator lists the machine as enrolled under its name, made on
//      that cluster, and the cluster's page says it joined
//   4. the token is spent, and is on no disk, in no log and in no running
//      process's environment on the machine
//   5. the machine has its name
//   6. sandboxed sessions are on, podman is there, and the service user can
//      run a container of the session image with it, rootless
//   7. both services are active and enabled, and the coordinator hears it
//   8. no shutdown is scheduled and the sidecar holds no temporary join
//   9. /dev/kvm: where the machine has one, the service user could not open
//      it before and is in `kvm` after, and the machine's health says
//      microVMs are available; where it has none, unavailable with why
//  10. what its owner chose it may do from chat is what was applied
//  11. restarted, it comes back by itself and is let in again by its key
//  12. the same token, spent again by another key, is refused, and the
//      machine it admitted is taken out of the fleet (docs/security.md,
//      SEC-CRED-5): last, because it ends the machine's membership
//
// THE SESSION IMAGE IS PULLED, as the installer pulls it: about 300 MB from
// ghcr.io, anonymously, into the service user's own store. Not loaded from a
// file beforehand, because whether that pull works for a rootless user on a
// machine that had no podman a minute earlier is half of what is asked. A run
// with no route to ghcr.io fails at 6, and says the installer's own words.
//
// A CONTAINER IS NOT A VIRTUAL MACHINE, and where that changes an answer the
// difference is made up here and said, never asserted around:
//
//   - the coordinator is https, as every fleet's is and as the join script
//     demands, behind a certificate this run signs. Node keeps its own list
//     of authorities, so the machine is told to trust the run's
//     (NODE_EXTRA_CA_CERTS, for every service, and kept through sudo). A
//     real fleet's certificate is one Node already trusts.
//   - /home is a volume. A container's root is an overlay, rootless podman
//     cannot stack its own on that, and the image store is in the service
//     user's home. A VM's disk is ext4.
//   - /etc/hostname is a file of the machine's. The engine mounts its own
//     over it, which systemd cannot replace, so `hostnamectl` fails where on
//     a VM it writes the name for the next boot.
//   - /dev/kvm is taken away while the image is made and made again for the
//     clone as root:kvm 0660, which is udev's rule on a VM
//     (50-udev-default.rules). Taken away, because the installer gives the
//     service user /dev/kvm on every install where there is one, the image's
//     included, and an image is built where there may be none (a pool's
//     build VM has no nested virtualization; a Proxmox VE one has its node's
//     CPU and may). Built with none, the clone's first boot is the only
//     thing that can have done it. Made again, because udev does not run in
//     a container and the node the engine hands in carries the runner's
//     group number. Both are the machine's own node, in its own /dev: the
//     runner's is read before and after, and has to be as it was.
//   - /dev/ttyS0 is a file, so what the first boot says on the serial console
//     can be read. The box that made a real one reads its console.
//   - the engine's own proxy settings are kept out of the machine.
//
// WHAT IT CANNOT SHOW, which is what a hypervisor is still for: a clone made
// and started (Proxmox VE, Xen Orchestra), the join reaching the guest
// (SMBIOS serial, the cloud-init drive) and cloud-init reading it, the
// drive wiped or said as not (test/lasting-host.test.js runs that against
// stand-ins; here there is no drive, and one a container could be handed
// would be a loop device of the runner's own kernel), nested virtualization
// passed through, the fence or the edge router letting the machine reach the
// fleet, and the fleet's signed apt repository.
//
// AND 4 IS ASKED OF A MACHINE cloud-init DID NOT BOOT. "In no file" is true of
// what the join script and the installer leave. On Xen Orchestra the token
// arrives in cloud-init's user-data, and cloud-init keeps its own copy of
// that on the machine's disk, for root (/var/lib/cloud/instances/<id>/
// user-data.txt, cloud-config.txt, obj.pkl), which nothing here removes and
// this run has none of (docs/hypervisors.md, "How a clone joins").
//
// Run from the repository root, with its history (the old join script is
// read from it), as an account that may start privileged containers (root
// with podman, or anybody in docker's group), with the root dependencies
// installed and the package built twice:
//
//   npm ci
//   RELEASE_OUT_DIR=/tmp/a RELEASE_VERSION=main-1 node tools/build-host-package.mjs
//   RELEASE_OUT_DIR=/tmp/a node tools/build-host-deb.mjs --arch amd64
//   RELEASE_OUT_DIR=/tmp/b RELEASE_VERSION=main-2 node tools/build-host-package.mjs
//   RELEASE_OUT_DIR=/tmp/b node tools/build-host-deb.mjs --arch amd64
//   node scripts/lasting-smoke.mjs --deb /tmp/a/deb/fleetwright_*.deb --newer-deb /tmp/b/deb/fleetwright_*.deb
//
//   --deb FILE                 the package the machine image was made from
//   --newer-deb FILE           a newer build of it, which apt has by the
//                              time a clone boots
//   --coordinator-image TAG    a coordinator image already built, instead of
//                              building worker/Containerfile
//   --ca FILE                  more authorities for the machine to trust. Only
//                              where this machine's outbound TLS is re-signed
//                              by a proxy of its own (a sandbox, not a runner)
//   --keep                     leave everything running, to look at
//
// CONTAINER_ENGINE names docker or podman (docker first, as container-smoke).
// CONTAINER_BUILD_ARGS is appended to the coordinator's build, as there.
// SMOKE_BIND and SMOKE_PORT pick where the coordinator is published.
//
// Prints one line for each thing asked, and exits 1 on any FAIL. Everything it
// makes (containers, volumes, the images it built, a directory) is removed at
// the end.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { KVM_PROBE } from '../src/core/kvm.js';
import { enrol, loadOrCreateKey, proveIdentity } from '../src/fleet/host/identity.js';
import { WebSocketTransport } from '../src/fleet/host/transports/websocket.js';
import { LASTING_RUNCMD } from '../src/fleet/host/vm-image.js';
import { lastingCloudConfig } from '../src/fleet/host/xo-pools.js';
import { PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';

const argv = process.argv.slice(2);
const flag = (/** @type {string} */ name) => (argv.indexOf(name) >= 0 ? argv[argv.indexOf(name) + 1] ?? '' : '');
const DEB = flag('--deb');
const NEWER_DEB = flag('--newer-deb');
const GIVEN_COORDINATOR = flag('--coordinator-image');
const EXTRA_CA = flag('--ca');
const KEEP = argv.includes('--keep');

const stop = (/** @type {string} */ why) => {
  console.error(`lasting-smoke: ${why}`);
  process.exit(2);
};
const on = (/** @type {string} */ cmd) => spawnSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }).status === 0;
const ENGINE = process.env.CONTAINER_ENGINE || (on('docker') ? 'docker' : on('podman') ? 'podman' : '');
if (!ENGINE) stop('neither docker nor podman is on PATH, so there is nothing to run the coordinator or the machine with');
if (!DEB || !existsSync(DEB)) stop('name the package a machine image installs: --deb dist/deb/fleetwright_<version>_<arch>.deb (tools/build-host-deb.mjs builds it)');
if (!NEWER_DEB || !existsSync(NEWER_DEB)) stop('name a newer build of the package, which the first boot takes from apt before it joins: --newer-deb FILE (the same tree built again as RELEASE_VERSION=main-2)');
if (EXTRA_CA && !existsSync(EXTRA_CA)) stop(`no CA bundle at ${EXTRA_CA}`);
if (!existsSync('worker/Containerfile')) stop('run this from the repository root: worker/Containerfile is not here');
if (!existsSync('node_modules/jose')) stop('node_modules/jose is missing: run npm ci first, the box’s identity code imports it');
if (!on('openssl')) stop('openssl is not on PATH, and the coordinator’s certificate is made with it');

/** Nobody's names (RFC 6761). */
const FLEET_NAME = 'fleet.lasting-smoke.test';
const ORIGIN = `https://${FLEET_NAME}`;
const FIRST_ADMIN = 'admin@lasting-smoke.test';
const AUDIENCE = 'fleetwright-lasting-smoke';
/** The box that manages the cluster, the machine that joins, and the one whose image is too old to. */
const BOX = 'smoke-pve-box';
const MACHINE_NAME = 'smoke-lasting';
const OLD_NAME = 'smoke-too-old';
/** The cluster the machines are made on, as the box reports it and the token is marked with it. */
const CLUSTER = Object.freeze({ kind: 'proxmox', address: 'pve.lasting-smoke.test:8006' });
const IMAGE_ID = '11111111-2222-8333-8444-555555555555';
/** What its owner chose the cluster's machines may do from chat, which rides in the join. */
const GRANTS = Object.freeze({ upgrades: true, reboot: false });
/** The session image a box pulls, unless it was told another (install.sh, "Fetching the sandbox image"). */
const SESSION_IMAGE = 'ghcr.io/thetechnetwork/fleetwright-session:latest';
/**
 * The last commit whose join script knows nothing of lasting machines: the
 * one before "Lasting machine (2/5)". Its `fleetwright-vm-join` is what an
 * image built before protocol 32 carries.
 */
const BEFORE_LASTING = '41c7fe80b4a7e6b4cb1199234fd81e6a3341d948';

const BIND = process.env.SMOKE_BIND || '127.0.0.1';
const PORT = process.env.SMOKE_PORT || '18797';
const PUBLISHED = `http://${BIND}:${PORT}`;
const ISSUER = 'http://127.0.0.1:18788';
const RUN_ID = `${process.pid}-${Math.floor(Date.now() / 1000)}`;
const COORDINATOR = `fleetwright-lasting-coordinator-${RUN_ID}`;
const ISSUER_CTR = `${COORDINATOR}-issuer`;
const TLS_CTR = `${COORDINATOR}-tls`;
const MACHINE = `fleetwright-lasting-machine-${RUN_ID}`;
const HOME_VOLUME = `fleetwright-lasting-home-${RUN_ID}`;
const STATE_VOLUME = `fleetwright-lasting-state-${RUN_ID}`;
const COORDINATOR_IMAGE = GIVEN_COORDINATOR || `fleetwright-coordinator:lasting-smoke-${RUN_ID}`;
const MACHINE_IMAGE = `fleetwright-lasting-machine:${RUN_ID}`;
const WORK = mkdtempSync(path.join(os.tmpdir(), 'lasting-smoke-'));

// ── Saying what happened ─────────────────────────────────────────────────────

/** @type {Array<{ ok: boolean, label: string, detail: string }>} */
const lines = [];
/** One thing asked, and what was found. @param {unknown} ok @param {string} label @param {string} [detail] */
function line(ok, label, detail = '') {
  lines.push({ ok: Boolean(ok), label, detail });
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`);
  return Boolean(ok);
}
/** The same, for a thing the rest cannot go on without. @param {unknown} ok @param {string} label @param {string} [detail] */
function must(ok, label, detail = '') {
  if (!line(ok, label, detail)) throw new Error(`stopped at: ${label}`);
}
const step = (/** @type {string} */ what) => console.log(`\n${what}`);
const tail = (/** @type {unknown} */ text, n = 12) => String(text ?? '').trim().split('\n').slice(-n).join('\n');

// ── The engine ───────────────────────────────────────────────────────────────

/** @param {string[]} args @param {{ timeout?: number, input?: string }} [opts] */
function eng(args, { timeout = 120_000, input } = {}) {
  const r = spawnSync(ENGINE, args, { encoding: 'utf8', timeout, input, maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}
/** The same, or the run stops with what the engine said. @param {string[]} args @param {{ timeout?: number, input?: string }} [opts] */
function engOk(args, opts) {
  const r = eng(args, opts);
  if (r.status !== 0) throw new Error(`${ENGINE} ${args.slice(0, 4).join(' ')} failed (${r.status}):\n${tail(r.stderr || r.stdout, 30)}`);
  return r.stdout;
}
/**
 * The same for what takes minutes (a build, apt, the first boot), without
 * holding this process still: the stand-in box's socket is answered from
 * here, and a heartbeat nobody answers is a box the coordinator drops.
 *
 * @param {string[]} args @param {{ timeout?: number }} [opts]
 * @returns {Promise<{ status: number, stdout: string, stderr: string }>}
 */
function engLong(args, { timeout = 30 * 60_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(ENGINE, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.on('error', (e) => { clearTimeout(timer); resolve({ status: 1, stdout, stderr: `${stderr}${e.message}` }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ status: code ?? 1, stdout, stderr }); });
  });
}
/** The same, or the run stops with what the engine said. @param {string[]} args @param {{ timeout?: number }} [opts] */
async function engLongOk(args, opts) {
  const r = await engLong(args, opts);
  if (r.status !== 0) throw new Error(`${ENGINE} ${args.slice(0, 4).join(' ')} failed (${r.status}):\n${tail(r.stderr || r.stdout, 30)}`);
  return r.stdout;
}
/** A script in the machine, as root. @param {string} script @param {{ timeout?: number }} [opts] */
const inMachine = (script, { timeout = 120_000 } = {}) => eng(['exec', MACHINE, 'bash', '-c', script], { timeout });
/** Its output, trimmed; the run stops when it fails. @param {string} script @param {{ timeout?: number }} [opts] */
function machineSays(script, opts) {
  const r = inMachine(script, opts);
  if (r.status !== 0) throw new Error(`in the machine, this failed (${r.status}):\n${script}\n${tail(r.stdout + r.stderr, 30)}`);
  return r.stdout.trim();
}
const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
/** Ask until it is true, or the time is up. @param {() => Promise<unknown>|unknown} ask @param {number} ms @param {number} [every] */
async function waitFor(ask, ms, every = 1000) {
  const until = Date.now() + ms;
  for (;;) {
    if (await ask()) return true;
    if (Date.now() >= until) return false;
    await sleep(every);
  }
}

/**
 * No image of a build's earlier stages or steps left behind, where the engine
 * would keep them: podman keeps each as an image nobody named, which this run
 * could not tell from somebody else's to remove. docker keeps a cache instead.
 */
const UNLAYERED = path.basename(ENGINE).startsWith('podman') ? ['--layers=false'] : [];

// ── The coordinator, as scripts/container-smoke.sh starts it ─────────────────

let CRED = '';
/** The admin's side: the coordinator's API with the credential a sign-in issued. @param {string} method @param {string} route @param {unknown} [body] */
async function api(method, route, body) {
  // A connection kept from minutes ago may have been closed at the other end,
  // which fetch says as a failure of this request: asked again, on a new one.
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await fetch(`${PUBLISHED}${route}`, {
        method,
        headers: { authorization: `Bearer ${CRED}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return /** @type {any} */ (await r.json().catch(() => ({})));
    } catch (e) {
      if (attempt >= 2) throw e;
      await sleep(250);
    }
  }
}

/** The image the coordinator's build stage is made from, which the issuer and the TLS end run in too. */
function nodeImage() {
  const from = /^FROM (\S*node\S*) AS build$/m.exec(readFileSync('worker/Containerfile', 'utf8'))?.[1];
  if (!from) throw new Error('worker/Containerfile names no node image for its build stage');
  return from;
}

/** A key pair for the stub issuer: its documents, and a function that signs an ID token for an address. */
async function makeIssuer() {
  const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const pub = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid: 'smoke', alg: 'RS256', use: 'sig' };
  writeFileSync(path.join(WORK, 'issuer.json'), JSON.stringify({
    '/.well-known/openid-configuration': { issuer: ISSUER, jwks_uri: `${ISSUER}/.well-known/jwks.json` },
    '/.well-known/jwks.json': { keys: [pub] },
  }));
  return async (/** @type {string} */ email) => {
    const b64 = (/** @type {object} */ o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const head = b64({ alg: 'RS256', kid: 'smoke', typ: 'JWT' });
    const claims = b64({ iss: ISSUER, aud: AUDIENCE, sub: email, email, email_verified: true, nonce: crypto.randomUUID(), iat: now, exp: now + 600 });
    const sig = Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(`${head}.${claims}`))).toString('base64url');
    return `${head}.${claims}.${sig}`;
  };
}

/**
 * A certificate for the fleet's name, signed by an authority made for this
 * run: the join script takes only an https coordinator, and the machine dials
 * what it was given.
 */
function makeCertificate() {
  const ssl = (/** @type {string[]} */ args) => {
    const r = spawnSync('openssl', args, { cwd: WORK, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`openssl ${args[0]} failed:\n${tail(r.stderr)}`);
  };
  const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];
  ssl(['req', '-x509', ...ec, '-days', '2', '-subj', '/CN=Fleetwright lasting smoke', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign', '-keyout', 'ca.key', '-out', 'ca.crt']);
  ssl(['req', ...ec, '-subj', `/CN=${FLEET_NAME}`, '-keyout', 'tls.key', '-out', 'tls.csr']);
  writeFileSync(path.join(WORK, 'tls.ext'), `subjectAltName=DNS:${FLEET_NAME}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`);
  ssl(['x509', '-req', '-in', 'tls.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '2', '-extfile', 'tls.ext', '-out', 'tls.crt']);
}

/** The coordinator's config with loopback added to what it may reach, for the stub issuer (container-smoke.sh, smoke_config). */
const SMOKE_CAPNP = `using Workerd = import "/workerd/workerd.capnp";
using Coordinator = import "config.capnp";

const config :Workerd.Config = (
  services = [
    (name = "fleet", worker = Coordinator.fleet),
    (name = "state", disk = (path = "/data", writable = true)),
    (name = "internet", network = (allow = ["public", "local"], tlsOptions = (trustBrowserCas = true))),
  ],
  sockets = [ (name = "http", address = "0.0.0.0:8787", http = (), service = "fleet") ],
);
`;

const ISSUER_SERVER = `
  const docs = JSON.parse(require("fs").readFileSync("/tmp/issuer.json", "utf8"));
  require("http").createServer((req, res) => {
    const body = docs[req.url];
    res.writeHead(body ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(body ?? {}));
  }).listen(18788, "127.0.0.1");
`;

/** TLS in front of the coordinator's plain socket, bytes through and nothing read: what a proxy is to a self-hosted one. */
const TLS_END = `
  const fs = require("fs");
  require("tls").createServer({ key: fs.readFileSync("/tmp/tls.key"), cert: fs.readFileSync("/tmp/tls.crt") }, (down) => {
    const up = require("net").connect(8787, "127.0.0.1");
    const end = () => { down.destroy(); up.destroy(); };
    down.on("error", end); up.on("error", end);
    down.pipe(up).pipe(down);
  }).listen(443, "0.0.0.0");
`;

/** Build, start, and sign the first admin in. Returns the address the machine reaches it at. */
async function startCoordinator() {
  if (!GIVEN_COORDINATOR) {
    const extra = (process.env.CONTAINER_BUILD_ARGS || '').split(/\s+/).filter(Boolean);
    await engLongOk(['build', ...UNLAYERED, '-f', 'worker/Containerfile', '-t', COORDINATOR_IMAGE, ...extra, '.']);
  }
  const idToken = await makeIssuer();
  makeCertificate();
  writeFileSync(path.join(WORK, 'smoke.capnp'), SMOKE_CAPNP, { mode: 0o644 });
  engOk(['volume', 'create', STATE_VOLUME]);
  engOk(['create', '--name', COORDINATOR, '-p', `${BIND}:${PORT}:8787`, '-v', `${STATE_VOLUME}:/data`,
    '-e', `FLEETWRIGHT_AUTH_ISSUERS=${ISSUER}`, '-e', `FLEETWRIGHT_AUTH_AUDIENCES=${AUDIENCE}`,
    '-e', `FLEETWRIGHT_FIRST_ADMIN=${FIRST_ADMIN}`, '-e', `FLEETWRIGHT_PUBLIC_ORIGIN=${ORIGIN}`,
    '-e', 'FLEETWRIGHT_INSTALL_URL=https://example.invalid/install/bootstrap.sh',
    '--entrypoint', '/usr/local/bin/workerd', COORDINATOR_IMAGE, 'serve', '/opt/coordinator/smoke.capnp']);
  engOk(['cp', path.join(WORK, 'smoke.capnp'), `${COORDINATOR}:/opt/coordinator/smoke.capnp`]);
  engOk(['start', COORDINATOR]);
  must(await waitFor(async () => (await fetch(`${PUBLISHED}/healthz`).catch(() => null))?.ok, 30_000, 500), 'the coordinator answers /healthz', `${ENGINE}, ${COORDINATOR_IMAGE}`);

  // Beside it, in its own network namespace: the issuer on its loopback, which
  // is the one place it fetches keys over plain http, and TLS on 443.
  const node = nodeImage();
  engOk(['create', '--name', ISSUER_CTR, '--stop-signal', 'KILL', '--network', `container:${COORDINATOR}`, node, 'node', '-e', ISSUER_SERVER], { timeout: 5 * 60_000 });
  engOk(['cp', path.join(WORK, 'issuer.json'), `${ISSUER_CTR}:/tmp/issuer.json`]);
  engOk(['start', ISSUER_CTR]);
  engOk(['create', '--name', TLS_CTR, '--stop-signal', 'KILL', '--network', `container:${COORDINATOR}`, '--user', '0', node, 'node', '-e', TLS_END]);
  engOk(['cp', path.join(WORK, 'tls.key'), `${TLS_CTR}:/tmp/tls.key`]);
  engOk(['cp', path.join(WORK, 'tls.crt'), `${TLS_CTR}:/tmp/tls.crt`]);
  engOk(['start', TLS_CTR]);

  /** @type {any} */
  let session = {};
  await waitFor(async () => {
    session = await fetch(`${PUBLISHED}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ idToken: await idToken(FIRST_ADMIN), deviceName: 'lasting smoke' }) })
      .then((r) => r.json()).catch(() => ({}));
    return Boolean(session?.token);
  }, 10_000, 250);
  CRED = String(session?.token || '');
  must(CRED && session?.client?.admin === true, 'the named first admin signs in, and is the admin', FIRST_ADMIN);

  const ip = engOk(['inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}', COORDINATOR]).trim().split(/\s+/)[0];
  if (!/^[0-9a-f.:]+$/i.test(ip || '')) throw new Error(`could not read the coordinator's address on the engine's network: ${JSON.stringify(ip)}`);
  return ip;
}

// ── The box that manages the cluster: a stand-in ─────────────────────────────

/**
 * Enrolled with a pin of the admin's and connected over the sidecar's own
 * transport, it reports the admin's cluster as a box that speaks 32 does, and
 * answers `lasting` with yes. What it was sent is kept, because the join
 * token is in it and nowhere else.
 */
async function startBox() {
  mkdirSync(path.join(WORK, 'box'));
  const key = await loadOrCreateKey(path.join(WORK, 'box', 'host-key.json'));
  const pin = await api('POST', '/api/enroll', { label: 'lasting smoke' });
  await enrol({ origin: PUBLISHED, code: String(pin.code), hostId: BOX, publicJwk: key.publicJwk });
  /** @type {any[]} */
  const asked = [];
  /** @type {string[]} */
  const said = [];
  const quiet = { debug() {}, info() {}, warn: (/** @type {string} */ m) => said.push(m), error: (/** @type {string} */ m) => said.push(m) };
  /** @type {Array<{ name: string }>} */
  let seen = [];
  const health = () => transport.send({
    kind: 'health', hostId: BOX,
    health: {
      hostId: BOX, labels: [], hub: { reachable: true, host: BOX }, protocol: PROTOCOL_VERSION, maxSessions: 5, running: 0, free: 5, resumable: [], sessions: [],
      sandboxed: true, loggedIn: true, claudeAccounts: 1,
      xo: [{
        address: CLUSTER.address, owner: FIRST_ADMIN, kind: CLUSTER.kind, reachable: true, holder: true, pools: [{ id: 'p', name: 'fleetwright' }],
        images: [{ id: IMAGE_ID, name: 'Fleetwright Debian 13', nested: 'yes', nestedNode: 'pve1', nestedVendor: 'intel', disk: 16 }],
        networks: [], machines: [], diskResize: true,
        lasting: seen.map((m) => ({ name: m.name, state: 'Running', cpus: 2, memory: 4 * 1024 ** 3, disk: 16 * 1024 ** 3, behind: 'fence', node: 'pve1', vmid: 9001, madeAt: Date.now() })),
      }],
    },
  });
  // Its health on every connection and every few seconds after, as a sidecar
  // says it: a box that reconnected and said nothing manages no cluster.
  const transport = new WebSocketTransport({
    origin: PUBLISHED, hostId: BOX, logger: quiet,
    proof: () => proveIdentity({ origin: PUBLISHED, hostId: BOX, privateJwk: key.privateJwk }),
    onConnect: () => health(),
  });
  transport.onMessage((/** @type {any} */ msg) => {
    if (msg?.kind !== 'intent') return;
    if (msg.verb === 'lasting') {
      asked.push(msg);
      transport.send({ kind: 'reply', id: msg.id, ok: true, text: `Making ${msg.params?.name} on ${CLUSTER.address}… It joins the fleet in about ten minutes.` });
    } else {
      transport.send({ kind: 'reply', id: msg.id, ok: false, error: { code: 'unsupported' }, text: 'This box is a stand-in that only answers for lasting machines.' });
    }
  });
  await transport.start();
  const beat = setInterval(() => { if (transport.connected) health(); }, 5_000);
  beat.unref();
  /** The lasting machines it has seen on the cluster, from its next health on. @param {Array<{ name: string }>} lasting */
  const report = (lasting) => {
    seen = lasting;
    if (transport.connected) health();
  };
  return { asked, said, report, stop: () => { clearInterval(beat); return transport.stop(); } };
}

/** The cluster's row as its owner's phone is given it. */
async function clusterRow() {
  const snap = await api('GET', '/api/hosts');
  return (snap?.hypervisors ?? []).find((/** @type {any} */ h) => h.address === CLUSTER.address) ?? null;
}
/** A machine's own row under Machines. @param {string} name */
async function machineRow(name) {
  const snap = await api('GET', '/api/hosts');
  return (snap?.hosts ?? []).find((/** @type {any} */ h) => h.hostId === name) ?? null;
}

/**
 * The real verb, as the cluster's page sends it: signed in shape, for the one
 * box. The coordinator checks nothing of the signature (fleet-do.js: "Nothing
 * here checks it: the box does"), and the box here is the stand-in.
 *
 * @param {Awaited<ReturnType<typeof startBox>>} box @param {string} name
 */
async function askForLasting(box, name) {
  const before = box.asked.length;
  const reply = await api('POST', '/api/intent', {
    verb: 'lasting', host: BOX, id: `lasting-smoke-${name}-${RUN_ID}`,
    params: { op: 'make', name, template: IMAGE_ID, cpus: 2, memory: 4 },
    sig: 'A'.repeat(86), kid: 'a'.repeat(64), issuedAt: Date.now(),
  });
  const intent = box.asked[before];
  const token = String(intent?.params?.token || '');
  must(reply?.ok === true && /^fwj_[0-9a-f]{12}_[0-9a-f]{48}$/.test(token), `the coordinator's own \`lasting\` verb minted a join token for ${name} and sent it to the box`,
    reply?.ok === true ? `asked of ${reply.hostId}` : `refused: ${JSON.stringify(reply).slice(0, 300)}`);
  return token;
}

/** Whether a join token for `name` is still waiting to be spent. @param {string} name */
async function tokenWaits(name) {
  const r = await api('GET', '/api/join-tokens');
  return new Set((r?.tokens ?? []).map((/** @type {any} */ t) => t.hostId)).has(name);
}

// ── The machine ──────────────────────────────────────────────────────────────

/**
 * What a Debian 13 cloud image has that this needs (its package list is
 * published beside it: cloud.debian.org, debian-13-genericcloud-amd64.json),
 * on the Debian 13 the coordinator's own image ends on, so it costs no second
 * pull: systemd as init, sudo, python3 (cloud-init is written in it),
 * apt-utils, libnss-myhostname (so a machine renamed at its first boot still
 * resolves its own name, for sudo), and what the image build adds before the
 * package (vm-image.js: curl, ca-certificates, openssh-server, nftables).
 * And the `kvm` group, which udev's own install makes on an image and which
 * is all of udev a container can use. No podman and no uidmap, as no image
 * has.
 */
const MACHINE_CONTAINERFILE = `FROM docker.io/library/debian:13-slim
RUN apt-get update \\
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \\
      systemd systemd-sysv dbus libpam-systemd libnss-myhostname sudo python3 curl ca-certificates apt-utils openssh-server nftables iproute2 kmod procps \\
 && rm -rf /var/lib/apt/lists/* \\
 && groupadd --system kvm
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
`;

/**
 * systemd as the machine's init, which each engine is asked for in its own
 * words. And none of this account's proxy settings, which podman copies into
 * a container unless told not to: a machine on a hypervisor has none.
 */
function systemdArgs() {
  if (path.basename(ENGINE).startsWith('podman')) return ['--systemd=always', '--http-proxy=false'];
  return ['--cgroupns=host', '-v', '/sys/fs/cgroup:/sys/fs/cgroup:rw', '--tmpfs', '/run', '--tmpfs', '/run/lock'];
}

/** This runner's own /dev/kvm, as `mode uid:gid`, or null where it has none. */
function hostKvm() {
  try {
    const st = statSync('/dev/kvm');
    return `${(st.mode & 0o7777).toString(8)} ${st.uid}:${st.gid}`;
  } catch {
    return null;
  }
}

/**
 * The machine's own /dev/kvm, taken away or made as udev makes one. Only
 * where /dev is the machine's (a tmpfs the engine filled): were it the
 * runner's own devtmpfs, this would be the runner's node, and nothing is
 * touched.
 *
 * @param {'none'|'udev'} how
 */
function machineKvm(how) {
  if (inMachine('test -e /dev/kvm').status !== 0) return;
  machineSays(`set -e
    [ "$(findmnt -n -o FSTYPE /dev)" = tmpfs ] || { echo "/dev in the machine is not its own (it is $(findmnt -n -o FSTYPE /dev)), so its /dev/kvm is left alone" >&2; exit 1; }
    rm -f /dev/kvm
    ${how === 'udev' ? 'mknod -m 0660 /dev/kvm c 10 232 && chgrp kvm /dev/kvm' : ':'}`);
}

/** Whether the machine has finished booting. */
const booted = () => new Set(['running', 'degraded']).has(inMachine('systemctl is-system-running 2>/dev/null').stdout.trim());

/**
 * The machine, as an image leaves it and a clone boots it.
 *
 * @param {string} coordinatorIp
 */
async function prepareMachine(coordinatorIp) {
  mkdirSync(path.join(WORK, 'machine'));
  writeFileSync(path.join(WORK, 'machine', 'Containerfile'), MACHINE_CONTAINERFILE);
  // Named, because docker looks for a Dockerfile and podman for either.
  await engLongOk(['build', ...UNLAYERED, '-f', path.join(WORK, 'machine', 'Containerfile'), '-t', MACHINE_IMAGE, path.join(WORK, 'machine')]);
  engOk(['volume', 'create', HOME_VOLUME]);
  engOk(['run', '-d', '--name', MACHINE, '--privileged', ...systemdArgs(), '-v', `${HOME_VOLUME}:/home`,
    '--add-host', `${FLEET_NAME}:${coordinatorIp}`, '--hostname', 'fleetwright-image', MACHINE_IMAGE]);
  must(await waitFor(booted, 120_000), 'the machine boots under systemd', machineSays('. /etc/os-release; echo "$PRETTY_NAME, systemd $(systemctl --version | head -1 | cut -d" " -f2)"'));

  // THE IMAGE, as vm-image.js builds one: the run user, the package told to
  // run as it, no sandbox and no session image, without its recommends, then
  // left stopped with nothing that makes two clones one machine. Built where
  // there is no /dev/kvm (the header says why), so the image's own install
  // gives nobody one.
  machineKvm('none');
  engOk(['cp', DEB, `${MACHINE}:/root/fleetwright.deb`]);
  const built = await engLong(['exec', MACHINE, 'bash', '-c', `set -e
    useradd --create-home --shell /bin/bash fleetwright
    passwd -l fleetwright >/dev/null
    export DEBIAN_FRONTEND=noninteractive FLEETWRIGHT_NO_SANDBOX=1 FLEETWRIGHT_BUILD_IMAGE=0
    debconf-set-selections <<<'fleetwright fleetwright/user string fleetwright'
    apt-get update -qq
    apt-get install -y -qq --no-install-recommends /root/fleetwright.deb
    test -x /opt/fleetwright/current/install/fleetwright-vm-join
    systemctl disable --now fleetwright-sidecar fleetwright 2>/dev/null || true
    rm -f /var/lib/fleetwright-sidecar/host-key.json /var/lib/fleetwright-sidecar/host-key.json.*
    truncate -s 0 /etc/machine-id
    rm -f /var/lib/dbus/machine-id /etc/ssh/ssh_host_* /root/fleetwright.deb`]);
  must(built.status === 0, 'the package installs as a machine image installs it, and is left stopped and unjoined', built.status === 0 ? `fleetwright ${machineSays("dpkg-query -W -f='${Version}' fleetwright")}` : tail(built.stdout + built.stderr, 30));
  const image = new Set(machineSays(`
    echo "podman: $(command -v podman >/dev/null && echo installed || echo none)"
    echo "sandbox: $(grep -c '^FLEETWRIGHT_SANDBOX=' /etc/fleetwright.env || true)"
    echo "enabled: $(systemctl is-enabled fleetwright fleetwright-sidecar 2>/dev/null | sort -u | xargs)"`).split('\n'));
  must(image.has('podman: none') && image.has('sandbox: 0') && image.has('enabled: disabled'), 'the image has no podman, sandboxing unset, and neither service enabled', [...image].join('; '));

  // WHAT A CONTAINER NEEDS THAT A VM DOES NOT (the header says why each).
  // In the image: the run's authority, trusted by the system, by every Node
  // a service starts, and through sudo.
  for (const [i, ca] of [path.join(WORK, 'ca.crt'), ...(EXTRA_CA ? [EXTRA_CA] : [])].entries()) {
    engOk(['cp', ca, `${MACHINE}:/usr/local/share/ca-certificates/lasting-smoke-${i}.crt`]);
  }
  machineSays(`set -e
    update-ca-certificates >/dev/null 2>&1
    mkdir -p /etc/systemd/system.conf.d
    printf '[Manager]\\nDefaultEnvironment=NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt\\n' >/etc/systemd/system.conf.d/90-lasting-smoke.conf
    printf 'Defaults env_keep += "NODE_EXTRA_CA_CERTS"\\n' >/etc/sudoers.d/lasting-smoke
    chmod 0440 /etc/sudoers.d/lasting-smoke`);

  // THE CLONE'S FIRST BOOT: the same disk, started again.
  engOk(['restart', MACHINE], { timeout: 120_000 });
  must(await waitFor(booted, 120_000) && inMachine('test -s /etc/machine-id').status === 0, 'the clone boots, with a machine id of its own', `as ${machineSays('hostname')}`);
  // And at every boot, because the engine makes each of them again: a name
  // systemd can write, a console that can be read, and /dev/kvm as udev
  // would own it.
  machineSays(`set -e
    umount /etc/hostname 2>/dev/null || true
    hostname >/etc/hostname
    systemctl stop systemd-hostnamed.service 2>/dev/null || true
    rm -f /dev/ttyS0 && : >/dev/ttyS0`);
  machineKvm('udev');
  // THE FLEET'S APT LINE, which every image carries (vm-image.js), naming a
  // directory in the machine where the fleet's repository would be: by the
  // time a clone boots, it has a newer build than the image was made from.
  engOk(['exec', MACHINE, 'mkdir', '-p', '/srv/fleetwright-apt']);
  engOk(['cp', NEWER_DEB, `${MACHINE}:/srv/fleetwright-apt/fleetwright-newer.deb`]);
  machineSays(`set -e
    cd /srv/fleetwright-apt
    apt-ftparchive packages . >Packages
    echo 'deb [trusted=yes] file:/srv/fleetwright-apt ./' >/etc/apt/sources.list.d/fleetwright.list`);
  const reaches = inMachine(`curl -fsS --max-time 10 ${ORIGIN}/healthz`);
  must(reaches.status === 0, 'the machine reaches the coordinator over https, by its name', reaches.status === 0 ? `${ORIGIN}/healthz: ${reaches.stdout.trim().slice(0, 80)}` : tail(reaches.stderr));
}

/**
 * The first boot's own lines, as cloud-init's last stage runs them: the join
 * file written as the cloud-config says (0600, root's), then its runcmd,
 * written to a script and run by `sh` as cloud-init writes and runs one
 * (/var/lib/cloud/instance/scripts/runcmd), in a unit of systemd's with no
 * terminal, no HOME and processes that outlive it (cloud-final.service:
 * Type=oneshot, KillMode=process).
 *
 * A FILE, NOT `sh -c` ON THE UNIT'S COMMAND LINE: systemd expands `${…}` in
 * a unit's arguments itself, so the block's `-f='${Version}'` reached dpkg
 * empty, and the first boot said it took the newest build without saying
 * which. cloud-init hands the block to no such reader.
 *
 * @param {string} name @param {string} token @param {string} unit
 * @param {{ upgrades: boolean, reboot: boolean }} grants  what its owner chose the cluster's machines may do from chat
 */
async function firstBoot(name, token, unit, grants) {
  const config = lastingCloudConfig({ name, coordinatorUrl: ORIGIN, token, grants }).split('\n');
  const file = config.indexOf('  - path: /run/fleetwright/join.json');
  const join = config[config.indexOf('    content: |', file) + 1].trim();
  const runcmd = config.slice(config.indexOf('runcmd:') + 1).join('\n').replace(/\n+$/, '');
  if (runcmd !== LASTING_RUNCMD) throw new Error('a lasting machine’s cloud-config no longer ends in LASTING_RUNCMD alone, so this no longer runs what a first boot runs');
  const block = runcmd.split('\n').slice(1).map((l) => l.replace(/^ {4}/, '')).join('\n');
  // Through the machine's own shell and never the engine's copy: /run is a
  // mount of the machine's, and docker's copy writes beneath one.
  engOk(['exec', '-i', MACHINE, 'sh', '-c', 'umask 077; mkdir -p /run/fleetwright && cat >/run/fleetwright/join.json'], { input: `${join}\n` });
  engOk(['exec', '-i', MACHINE, 'sh', '-c', 'umask 077; mkdir -p /var/lib/cloud/instance/scripts && cat >/var/lib/cloud/instance/scripts/runcmd'], { input: `#!/bin/sh\n${block}\n` });
  const log = `/var/log/${unit}.log`;
  const r = await engLong(['exec', MACHINE, 'systemd-run', '--quiet', '--wait', '--collect', `--unit=${unit}`,
    '-p', 'KillMode=process', '-p', `StandardOutput=append:${log}`, '-p', `StandardError=append:${log}`, '/bin/sh', '/var/lib/cloud/instance/scripts/runcmd']);
  return { status: r.status, output: inMachine(`cat ${log}`).stdout, log };
}

/**
 * The join script from before lasting machines, in both places a first boot
 * looks for one (LASTING_RUNCMD): root's copy, and the release's. That is
 * what makes this machine a clone of an image built before protocol 32.
 */
function installOldJoinScript() {
  const old = spawnSync('git', ['show', `${BEFORE_LASTING}:install/fleetwright-vm-join`], { encoding: 'utf8' });
  if (old.status !== 0 || !old.stdout.startsWith('#!/bin/bash')) {
    throw new Error(`could not read install/fleetwright-vm-join as it was at ${BEFORE_LASTING.slice(0, 8)}: this needs the repository's history (a full clone, fetch-depth 0).\n${tail(old.stderr)}`);
  }
  if (old.stdout.includes('--can')) throw new Error(`the join script at ${BEFORE_LASTING.slice(0, 8)} already knows --can, so it is not one from before lasting machines`);
  writeFileSync(path.join(WORK, 'old-vm-join'), old.stdout, { mode: 0o755 });
  engOk(['cp', path.join(WORK, 'old-vm-join'), `${MACHINE}:/usr/local/sbin/fleetwright-vm-join`]);
  machineSays(`set -e
    chown root:root /usr/local/sbin/fleetwright-vm-join && chmod 0755 /usr/local/sbin/fleetwright-vm-join
    cat /usr/local/sbin/fleetwright-vm-join >/opt/fleetwright/current/install/fleetwright-vm-join
    ! /usr/local/sbin/fleetwright-vm-join --can lasting 2>/dev/null`);
}

// ── The run ──────────────────────────────────────────────────────────────────

/** @type {Awaited<ReturnType<typeof startBox>>|null} */
let box = null;
let failed = false;
try {
  await run();
} catch (e) {
  failed = true;
  line(false, 'the smoke ran to its end', String(/** @type {Error} */ (e).message ?? e));
  diagnose();
} finally {
  await box?.stop().catch(() => {});
  if (KEEP) {
    console.log(`\n--keep: left running. The machine is ${MACHINE}, the coordinator ${COORDINATOR} at ${PUBLISHED}, the files ${WORK}`);
  } else {
    cleanup();
  }
}
const bad = lines.filter((l) => !l.ok);
console.log(bad.length || failed ? `\nlasting smoke FAILED: ${bad.length} of ${lines.length}` : `\nlasting smoke passed: ${lines.length} of ${lines.length}, ${ENGINE}`);
process.exit(bad.length || failed ? 1 : 0);

/** What a person would go and read, when the run stopped early. */
function diagnose() {
  const show = (/** @type {string} */ what, /** @type {string} */ text) => console.log(`\n--- ${what} ---\n${tail(text, 60)}`);
  const m = inMachine('for f in /var/log/lasting-smoke-*.log; do [ -f "$f" ] && { echo "== $f"; tail -n 80 "$f"; }; done; echo "== services"; systemctl --no-pager --failed 2>&1 | head -20; journalctl --no-pager -n 40 -u fleetwright -u fleetwright-sidecar 2>&1 | cut -c1-300', { timeout: 60_000 });
  if (m.stdout.trim()) show('the machine', m.stdout);
  const logs = eng(['logs', '--tail', '40', COORDINATOR]);
  show('the coordinator', logs.stdout + logs.stderr);
  if (box?.said.length) show('the stand-in box’s socket', box.said.join('\n'));
}

function cleanup() {
  for (const c of [MACHINE, TLS_CTR, ISSUER_CTR, COORDINATOR]) eng(['rm', '-f', '-v', c], { timeout: 120_000 });
  for (const v of [HOME_VOLUME, STATE_VOLUME]) eng(['volume', 'rm', '-f', v]);
  for (const i of [MACHINE_IMAGE, ...(GIVEN_COORDINATOR ? [] : [COORDINATOR_IMAGE])]) eng(['rmi', '-f', i], { timeout: 120_000 });
  rmSync(WORK, { recursive: true, force: true });
  const names = new Set(eng(['ps', '-a', '--format', '{{.Names}}']).stdout.split('\n'));
  const volumes = new Set(eng(['volume', 'ls', '--format', '{{.Name}}']).stdout.split('\n'));
  const images = new Set(eng(['images', '--format', '{{.Repository}}:{{.Tag}}']).stdout.split('\n').map((i) => i.replace(/^localhost\//, '')));
  const left = [
    ...[MACHINE, TLS_CTR, ISSUER_CTR, COORDINATOR].filter((c) => names.has(c)),
    ...[HOME_VOLUME, STATE_VOLUME].filter((v) => volumes.has(v)),
    ...[MACHINE_IMAGE, ...(GIVEN_COORDINATOR ? [] : [COORDINATOR_IMAGE])].filter((i) => images.has(i)),
    ...(existsSync(WORK) ? [WORK] : []),
  ];
  line(!left.length, 'everything this run made is removed', left.length ? `still there: ${left.join(', ')}` : 'four containers, two volumes, the images it built, its directory');
}

async function run() {
  step('The coordinator');
  const coordinatorIp = await startCoordinator();

  step('The box that manages the cluster (a stand-in), and the real `lasting` verb');
  box = await startBox();
  box.report([]);
  must(await waitFor(async () => (await clusterRow())?.lastingBy === BOX, 15_000, 500), 'the cluster’s page offers Make a lasting machine, asked of the box',
    JSON.stringify(await clusterRow().then((r) => r && { lastingBy: r.lastingBy, lastingWhy: r.lastingWhy, nested: r.nested })));
  const oldToken = await askForLasting(box, OLD_NAME);
  const token = await askForLasting(box, MACHINE_NAME);
  box.report([{ name: OLD_NAME }, { name: MACHINE_NAME }]);
  const secret = token.split('_')[2];
  must(await tokenWaits(MACHINE_NAME) && await tokenWaits(OLD_NAME), 'a join token waits for each name', `${MACHINE_NAME}, ${OLD_NAME}`);
  must(await waitFor(async () => (await clusterRow())?.lasting?.find((/** @type {any} */ m) => m.name === MACHINE_NAME)?.joined === 'no', 15_000, 500),
    'the cluster’s page lists the machine, not joined yet', `${MACHINE_NAME}: joined no`);

  step('The machine, as an image leaves it and a clone boots it');
  const runnerKvm = hostKvm();
  await prepareMachine(coordinatorIp);
  const hasKvm = inMachine('test -c /dev/kvm').status === 0;
  const cpuVirt = inMachine("grep -Eq '^flags[[:space:]]*:.*\\b(vmx|svm)\\b' /proc/cpuinfo").status === 0;
  const kvmBefore = hasKvm ? inMachine(`runuser -u fleetwright -- python3 -I -c '${KVM_PROBE}'`).stdout.trim() : '';
  const groupsBefore = new Set(machineSays('id -nG fleetwright').split(/\s+/));

  step('1. An image from before lasting machines, whose owner said it may not update itself, is never run into the join');
  installOldJoinScript();
  const imageVersion = machineSays("dpkg-query -W -f='${Version}' fleetwright");
  const newerVersion = machineSays('dpkg-deb -f /srv/fleetwright-apt/fleetwright-newer.deb Version');
  const isVersion = (/** @type {string} */ v) => /^[0-9][0-9A-Za-z.+~:-]*$/.test(v);
  must(isVersion(imageVersion) && isVersion(newerVersion) && eng(['exec', MACHINE, 'dpkg', '--compare-versions', newerVersion, 'gt', imageVersion]).status === 0,
    'apt has a newer build than the image was made from', `${imageVersion} in the image, ${newerVersion} in the repository`);
  const old = await firstBoot(OLD_NAME, oldToken, 'lasting-smoke-too-old', { upgrades: false, reboot: false });
  const oldState = new Set(machineSays(`
    echo "console: $(cat /dev/ttyS0)"
    echo "join-file: $([ -e /run/fleetwright/join.json ] && echo there || echo gone)"
    echo "shutdown: $([ -e /run/systemd/shutdown/scheduled ] && echo scheduled || echo none)"
    echo "services: $(systemctl is-active fleetwright fleetwright-sidecar | sort -u | xargs)"
    echo "hostname: $(hostname)"
    echo "package: $(dpkg-query -W -f='\${Version}' fleetwright)"`).split('\n'));
  line(old.status === 1 && oldState.has("console: fleetwright-join: this image's Fleetwright is too old to join as a lasting machine; rebuild the image"),
    'an old join script is refused, with the line its owner reads on the console', `exit ${old.status}; ${[...oldState].find((l) => l.startsWith('console: '))}`);
  line(oldState.has('join-file: gone') && !old.output.includes(oldToken.split('_')[2]), 'the token it will never spend is dropped, and printed nowhere');
  line(oldState.has('shutdown: none') && oldState.has('services: inactive') && oldState.has('hostname: fleetwright-image') && oldState.has(`package: ${imageVersion}`),
    'and nothing powers the machine off, starts it, renames it or updates it', [...oldState].slice(1).join('; '));
  line(await tokenWaits(OLD_NAME) && !(await machineRow(OLD_NAME)), 'the coordinator still holds that token unspent, and no machine by that name');
  machineSays(': >/dev/ttyS0');

  step('2. The first boot of the same old image, allowed to update itself: apt, LASTING_RUNCMD, fleetwright-vm-join, install.sh --wizard, with nobody there');
  const started = Date.now();
  const boot = await firstBoot(MACHINE_NAME, token, 'lasting-smoke-first-boot', GRANTS);
  const took = `${Math.round((Date.now() - started) / 1000)}s`;
  console.log(boot.output.split('\n').map((l) => `    | ${l}`).join('\n'));
  must(boot.status === 0, 'the first boot ends 0', `exit ${boot.status}, ${took}`);
  const said = new Set(boot.output.trim().split('\n'));
  const now = machineSays("dpkg-query -W -f='${Version}' fleetwright; echo; /usr/local/sbin/fleetwright-vm-join --can lasting && echo can-join-lasting");
  line(said.has(`fleetwright: took the newest build of its suite before joining: ${newerVersion}`) && now === `${newerVersion}\ncan-join-lasting`,
    'it took the newest build from apt first, and with it a join script that can join a lasting machine', now.split('\n').join(', '));
  line(said.has(`fleetwright-vm-join: joined ${ORIGIN} as ${MACHINE_NAME}, a lasting machine; it has no end, and runs sessions once its owner approves it under Machines`),
    'and says its lasting line');
  line(/^ {2}ok {3}enrolled at /m.test(boot.output), 'the installer enrolled with the token on its first try', (/^ {2}(?:ok {3}|warn )(?:enrolled at|the fleet did not answer yet|the fleet refused the join token).*$/m.exec(boot.output)?.[0] ?? 'it said nothing about enrolling').trim());

  step('3. Under Machines');
  const enrolled = await api('GET', '/api/hosts/enrolled');
  const names = new Set((enrolled?.hosts ?? enrolled?.enrolled ?? []).map((/** @type {any} */ h) => (typeof h === 'string' ? h : h.hostId)));
  line(names.has(MACHINE_NAME), `the coordinator lists ${MACHINE_NAME} as enrolled`, `${names.size} enrolled`);
  await waitFor(async () => (await machineRow(MACHINE_NAME))?.lasting, 30_000);
  const row = await machineRow(MACHINE_NAME);
  line(row?.lasting?.kind === CLUSTER.kind && row?.lasting?.address === CLUSTER.address, 'its row says it is a lasting machine, and where it was made: from the token’s mark, not from anything it says', JSON.stringify(row?.lasting ?? null));
  const listed = (await clusterRow())?.lasting?.find((/** @type {any} */ m) => m.name === MACHINE_NAME);
  line(listed?.joined === 'yes', 'the cluster’s page says it joined', `joined ${listed?.joined}`);

  step('4. The token');
  line(!(await tokenWaits(MACHINE_NAME)), 'it is spent: no join token waits for the name any more');
  const found = inMachine(`grep -rIl --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev -e '${secret}' /etc /run /var /root /home /tmp /usr/local /opt 2>/dev/null; journalctl --no-pager 2>/dev/null | grep -c -e '${secret}' || true`, { timeout: 300_000 }).stdout.trim();
  line(found === '0', 'it is in no file and no log of the machine', found === '0' ? '/etc /run /var /root /home /tmp /usr/local /opt, and the journal' : `found: ${found}`);
  line(inMachine('test ! -e /run/fleetwright/join.json && test ! -e /var/lib/fleetwright-sidecar/join.json').status === 0 && !boot.output.includes(secret), 'neither join file is left, and the first boot never printed it');
  const held = inMachine(`grep -l -a -e '${secret}' /proc/[0-9]*/environ 2>/dev/null | grep -v "^/proc/$$/" | wc -l`).stdout.trim();
  line(held === '0', 'and no process still running was started with it in its environment', `${held} hold it`);
  line(!eng(['logs', COORDINATOR]).stderr.includes(secret) && !eng(['logs', COORDINATOR]).stdout.includes(secret), 'nor did the coordinator log it');

  step('5. Its name');
  const hostnames = machineSays('hostname; cat /etc/hostname');
  line(hostnames === `${MACHINE_NAME}\n${MACHINE_NAME}`, 'the machine is named what it joined as, now and at its next boot', hostnames.split('\n').join(', and in /etc/hostname '));

  step('6. Sandboxed sessions');
  line(machineSays("grep -x 'FLEETWRIGHT_SANDBOX=1' /etc/fleetwright.env || true") === 'FLEETWRIGHT_SANDBOX=1', 'FLEETWRIGHT_SANDBOX=1 is in /etc/fleetwright.env');
  const podman = inMachine('podman --version && command -v newuidmap && grep -c "^fleetwright:" /etc/subuid /etc/subgid');
  line(podman.status === 0, 'podman and the uid helpers are installed, and the service user has subordinate ids', podman.stdout.trim().split('\n').join('; '));
  const asUser = (/** @type {string} */ cmd, timeout = 300_000) => inMachine(`cd / && sudo -u fleetwright -H bash -lc ${JSON.stringify(cmd)}`, { timeout });
  const info = asUser("podman info --format '{{.Host.Security.Rootless}} {{.Store.GraphDriverName}} {{.Store.GraphRoot}}'");
  line(info.status === 0 && info.stdout.trim().startsWith('true '), 'the service user’s podman answers, rootless', info.status === 0 ? info.stdout.trim() : tail(info.stderr));
  const has = asUser(`podman image exists '${SESSION_IMAGE}'`);
  line(has.status === 0, 'the session image is in the service user’s store', has.status === 0 ? `${SESSION_IMAGE}: ${(/^ {2}ok {3}(pulled|.*already present|.*built in).*$/m.exec(boot.output)?.[0] ?? '').trim()}` : `not there. The installer said: ${(/^ {2}warn (could not pull|image build failed|not fetching).*$/m.exec(boot.output)?.[0] ?? 'nothing').trim()}`);
  const ran = asUser(`podman run --rm --network none --entrypoint /bin/sh '${SESSION_IMAGE}' -c 'id -u'`);
  line(ran.status === 0 && ran.stdout.trim() === '0', 'and the service user runs a container of it: root inside, nobody outside', ran.status === 0 ? `uid ${ran.stdout.trim()} in the container` : tail(ran.stderr));

  step('7. The services');
  const services = machineSays('systemctl is-active fleetwright fleetwright-sidecar | xargs; systemctl is-enabled fleetwright fleetwright-sidecar | xargs');
  line(services === 'active active\nenabled enabled', 'fleetwright and fleetwright-sidecar are active, and enabled for the next boot', services.split('\n').join('; '));
  const heard = await waitFor(async () => (await machineRow(MACHINE_NAME))?.health?.platform, 90_000);
  const live = await machineRow(MACHINE_NAME);
  line(heard && live?.connected === true, 'the coordinator hears the machine: it is connected, and its health has arrived over the socket', heard ? `connected ${live?.connected}, ${live?.state}, protocol ${live?.health?.protocol}` : 'no health within 90s');
  line(live?.health?.sandboxed === true, 'and its health says sessions are sandboxed', `sandboxed ${live?.health?.sandboxed}${live?.health?.sandboxReason ? `, ${live.health.sandboxReason}` : ''}`);

  step('8. It has no end');
  const end = machineSays(`
    echo "shutdown: $([ -e /run/systemd/shutdown/scheduled ] && echo scheduled || echo none)"
    echo "vm-join: $(grep -c '^FLEETWRIGHT_VM_JOIN=' /etc/fleetwright-sidecar.env || true)"
    echo "state: $(systemctl is-system-running || true)"`);
  line(new Set(end.split('\n')).has('shutdown: none'), 'no shutdown is scheduled');
  line(new Set(end.split('\n')).has('vm-join: 0'), 'the sidecar is told of no temporary join (no FLEETWRIGHT_VM_JOIN)');
  line(live && live.ephemeral !== true, 'and the coordinator has it as a permanent machine, not a temporary one', `ephemeral ${live?.ephemeral ?? false}`);

  step('9. MicroVMs');
  // Measured by the hub in the background and said on the health frame after
  // (src/core/kvm.js), so it is a frame or two behind the first.
  await waitFor(async () => (await machineRow(MACHINE_NAME))?.health?.platform?.kvm, 180_000, 2000);
  const platform = (await machineRow(MACHINE_NAME))?.health?.platform ?? {};
  const groups = new Set(machineSays('id -nG fleetwright').split(/\s+/));
  if (hasKvm) {
    line(kvmBefore === 'no_access' && !groupsBefore.has('kvm'), 'before it joined, the service user was not in kvm and could not open the machine’s /dev/kvm (root:kvm 0660, as udev makes it)',
      `the hub’s own probe said ${kvmBefore || 'nothing'}; groups ${[...groupsBefore].join(' ')}`);
    // WHICH RUN OF THE INSTALLER, of the two a first boot makes: the newer
    // package's own, as apt lays it out (its lines are in the log the first
    // boot keeps of apt, /var/log/fleetwright-first-boot.log), or the join's.
    // Whichever met /dev/kvm first says it added the user, and the other
    // that the user can open it.
    const added = '  ok   fleetwright can open /dev/kvm now (added to the kvm group), so this box can run microVMs where KVM lets it';
    // apt runs dpkg in a terminal of its own, so each line of that log ends
    // as a terminal's does, with a carriage return before the newline.
    const fromApt = new Set(inMachine('cat /var/log/fleetwright-first-boot.log').stdout.split(/\r?\n/));
    const who = fromApt.has(added) ? 'the newer package’s install, which apt ran before the join' : said.has(added) ? 'the join’s run of the installer' : null;
    line(groups.has('kvm') && who !== null, 'the first boot put the service user in the kvm group, and the installer said that it had', who ? `said by ${who}` : `in kvm: ${groups.has('kvm')}; no run of the installer said it added the user`);
    if (who === null) {
      // Something else did, then, and what follows is where to look for it:
      // every line either run printed about kvm, and what the journal has of
      // a change to the group.
      console.log(inMachine(`
        echo "--- apt's log, about kvm"; grep -n kvm /var/log/fleetwright-first-boot.log | cut -c1-220
        echo "--- the join's output, about kvm"; grep -n kvm /var/log/lasting-smoke-first-boot.log | cut -c1-220
        echo "--- the journal, about the group"; journalctl --no-pager -o short-precise | grep -E "usermod|gpasswd|group 'kvm'|to group" | cut -c1-220 | tail -12
        echo "--- the group"; getent group kvm`).stdout);
    }
    line(said.has(added) || said.has('  ok   fleetwright can open /dev/kvm, so this box can run microVMs where KVM lets it'), 'and the join’s own run of the installer found the service user able to open it');
    line(platform.kvm === 'available', 'and the machine’s health says it can run microVMs: measured by the hub, as the service user', `platform.kvm ${platform.kvm}${platform.kvmWhy ? `, ${platform.kvmWhy}` : ''}`);
    line(hostKvm() === runnerKvm, 'all of it on the machine’s own node: this runner’s /dev/kvm is as it was', `${runnerKvm} before, ${hostKvm()} after`);
  } else {
    const why = cpuVirt ? 'no_module' : 'no_cpu';
    line(!groups.has('kvm'), 'this machine has no /dev/kvm, so nobody was put in the kvm group');
    line(platform.kvm === 'unavailable' && platform.kvmWhy === why, `and its health says it cannot run microVMs, and why: ${why}`, `platform.kvm ${platform.kvm}, kvmWhy ${platform.kvmWhy} (the processor ${cpuVirt ? 'shows' : 'shows neither'} vmx ${cpuVirt ? 'or' : 'nor'} svm)`);
  }

  step('10. What it may do from chat');
  const grants = machineSays(`
    echo "upgrades: $(grep -x 'FLEETWRIGHT_SYSTEM_UPGRADE=[01]' /etc/fleetwright.env | cut -d= -f2), recorded $(cat /usr/local/etc/fleetwright/system-upgrade 2>/dev/null)"
    echo "reboot: $(grep -x 'FLEETWRIGHT_SYSTEM_REBOOT=[01]' /etc/fleetwright.env | cut -d= -f2), recorded $(cat /usr/local/etc/fleetwright/system-reboot 2>/dev/null)"
    visudo -c >/dev/null 2>&1 && echo "sudoers: parses" || echo "sudoers: BROKEN"`);
  line(new Set(grants.split('\n')).has('upgrades: 1, recorded 1') && new Set(grants.split('\n')).has('reboot: 0, recorded 0') && new Set(grants.split('\n')).has('sudoers: parses'),
    'upgrades from chat on and reboot off, as its owner chose for the cluster’s machines', grants.split('\n').join('; '));

  step('11. It comes back');
  // A lasting machine starts with its node and has to be shut down for the
  // node's maintenance (docs/hypervisors.md, "What it costs"): what joined it
  // was a token that is gone, so what brings it back is its key alone.
  engOk(['restart', MACHINE], { timeout: 120_000 });
  const back = await waitFor(() => inMachine("systemctl is-active --quiet fleetwright fleetwright-sidecar && journalctl --no-pager -u fleetwright-sidecar | grep -q 'fleet: connected to '").status === 0, 120_000, 2000);
  const again = back && await waitFor(async () => (await machineRow(MACHINE_NAME))?.connected === true, 30_000);
  line(back && again, 'restarted, both services start by themselves and the coordinator lets the machine in again, by its key', back
    ? machineSays("journalctl --no-pager -u fleetwright-sidecar | grep -m1 'fleet: connected to ' | sed 's/.*INFO  //'")
    : tail(inMachine('systemctl is-active fleetwright fleetwright-sidecar; journalctl --no-pager -n 8 -u fleetwright-sidecar | cut -c1-200').stdout, 10));

  step('12. The same token, spent again');
  mkdirSync(path.join(WORK, 'thief'));
  const thief = await loadOrCreateKey(path.join(WORK, 'thief', 'host-key.json'));
  const spent = await enrol({ origin: PUBLISHED, code: token, joinName: MACHINE_NAME, publicJwk: thief.publicJwk }).then(() => 'ADMITTED', (e) => String(e.message));
  line(spent !== 'ADMITTED', 'another key presenting the spent token is refused', spent.slice(0, 160));
  const after = (await clusterRow())?.lasting?.find((/** @type {any} */ m) => m.name === MACHINE_NAME);
  line(after?.joined === 'revoked', 'and the machine it admitted is taken out of the fleet, which its cluster’s page says', `joined ${after?.joined}`);
}
