// Sealing a repository token to the one runner that asked for it.
//
// WHY THIS EXISTS AT ALL. A runner asks for git credentials for one
// repository; a permanent box mints them; and the only path between the two is
// the coordinator, which this project treats as compromised (docs/trust.md,
// docs/security.md §4.1). Relaying the token in the clear would make the
// coordinator a place a minted token passes through, which is the thing the
// whole minting design is meant to avoid. So the runner makes a key pair for
// the request, the box encrypts the token to the public half, and the
// coordinator carries bytes it cannot open.
//
// WHY THE COORDINATOR CANNOT SWAP THE KEY. It carries the public key too, so
// on its own it could substitute one of its own. What stops that is the
// BINDING: a hash of the repository and the public key, which the runner puts
// into the AUDIENCE of the GitHub Actions job token it sends alongside. GitHub
// signs that token, so the box that mints checks the binding against the key
// and repository it was handed and refuses a mismatch. A coordinator that
// changes either one invalidates GitHub's signature over the pair; one that
// changes neither delivers something only the runner can read.
//
// WHAT IT IS: ECDH on P-256, HKDF-SHA-256, AES-256-GCM, with the binding as
// the additional data — the shape of HPKE's base mode, built from WebCrypto so
// the same file runs on a host and would run in a Worker. The sender's key is
// ephemeral too, one per seal, so nothing here is long-lived on either side.
//
// WHAT IT IS NOT: a defence against the runner. The runner is the person's
// own machine for the length of one job, and it is the thing the token is FOR.
//
// THE SAME CONSTRUCTION CARRIES A CLAUDE LOGIN, in both directions. A person
// deposits their `claude setup-token` sealed to the minter's long-lived
// deposit key, so the coordinator relaying it cannot read it; the minter keeps
// it sealed to that same key, under their GitHub account id; and hands it to
// their runner sealed to the runner's one-request key, bound to the job token
// exactly as a repository token is. src/fleet/minter/claude.js is that path.

import { toB64Url, fromB64Url } from './crypto.js';

/** HKDF's `info`, and the version of this whole construction. */
const INFO = 'fleetwright-mint/v1';

/** What every binding starts with, so a job token for this cannot be one for anything else. */
export const BINDING_PREFIX = 'fleetwright-mint:';

/**
 * An uncompressed P-256 public key, base64url without padding: 65 bytes is 87
 * characters, and nothing else is.
 */
export const SEAL_KEY_RE = /^[A-Za-z0-9_-]{87}$/;

const ECDH = /** @type {const} */ ({ name: 'ECDH', namedCurve: 'P-256' });
const enc = new TextEncoder();

/**
 * A key pair for one request. The private half never leaves the process that
 * made it and is not extractable, so it cannot be written anywhere by mistake.
 *
 * @returns {Promise<{ privateKey: CryptoKey, publicKey: string }>}
 */
export async function newSealKey() {
  const pair = /** @type {{ privateKey: CryptoKey, publicKey: CryptoKey }} */ (await crypto.subtle.generateKey(ECDH, false, ['deriveBits']));
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { privateKey: pair.privateKey, publicKey: toB64Url(raw) };
}

/**
 * The string a runner asks GitHub to put in its job token's audience, and the
 * additional data the token is sealed under.
 *
 * The repository is lowercased because GitHub treats `Acme/App` and `acme/app`
 * as one repository, and a binding that did not would refuse a clone for its
 * capitalisation.
 *
 * THE FLEET, WHEN THERE IS ONE (protocol 27, CONTRACT-T §3.5). One minting
 * Worker serves every fleet on a coordinator, and which accounts it mints into
 * is decided per fleet. So a runner that knows its fleet's id puts it in the
 * hashed line, and the minter learns whose list to use from GitHub's signature
 * over it rather than from the coordinator, which could otherwise name another
 * fleet's. It joins the line only when given: without it the line, and so
 * every audience a runner older than 27 asks for, is byte for byte what it
 * was (test/fixtures/mint-binding.json). The line with it has four parts and
 * the one without three, and no part can hold a newline, so neither is ever
 * the other. A fleet that is not an id is a caller's mistake and throws,
 * rather than binding a job to a fleet no minter will ever be told.
 *
 * @param {{ fleet?: string|null, repo: string, key: string }} what
 * @returns {Promise<string>}
 */
export async function bindingFor({ fleet = null, repo, key }) {
  // FLEET_ID_RE in protocol/intents.js, written out because that file
  // imports this one.
  if (fleet !== null && fleet !== undefined && fleet !== '' && !/^[a-z0-9]{20}$/.test(String(fleet))) {
    throw new TypeError('a binding names a fleet by its id: 20 lower-case letters and digits');
  }
  const line = fleet ? `${INFO}\n${fleet}\n${String(repo).toLowerCase()}\n${key}` : `${INFO}\n${String(repo).toLowerCase()}\n${key}`;
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(line));
  return BINDING_PREFIX + toB64Url(new Uint8Array(digest));
}

/** What a job token asking for its owner's Claude login carries as its audience. */
export const CLAUDE_BINDING_PREFIX = 'fleetwright-claude:';

/**
 * The audience for a runner's ask for its owner's Claude login: the same
 * trick as `bindingFor`, with no repository, because a Claude login is not
 * for one. A distinct prefix and a distinct line in the hash, so a job token
 * minted for a repository token can never be presented for a Claude login, or
 * the other way round.
 *
 * @param {string} key
 * @returns {Promise<string>}
 */
export async function claudeBindingFor(key) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(`${INFO}\nclaude-login\n${key}`));
  return CLAUDE_BINDING_PREFIX + toB64Url(new Uint8Array(digest));
}

/** A device's GitHub sign-in or renewal, sealed on its way to the minter. */
export const GITHUB_REQUEST_AAD = 'fleetwright-github-request/v1';

/** The GitHub token the minter got for a device, sealed on its way back. */
export const GITHUB_REPLY_AAD = 'fleetwright-github-reply/v1';

/**
 * An admin's proof that a GitHub organization is theirs to add to a fleet of
 * its own (minter/org-proof.js), sealed so the coordinator that relays it
 * cannot use the code inside.
 */
export const ORG_PROOF_AAD = 'fleetwright-org-proof/v1';

/** The additional data a Claude login is sealed under on its way INTO the minter. */
export const DEPOSIT_AAD = 'fleetwright-claude-deposit/v1';

/**
 * A Claude token a machine made with `claude setup-token`, sealed on its way
 * back to the phone that asked for it, which then deposits it like a pasted one.
 */
export const SETUP_TOKEN_AAD = 'fleetwright-setup-token/v1';

/**
 * What a hypervisor admin sign-in is sealed under: the job and the address, so
 * a sealed sign-in for one setup cannot be replayed into another, or pointed
 * at a different Xen Orchestra. The phone builds the same string.
 * See src/fleet/host/xo-setup.js and docs/hypervisors.md.
 *
 * @param {string} job
 * @param {string} address
 */
export function xosetupAad(job, address) {
  return `fleetwright-xosetup/v1:${job}:${address}`;
}

/**
 * What the limited user's token is sealed under on its way back from the
 * machine that ran the setup to the phone that asked for it: the same job and
 * address, under its own name, so the sign-in going one way and the token
 * coming back can never be taken for each other. The phone builds the same
 * string. The machine keeps none of it (src/fleet/host/xo-setup.js, hand-off).
 *
 * @param {string} job
 * @param {string} address
 */
export function xosetupHandoffAad(job, address) {
  return `fleetwright-xosetup-handoff/v1:${job}:${address}`;
}

/**
 * What a pool's inventory is sealed under on its way from the machine to the
 * phone changing its policy, and what the person's choice is sealed under on
 * its way back. Each its own name over the same job and address, so none of
 * the four messages one job carries can stand in for another.
 * src/fleet/host/xo-setup.js, the policy job.
 *
 * @param {string} job
 * @param {string} address
 */
export function xosetupInventoryAad(job, address) {
  return `fleetwright-xosetup-inventory/v1:${job}:${address}`;
}

/** @param {string} job @param {string} address */
export function xosetupPolicyAad(job, address) {
  return `fleetwright-xosetup-policy/v1:${job}:${address}`;
}

/**
 * What the key a box reads a pool's edge routers with is sealed under on its
 * way from the policy job to the phone, which keeps it in the person's vault
 * with the pool's token (src/fleet/host/edge-credentials.js). Its own name
 * over the same job and address, as each of the job's messages has.
 *
 * @param {string} job
 * @param {string} address
 */
export function xosetupWatchAad(job, address) {
  return `fleetwright-xosetup-watch/v1:${job}:${address}`;
}

/**
 * What a reconnect's outcome is sealed under on its way from the machine to
 * the phone that asked for it: each server, what it was, what was done to it
 * and what it is now, and the pools the admin session sees at the end. Server
 * names and host addresses travel only like this; the plain progress says
 * counts and the address. Its own name over the same job and address, as each
 * of a job's messages has. src/fleet/host/xo-setup.js, the reconnect job; the
 * phones build the same string.
 *
 * @param {string} job
 * @param {string} address
 */
export function xosetupReconnectAad(job, address) {
  return `fleetwright-xosetup-reconnect/v1:${job}:${address}`;
}

/**
 * What a reconnect's admin sign-in is sealed under on its way to the machine:
 * a name of its own, so a machine too old to know a reconnect cannot open it,
 * where under the setup's name it opened and was run as a whole setup. The
 * begin reply's `can` says which a machine knows (`reconnect-signin`), and
 * nothing signs `can`, so a relay that adds the word to an older machine's
 * reply gets that machine a seal it cannot open, and no more. The machine
 * opens anything under it only as a reconnect. src/fleet/host/xo-setup.js,
 * run; the phones build the same string.
 *
 * @param {string} job
 * @param {string} address
 */
export function xosetupReconnectSigninAad(job, address) {
  return `fleetwright-xosetup-reconnect-signin/v1:${job}:${address}`;
}

/**
 * What a policy change's admin sign-in is sealed under on its way to the
 * machine, for the reason the reconnect's has a name of its own (above): a
 * machine from before policy changes opens the setup's name, ignores the
 * purpose, and runs a whole setup with the sign-in, which resets the pool's
 * resource set to defaults. `can` lists `policy-signin` where this is known,
 * and a relay that adds the word to an older machine's reply gets it a seal
 * it cannot open. The machine opens anything under it only as a policy
 * change. src/fleet/host/xo-setup.js, run; the phones build the same string.
 *
 * @param {string} job
 * @param {string} address
 */
export function xosetupPolicySigninAad(job, address) {
  return `fleetwright-xosetup-policy-signin/v1:${job}:${address}`;
}

/**
 * What an install's passwords are sealed under: the pool master's root
 * password and the admin password the person chose for the Xen Orchestra the
 * machine installs, for one job at one pool master. Its own name, so a sealed
 * root password can never be opened as a setup's sign-in, or the other way
 * round. src/fleet/host/xo-deploy.js; the phone builds the same string.
 *
 * @param {string} job
 * @param {string} address  the pool master's, as the job was begun with
 */
export function xodeployAad(job, address) {
  return `fleetwright-xodeploy/v1:${job}:${address}`;
}

/**
 * What a phone seals the pool master's root password and Xen Orchestra's
 * address under, for adding the reconnect watchdog to a Xen Orchestra that
 * predates it (XOWATCHDOG_STEPS). Its own name, so the root password sealed
 * for this can never be opened as an install's, which would also make a VM.
 *
 * @param {string} job
 * @param {string} address  the pool master's, as the job was begun with
 */
export function xowatchdogAad(job, address) {
  return `fleetwright-xowatchdog/v1:${job}:${address}`;
}

/**
 * What a phone seals a Proxmox VE node's root password and its reply key
 * under, for setup through a machine of the fleet (src/fleet/host/pve-setup.js).
 * Its own name, so a root password sealed for this can never be opened as an
 * install's or a watchdog's, which would do something else with it.
 *
 * @param {string} job
 * @param {string} address  the node's, as the job was begun with
 */
export function pvesetupAad(job, address) {
  return `fleetwright-pvesetup/v1:${job}:${address}`;
}

/**
 * What the line is sealed under on its way back from that machine to the
 * phone: the same job and address under its own name, so the password going
 * one way and the line coming back can never be taken for each other.
 *
 * @param {string} job
 * @param {string} address
 */
export function pvesetupHandoffAad(job, address) {
  return `fleetwright-pvesetup-handoff/v1:${job}:${address}`;
}

/**
 * What a pool's page is sealed under on its way from the box that read it to
 * the phone away from home that asked (`xolook`): the address, so the answer
 * for one pool cannot be shown as another's. There is no job to bind to; the
 * key is the phone's, made for this one look and thrown away after it, which
 * is what makes an old answer unopenable. src/fleet/host/xo-pools.js, `look`;
 * the phones build the same string.
 *
 * @param {string} address
 */
export function xolookAad(address) {
  return `fleetwright-xolook/v1:${address}`;
}

/**
 * The additional data a Claude login is kept under AT REST in the minter: the
 * GitHub account it belongs to. A stored row moved under another account does
 * not open, so storage that could be rearranged still could not hand one
 * person's login to another person's runner.
 *
 * @param {string} userId  GitHub's numeric user id, as a string
 */
export function atRestAad(userId) {
  return `fleetwright-claude-login/v1\n${userId}`;
}

/** A person's request to their vault, sealed on its way to the minter (src/fleet/minter/vault.js). */
export const VAULT_REQUEST_AAD = 'fleetwright-vault-request/v1';

/** The vault's answer to that person, sealed to the key their device made for it. */
export const VAULT_REPLY_AAD = 'fleetwright-vault-reply/v1';

/** What a box was approved to hold, sealed to the key the box made for that one request. */
export const VAULT_BOX_AAD = 'fleetwright-vault-box/v1';

/**
 * What a box says of an engine sign-in, the page and the code and who is
 * signed in, sealed to the key the asking phone made for that one request
 * (src/fleet/host/sidecar.js, #signAnswer; docs/engines.md, "Signing in on
 * the machine"). The phones build the same string.
 */
export const ENGINE_SIGNIN_AAD = 'fleetwright-engine-signin/v1';

/** The minter's own keys, sealed once to the operator's key so they can be kept outside it (src/fleet/minter/backup.js). */
export const MINTER_EXPORT_AAD = 'fleetwright-minter-export/v1';

/** A copy of the minter's rows in R2, sealed to its own deposit key (src/fleet/minter/backup.js). */
export const MINTER_BACKUP_AAD = 'fleetwright-minter-backup/v1';

/**
 * The additional data a vault item is kept under AT REST: whose it is and
 * which it is, so a row moved under another account, or one item copied over
 * another, does not open.
 *
 * @param {string} userId  GitHub's numeric user id @param {string} name  the item
 */
export function vaultAtRestAad(userId, name) {
  return `fleetwright-vault/v1\n${userId}\n${name}`;
}

/**
 * A long-lived key pair for the minter to be deposited to: the private half as
 * a JWK, which is what goes into the Worker secret, and the public half in the
 * same 87-character form every seal key here takes, which is what a depositor
 * pins. Extractable on purpose, and ONLY here: this is the one key that has to
 * be written down, once, by the operator making it.
 *
 * @returns {Promise<{ secret: string, publicKey: string }>}
 */
export async function newDepositKey() {
  const pair = /** @type {{ privateKey: CryptoKey, publicKey: CryptoKey }} */ (await crypto.subtle.generateKey(ECDH, true, ['deriveBits']));
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { secret: JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d }), publicKey: toB64Url(raw) };
}

/**
 * The minter's deposit key, from the JWK `newDepositKey` wrote. Its public
 * half is derived from the private half rather than configured beside it, so
 * the key a depositor is told to pin cannot drift from the key that opens what
 * they send.
 *
 * @param {string} secret
 * @returns {Promise<{ privateKey: CryptoKey, publicKey: string }>}
 */
export async function importDepositKey(secret) {
  /** @type {any} */
  let jwk;
  try {
    jwk = JSON.parse(String(secret || ''));
  } catch {
    throw new Error('the deposit key is not JSON; it is the JWK scripts/minter-deposit-key.mjs printed');
  }
  if (jwk?.kty !== 'EC' || jwk?.crv !== 'P-256' || typeof jwk?.d !== 'string') {
    throw new Error('the deposit key is not a P-256 private key');
  }
  const privateKey = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d }, ECDH, false, ['deriveBits']);
  const pub = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, ECDH, true, []);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pub));
  return { privateKey, publicKey: toB64Url(raw) };
}

/**
 * @param {CryptoKey} privateKey @param {CryptoKey} publicKey @param {Uint8Array} salt
 * @returns {Promise<CryptoKey>}
 */
async function aeadKey(privateKey, publicKey, salt) {
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256);
  const ikm = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: /** @type {any} */ (salt), info: enc.encode(INFO) },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** @param {string} key */
function importPublic(key) {
  if (!SEAL_KEY_RE.test(String(key))) throw new Error('not a P-256 public key');
  return crypto.subtle.importKey('raw', /** @type {any} */ (fromB64Url(key)), ECDH, false, []);
}

/**
 * Whether something can be sealed to `key`: a point on P-256, and not only a
 * string of the right length, which is all SEAL_KEY_RE can say. For whoever
 * must refuse a key before doing the work its answer would be sealed for.
 *
 * @param {unknown} key
 */
export async function canSealTo(key) {
  try {
    await importPublic(String(key));
    return true;
  } catch {
    return false;
  }
}

/**
 * Encrypt `payload` so that only the holder of `to`'s private half can read it.
 *
 * @param {{ to: string, aad: string, payload: Record<string, unknown> }} args
 * @returns {Promise<{ epk: string, iv: string, ct: string }>}
 */
export async function seal({ to, aad, payload }) {
  const recipient = await importPublic(to);
  const eph = /** @type {{ privateKey: CryptoKey, publicKey: CryptoKey }} */ (await crypto.subtle.generateKey(ECDH, true, ['deriveBits']));
  const epk = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  // The salt is both public keys, so a key derived for one pair can never be
  // the key for another.
  const key = await aeadKey(eph.privateKey, recipient, concat(epk, fromB64Url(to)));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(aad) },
    key,
    enc.encode(JSON.stringify(payload)),
  );
  return { epk: toB64Url(epk), iv: toB64Url(iv), ct: toB64Url(new Uint8Array(ct)) };
}

/**
 * Decrypt what `seal` produced. Throws on anything that does not open under
 * this key and this binding — a changed byte, a different repository, a key
 * somebody substituted — because a token that arrived tampered is not one to
 * hand to git.
 *
 * @param {{ privateKey: CryptoKey, publicKey: string, aad: string, sealed: { epk?: unknown, iv?: unknown, ct?: unknown } }} args
 * @returns {Promise<Record<string, any>>}
 */
export async function open({ privateKey, publicKey, aad, sealed }) {
  const epk = String(sealed?.epk || '');
  const iv = fromB64Url(String(sealed?.iv || ''));
  const ct = fromB64Url(String(sealed?.ct || ''));
  if (iv.length !== 12 || !ct.length) throw new Error('not a sealed token');
  const key = await aeadKey(privateKey, await importPublic(epk), concat(fromB64Url(epk), fromB64Url(publicKey)));
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: /** @type {any} */ (iv), additionalData: enc.encode(aad) },
    key,
    /** @type {any} */ (ct),
  );
  return JSON.parse(new TextDecoder().decode(plain));
}

/** @param {Uint8Array} a @param {Uint8Array} b */
function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}
