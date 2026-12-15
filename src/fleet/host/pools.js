// Every hypervisor this box holds a token for, behind one face: Xen
// Orchestra's pools (xo-pools.js) and Proxmox's clusters (pve-pools.js).
// docs/proxmox.md, "One seam".
//
// THE SIDECAR SEES ONE THING, and that is how a second hypervisor became a
// second driver and not a second design (docs/hypervisors.md, "The
// interface"). Each verb goes to the driver that has what it names:
//
//   make        the one that saw the image. Image ids are UUIDs on both
//               (pve-pools.js, pveIdOf), so the coordinator never knows which.
//   handLogin,  the one holding the person's pools and clusters, Xen
//   control     Orchestra's first and Proxmox's when it answers `notHere`,
//               which is the same answer that makes the coordinator ask the
//               next box. `unreachable` from either is kept, so a cluster
//               that did not answer is never reported as "not there".
//   look, act,  Xen Orchestra's alone: the pool page reads Xen Orchestra's
//   edges       own objects. A cluster's page is the Proxmox health entry,
//               which already carries what it shows.

//
// AND A THIRD, for machines on this box itself (own-pools.js): a container
// the box's hub runs, with nothing held at all. It answers the same verbs,
// and has no page, no network and no edge router of its own, so `look`,
// `act`, `edges` and the console never go to it. It is asked FIRST for a
// machine by name, because it is the one driver that can say at once and
// for certain whether a machine is its own: the hub is on this box, and a
// hypervisor that is down would otherwise be waited out before a machine
// here could be ended. Off unless the operator named `own`.

import { XoPools } from './xo-pools.js';
import { PvePools } from './pve-pools.js';
import { OwnPools, SANDBOX_KIND } from './own-pools.js';

export class Pools {
  /** @param {{ xo?: XoPools, pve?: PvePools, own?: OwnPools }} [drivers] */
  constructor({ xo = new XoPools({}), pve = new PvePools({}), own = new OwnPools({}) } = {}) {
    this.xo = xo;
    this.pve = pve;
    this.own = own;
  }

  /**
   * Every token held, Xen Orchestra's and Proxmox's, keyed `owner address`,
   * or `owner address box` for one box's own Xen Orchestra user.
   * @returns {Map<string, { owner: string, record: import('./xo-pools.js').PoolRecord|import('./pve-pools.js').PveRecord }>}
   */
  get held() {
    /** @type {Map<string, { owner: string, record: import('./xo-pools.js').PoolRecord|import('./pve-pools.js').PveRecord }>} */
    const all = new Map();
    for (const [k, v] of this.xo.held) all.set(k, v);
    for (const [k, v] of this.pve.held) all.set(k, v);
    // This box's own machines are not among them: `held` is read for pools
    // and clusters with an address to dial (edge-watch.js, the console), and
    // the box itself is neither. `kindOf` and `report` are where it shows.
    return all;
  }

  /**
   * Whether this box holds anything a machine can be made from: a pool, a
   * cluster, or its own containers. What the sidecar asks before it looks
   * or reports, so a box making machines only out of itself still does both.
   */
  get holdsAny() {
    return this.xo.held.size > 0 || this.pve.held.size > 0 || this.own.held.size > 0;
  }

  /**
   * What each pool and cluster was last seen as, for edge-watch.js, which
   * reads whether this box reached it (`reachable`).
   */
  get seen() {
    /** @type {Map<string, any>} */
    const all = new Map();
    for (const [k, v] of this.xo.seen) all.set(k, v);
    for (const [k, v] of this.pve.seen) all.set(k, v);
    return all;
  }

  /**
   * Which kind a held key is, for words that name it: `sandbox` for this
   * box's own, `proxmox` for a Proxmox VE cluster's, `xo` for anything else.
   * @param {string} key
   */
  kindOf(key) {
    if (this.own.held.has(key)) return SANDBOX_KIND;
    return this.pve.held.has(key) ? 'proxmox' : 'xo';
  }

  /** @param {any[]} accounts */
  adopt(accounts) {
    // This box's own driver first, which takes nothing out: it notes who the
    // box is approved for, which is everybody in the answer. Then Proxmox,
    // which keeps its records and strips nothing; then Xen Orchestra's,
    // which strips every `hypervisor:` item before the hub.
    return this.xo.adopt(this.pve.adopt(this.own.adopt(accounts)));
  }

  report() {
    return [...this.xo.report(), ...this.pve.report(), ...this.own.report()];
  }

  async refresh() {
    await Promise.all([this.xo.refresh(), this.pve.refresh(), this.own.refresh()]);
  }

  /** @param {Parameters<XoPools['make']>[0]} ask */
  make(ask) {
    if (this.own.hasImage(ask.owner, ask.template)) return this.own.make(ask);
    return this.pve.hasImage(ask.owner, ask.template) ? this.pve.make(ask) : this.xo.make(ask);
  }

  /**
   * A LASTING MACHINE (protocol 32), made by the driver that saw the image.
   * Never on this box's own containers: a container is not a machine that
   * can run microVMs or join the fleet as a box of its own.
   *
   * @param {Parameters<XoPools['makeLasting']>[0]} ask
   */
  makeLasting(ask) {
    if (this.own.hasImage(ask.owner, ask.template)) {
      return Promise.resolve({ ok: false, text: 'A machine on one of your own machines is a container, so it can’t be a lasting machine. Nothing was made.' });
    }
    return this.pve.hasImage(ask.owner, ask.template) ? this.pve.makeLasting(ask) : this.xo.makeLasting(ask);
  }

  /** Removed by whichever of the person's pools and clusters has it. @param {Parameters<XoPools['removeLasting']>[0]} ask */
  removeLasting(ask) {
    return this.#either(ask.owner, () => this.xo.removeLasting(ask), () => this.pve.removeLasting(ask));
  }

  /**
   * Xen Orchestra's answer, unless it says the machine is not there and this
   * box holds a cluster of the person's too.
   *
   * @template {{ ok: boolean, notHere?: boolean, unreachable?: boolean }} R
   * @param {string} owner @param {() => Promise<R>} xo @param {() => Promise<R>} pve
   * @returns {Promise<R>}
   */
  async #either(owner, xo, pve) {
    if (!this.pve.holdsFor(owner)) return xo();
    const holdsXo = [...this.xo.held.values()].some((h) => h.owner === String(owner || '').toLowerCase());
    if (!holdsXo) return pve();
    const a = await xo();
    if (a.ok || !a.notHere) return a;
    const b = await pve();
    // NEITHER HAS IT: unreachable from either wins over "not there".
    return b.ok || b.unreachable || !a.unreachable ? b : a;
  }

  /**
   * This box's own answer, unless it says the machine is not one of its
   * containers (or its hub could not be asked) and there is anything else
   * to ask. If nothing else has the machine either, a hub that could not be
   * asked is the answer kept: "not there" from the rest does not make it so.
   *
   * @template {{ ok: boolean, notHere?: boolean, unreachable?: boolean }} R
   * @param {string} owner @param {() => Promise<R>} own @param {() => Promise<R>} rest
   * @returns {Promise<R>}
   */
  async #ownFirst(owner, own, rest) {
    if (!this.own.holdsFor(owner)) return rest();
    const a = await own();
    if (a.ok || !(a.notHere || a.unreachable)) return a;
    const who = String(owner || '').toLowerCase();
    const more = this.pve.holdsFor(who) || [...this.xo.held.values()].some((h) => h.owner === who);
    if (!more) return a;
    const b = await rest();
    return b.ok || !b.notHere || !a.unreachable ? b : a;
  }

  /** @param {Parameters<XoPools['handLogin']>[0]} ask */
  handLogin(ask) {
    return this.#ownFirst(
      ask.owner,
      () => /** @type {any} */ (this.own.handLogin(ask)),
      () => this.#either(ask.owner, () => this.xo.handLogin(ask), () => this.pve.handLogin(ask)),
    );
  }

  /** @param {Parameters<XoPools['control']>[0]} ask */
  control(ask) {
    return this.#ownFirst(
      ask.owner,
      () => /** @type {any} */ (this.own.control(ask)),
      () => this.#either(ask.owner, () => this.xo.control(ask), () => this.pve.control(ask)),
    );
  }

  /**
   * Where a tunnel from away dials: the pool or cluster at `address`, or,
   * naming `machine`, that machine's SSH (sshAddress), and only for this
   * person's.
   *
   * @param {string} owner @param {string} address @param {string|null} [machine]
   */
  consoleAddress(owner, address, machine = null) {
    if (machine) return this.xo.sshAddress(owner, address, machine) ?? this.pve.sshAddress(owner, address, machine);
    return this.xo.consoleAddress(owner, address) ?? this.pve.consoleAddress(owner, address);
  }

  /** @param {Parameters<XoPools['look']>[0]} ask */
  look(ask) {
    return this.xo.look(ask);
  }

  /** @param {Parameters<XoPools['act']>[0]} ask */
  act(ask) {
    return this.xo.act(ask);
  }

  /** Where a pool's or a cluster's edge routers are, by its own hypervisor. @param {string} key */
  edgeAddresses(key) {
    return this.pve.held.has(key) ? this.pve.edgeAddresses(key) : this.xo.edgeAddresses(key);
  }

  /** How much memory each of them has, as that look saw it. @param {string} key */
  edgeMemory(key) {
    return this.pve.held.has(key) ? this.pve.edgeMemory(key) : this.xo.edgeMemory(key);
  }
}
