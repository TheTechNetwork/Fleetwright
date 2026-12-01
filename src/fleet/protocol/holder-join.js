// How a pool's own machine asks to join, as every party computes it: the box
// that makes the machine, the machine itself, the coordinator that keeps the
// request, and the phone that approves it. docs/hypervisors.md, "A machine of
// its own".
//
// ASKED FOR: "Should it ask us for a pin we request it from the app it gets
// Face ID", after a holder sat running for hours outside the fleet: the pin it
// was booted with lasted ten minutes, and its first boot took longer.
//
// THE PHONE MAKES THE SECRET, when it starts the policy job, and seals it to
// the box running the job with the rest of the person's choice. The box puts
// it on the machine's cloud-init drive. The machine proves its request with it
// (`proofOf`), and the PHONE checks that proof before it asks for Face ID: the
// coordinator relays the request and never has the secret, so a coordinator
// that offered a key of its own under the holder's name has no proof to offer
// with it. That is the comparison docs/vault.md asks a person to make by eye
// for an ordinary box, made by the phone, because nobody can run a command on
// this machine to compare with.
//
// The same message and the same vector are in Fleet.swift and Fleet.kt, held
// to this file by test/fixtures/parity/holder-join.json.

/** The secret the phone makes: 32 random bytes, hex. */
export const HOLDER_SECRET_RE = /^[0-9a-f]{64}$/;
/** A proof: HMAC-SHA-256, hex. */
export const HOLDER_PROOF_RE = /^[0-9a-f]{64}$/;
/** The name the coordinator gives a pool's own machine. */
export const HOLDER_ID_RE = /^holder-[0-9a-f]{6}$/;

/**
 * WHAT A POOL'S OWN MACHINE IS CALLED ON ITS HYPERVISOR: its fleet name with
 * the hypervisor's mark before it, `fw-xo-holder-d27a71` in Xen Orchestra and
 * `fw-pve-holder-e3352d` on Proxmox VE. Asked for by the owner, who could not
 * tell which VM on a hypervisor was which holder in the fleet: a bare
 * `holder-…` among a hypervisor's VMs said neither that Fleetwright made it
 * nor which kind of hypervisor it held. Only the hypervisor's display name
 * changes: the fleet name, the machine's hostname and everything the fleet
 * calls it stay `holder-…`, the name the coordinator gave and the pin was
 * bound to. docs/hypervisors.md, "A machine of its own".
 */
export const HOLDER_VM_PREFIX = Object.freeze({ xo: 'fw-xo-', proxmox: 'fw-pve-' });

/**
 * The VM's name for a fleet name, on that kind of hypervisor.
 *
 * @param {string} hostId @param {'xo'|'proxmox'} kind
 */
export function holderVmName(hostId, kind) {
  if (!HOLDER_ID_RE.test(hostId)) throw new Error(`${hostId} is not a name the coordinator gives a pool's own machine`);
  return `${HOLDER_VM_PREFIX[kind]}${hostId}`;
}

/**
 * THE FLEET NAME OF A HOLDER'S VM, from either name it can have: the bare
 * `holder-…` every one was made with before the convention, and the
 * hypervisor's own form since. Null for anything else, which is a label
 * somebody gave it and never a host the fleet may retire by: a removed
 * report carries the fleet name and nothing else (core.js, #onHolderRemoved).
 * The other hypervisor's mark is not this one's: `fw-pve-` on a Xen
 * Orchestra VM is a label too.
 *
 * @param {unknown} name @param {'xo'|'proxmox'} kind
 * @returns {string|null}
 */
export function holderOfVm(name, kind) {
  const s = String(name ?? '');
  const bare = s.startsWith(HOLDER_VM_PREFIX[kind]) ? s.slice(HOLDER_VM_PREFIX[kind].length) : s;
  return HOLDER_ID_RE.test(bare) ? bare : null;
}
/** The whole SHA-256 of a box key, hex (src/fleet/minter/vault.js, boxKeyHash). */
export const KEY_HASH_RE = /^[0-9a-f]{64}$/;

/**
 * What the proof is a MAC over: the name, the Xen Orchestra it holds and the
 * whole hash of its key, so a proof for one key under one name for one pool is
 * a proof of nothing else.
 *
 * @param {{ hostId: string, address: string, keyHash: string }} parts
 */
export function proofMessage({ hostId, address, keyHash }) {
  return `fleetwright-holder-join/1\n${hostId}\n${address}\n${keyHash}`;
}

/**
 * The proof, through WebCrypto so the coordinator's bundle could compute it
 * too (it never has the secret to).
 *
 * @param {string} secretHex @param {{ hostId: string, address: string, keyHash: string }} parts
 */
export async function proofOf(secretHex, parts) {
  if (!HOLDER_SECRET_RE.test(secretHex)) throw new Error('that is not a holder secret');
  const raw = new Uint8Array((secretHex.match(/../g) ?? []).map((h) => parseInt(h, 16)));
  const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(proofMessage(parts))));
  return [...mac].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The whole SHA-256 of a P-256 key, hex, over `{"crv","kty","x","y"}` in that
 * order: what the vault files a grant under and the proof is made over, its
 * first sixteen the fingerprint a person reads (src/fleet/crypto.js).
 *
 * @param {{ kty: string, crv: string, x: string, y: string }} key
 */
export async function keyHashOf(key) {
  const canonical = JSON.stringify({ crv: key.crv, kty: key.kty, x: key.x, y: key.y });
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical)));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}
