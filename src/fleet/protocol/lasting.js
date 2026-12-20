// A LASTING MACHINE (protocol 32, docs/hypervisors.md "A lasting machine"): a
// VM made from the phone on the person's own Proxmox VE cluster or Xen
// Orchestra pool, with nested virtualization on, that joins the fleet as an
// ordinary box with a join token and stays until it is removed.
//
// WHAT THE COORDINATOR, THE BOX AND BOTH PHONES MUST AGREE ON lives here: the
// verb's version, the name a machine may have, its sizes, the tag and the VM
// name it carries on its hypervisor, and the words a box may use in its
// report. A box's report is its own word, so the coordinator holds every
// field of it to these shapes and drops what does not fit (C-5: a field left
// out is cannot tell, never a default).
//
// WHY A VERB OF ITS OWN and not a `provision` parameter: `provision` means a
// temporary machine with a ticket, destroyed when its job ends, and that
// meaning is append-only (test/protocol-appendonly.test.js). A lasting
// machine is the opposite on each count, is signed-only and never delegated,
// and takes a join token rather than a ticket.

/** The first protocol whose boxes make and remove lasting machines. */
export const LASTING_PROTOCOL = 32;

/** The tag on a lasting machine, on either hypervisor, beside nothing a sweep reads. */
export const LASTING_TAG = 'fleetwright-lasting';

/**
 * A LASTING MACHINE'S NAME: its host id in the fleet, its host name inside,
 * and its VM's name on the hypervisor after `fw-pve-` or `fw-xo-`. So a DNS
 * label, lowercase, at most 31 characters, and never one of the shapes the
 * fleet gives its own machines (`holder-…`, `vm-…`, `gha-…`), which other
 * code reads a name for.
 */
export const LASTING_NAME_RE = /^(?!(?:holder|vm|gha)-)[a-z0-9](?:[a-z0-9-]{0,29}[a-z0-9])?$/;

/**
 * THE SIZES ONE MAY HAVE: whole vCPUs and GiB. The disk's floor is the
 * image's own size, which only the box knows; this is the protocol's.
 */
export const LASTING_LIMITS = Object.freeze({
  cpus: Object.freeze({ min: 1, max: 16 }),
  memory: Object.freeze({ min: 2, max: 64 }),
  disk: Object.freeze({ min: 16, max: 2048 }),
});

/** How long the join token a lasting machine is made with lives, in hours. */
export const LASTING_TOKEN_HOURS = 1;

/**
 * Its VM's name on the hypervisor, as a pool's own machine's is named
 * (holder-join.js, holderVmName): which hypervisor marked first, then the
 * fleet name.
 *
 * @param {string} kind  `proxmox`, or anything else for Xen Orchestra
 * @param {string} name
 */
export function lastingVmName(kind, name) {
  return `${kind === 'proxmox' ? 'fw-pve-' : 'fw-xo-'}${name}`;
}

/**
 * The fleet name back from a VM's name on the hypervisor, or null for a VM
 * named any other way, which is never taken for a lasting machine.
 *
 * @param {unknown} vmName @param {string} kind
 */
export function lastingOfVm(vmName, kind) {
  const prefix = kind === 'proxmox' ? 'fw-pve-' : 'fw-xo-';
  const s = String(vmName ?? '');
  if (!s.startsWith(prefix)) return null;
  const name = s.slice(prefix.length);
  return LASTING_NAME_RE.test(name) ? name : null;
}

/**
 * WHETHER AN IMAGE'S MACHINES CAN HAVE NESTED VIRTUALIZATION, as the box that
 * looked measured it: `yes`, `no`, or null for cannot tell. And why not:
 *
 *   node_off     Proxmox: the node the image is on had it off when the
 *                cluster was last set up
 *   not_checked  Proxmox: the cluster was set up before the setup measured it
 *   no_hvm       Xen Orchestra: a host in the pool has no hardware
 *                virtualization
 */
export const NESTED_STATES = Object.freeze(['yes', 'no']);
export const NESTED_WHY = Object.freeze(['node_off', 'not_checked', 'no_hvm']);

/**
 * WHY A HYPERVISOR'S PAGE OFFERS NO "Make a lasting machine", in the
 * coordinator's words (core.js hypervisorsFor, `lastingWhy`). Each is a line
 * on the phone; null is that it is offered.
 */
export const LASTING_WHY = Object.freeze(['outdated', 'unreachable', 'nested_off', 'nested_unknown', 'no_hvm', 'no_image']);

/** Where a lasting machine's network is: behind the edge router, behind the cluster's firewall, or on a network the person chose. */
export const LASTING_BEHIND = Object.freeze(['edge', 'fence', 'chosen']);

/**
 * WHETHER A BOX CAN RUN MICROVMS, as it measured from inside (src/core/kvm.js):
 * the hub opened /dev/kvm as its own user and asked KVM for a virtual
 * machine. And why not, when it could not.
 */
export const KVM_STATES = Object.freeze(['available', 'unavailable']);
export const KVM_WHY = Object.freeze(['platform', 'no_cpu', 'no_module', 'no_access', 'no_vm']);

/** A Proxmox node's name, as the setup reports it. */
const NODE_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/;

/**
 * One lasting machine as a box reported it (health `xo[].lasting[]`), held to
 * its shape: every field its own value or null, and null for the whole when
 * the name is not one.
 *
 * @param {any} m
 * @returns {{ name: string, state: string|null, cpus: number|null, memory: number|null, disk: number|null, network: string|null, behind: string|null, node: string|null, vmid: number|null, madeAt: number|null }|null}
 */
export function lastingMachineShape(m) {
  if (!m || typeof m !== 'object' || !LASTING_NAME_RE.test(String(m.name))) return null;
  const whole = (/** @type {unknown} */ v, /** @type {number} */ max) => (Number.isSafeInteger(v) && /** @type {number} */ (v) >= 0 && /** @type {number} */ (v) <= max ? /** @type {number} */ (v) : null);
  return {
    name: String(m.name),
    state: typeof m.state === 'string' && m.state ? m.state.slice(0, 20) : null,
    cpus: whole(m.cpus, 1024),
    // Bytes, as the hypervisor counts them: at most four tebibytes of memory and a pebibyte of disk.
    memory: whole(m.memory, 4 * 1024 ** 4),
    disk: whole(m.disk, 1024 ** 5),
    network: typeof m.network === 'string' && m.network ? m.network.slice(0, 80) : null,
    behind: LASTING_BEHIND.includes(m.behind) ? m.behind : null,
    node: typeof m.node === 'string' && NODE_RE.test(m.node) ? m.node : null,
    vmid: Number.isInteger(m.vmid) && m.vmid >= 100 && m.vmid <= 999_999_999 ? m.vmid : null,
    madeAt: typeof m.madeAt === 'number' && Number.isFinite(m.madeAt) && m.madeAt > 0 ? m.madeAt : null,
  };
}

/**
 * What a box said of an image's nested virtualization, held to its words.
 *
 * @param {any} i  an image as a box reported it
 * @returns {{ nested: 'yes'|'no'|null, nestedWhy: string|null, nestedNode: string|null, nestedVendor: 'intel'|'amd'|null }}
 */
export function nestedOf(i) {
  return {
    nested: NESTED_STATES.includes(i?.nested) ? i.nested : null,
    nestedWhy: NESTED_WHY.includes(i?.nestedWhy) ? i.nestedWhy : null,
    nestedNode: typeof i?.nestedNode === 'string' && NODE_RE.test(i.nestedNode) ? i.nestedNode : null,
    nestedVendor: i?.nestedVendor === 'intel' || i?.nestedVendor === 'amd' ? i.nestedVendor : null,
  };
}

/**
 * WHERE A LASTING MACHINE WAS MADE, as a join token carries it to the host it
 * admits (join-tokens.js, hosts.js), held to its shape, or null.
 * @param {unknown} v
 * @returns {{ kind: 'proxmox'|'xo', address: string }|null}
 */
export function madeOnShape(v) {
  const o = /** @type {any} */ (v);
  if (!o || typeof o !== 'object' || (o.kind !== 'proxmox' && o.kind !== 'xo') || typeof o.address !== 'string' || !o.address || o.address.length > 260) return null;
  return { kind: o.kind, address: o.address };
}
