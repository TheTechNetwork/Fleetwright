// The minting Worker: the GitHub App's private key, the deposit key people
// seal their Claude logins to, and the logins themselves.
//
//   cd worker && npx wrangler deploy --config wrangler.minter.toml
//
// A SEPARATE SCRIPT FROM THE COORDINATOR, for the reason the demo is one: the
// security boundary is what is in scope. The coordinator is internet-facing and
// this project treats it as compromised, so the key that mints for every
// installation of the App does not live in it. It lives here, in a Worker with
// no public route — wrangler.minter.toml sets no routes and turns workers.dev
// off — reached only by the coordinator's service binding.
//
// What the coordinator can ask is a few narrow things, and this Worker checks
// each against GitHub rather than against the coordinator's word:
//
//   POST /mint            a repository token for a runner (src/fleet/minter/answer.js)
//   POST /runner-repo     can a runner be started from this repository, asked
//                         as the App, so setting one needs no permanent box
//   POST /linked-repo     the same for any role of a linked repository —
//                         archive, runners or templates — and for the private
//                         roles only within FLEETWRIGHT_GITHUB_MINT_OWNERS
//   POST /github/token    a device finishing or renewing its own GitHub
//                         sign-in, with the client secret that stays here
//                         (src/fleet/minter/github.js)
//   POST /claude/key      the key a person seals a Claude login to
//   POST /claude/deposit  a person deposits, replaces or forgets theirs
//   POST /claude/login    a runner asks for its owner's (src/fleet/minter/claude.js)
//   POST /claude/check    every kept Claude sign-in asked after, and those
//                         Anthropic has ended named once, for their people
//                         to be told (src/fleet/minter/claude-login.js)
//   POST /vault/device    a person reads or changes their vault, sealed on
//                         their own device (src/fleet/minter/vault.js)
//   POST /vault/box       a box asks for what its people approved it to hold,
//                         signed with the box's own key, beside the
//                         coordinator's list of who is still in the fleet
//   POST /vault/keys      a box asks for the signing keys people listed, to
//                         check the intents it is sent against; the answer is
//                         signed with this Worker's signing key
//                         (docs/signed-intents.md)
//   POST /vault/key-held  whether a signing key is one a person listed, for
//                         the coordinator checking an operator grant
//   POST /relocate        a move of the fleet the coordinator names to that
//                         fleet's own address under FLEETWRIGHT_TENANT_DOMAIN,
//                         signed with the same key, which every box pinned
//                         (src/fleet/protocol/relocate.js)
//   POST /owners/prove    a fleet of its own mints into one more organization,
//                         proven here: an admin's fresh GitHub sign-in, sealed
//                         to the deposit key by their phone and relayed by the
//                         coordinator unopened (src/fleet/minter/org-proof.js)
//   POST /owners/remove   or one fewer, as its admins decided
//   POST /owners/set      made empty, when the operator makes the fleet, and
//                         only for a fleet with no list yet (one with a list
//                         keeps it); a list with anything in it is refused,
//                         as is /owners/add:
//                         an organization is added only with its proof
//                         (src/fleet/minter/answer.js, changeOwners); never
//                         the legacy fleet, whose list is the setting
//   POST /fleet/forget    a fleet of its own that was deleted: its list, its
//                         organization's tree and its agents' vaults
//
// ONE THING ON THE INTERNET, and it is a public key:
//
//   GET /.well-known/fleetwright-minter   the deposit key's public half, and
//                                         the signing key's
//
// And, only while the operator has set FLEETWRIGHT_MINTER_EXPORT_TO and asks
// with the `x-fleetwright-export: keys` header, the keys themselves sealed to
// that key, once, to keep them in Secrets Store (src/fleet/minter/backup.js).
//
// The deploy routes that one path of the fleet's own hostname here
// (.github/workflows/worker.yml), and a route runs before the coordinator's
// Custom Domain on the same hostname, so the coordinator never sees the
// request and cannot answer it with a key of its own. That is what lets a
// phone or `fleetwright-claude-login` find the key to seal to from the fleet's
// address alone, with nobody pasting a pin. Every other path is still only
// what the coordinator's service binding sends, and still POST.
//
// WHICH FLEET IS ASKING, where a coordinator holds several (CONTRACT-T §3.5):
// the coordinator names its own on every call, in the `x-fleetwright-fleet`
// header its Worker hands a fleet's object, and this Worker reads whose
// repositories that fleet's runners may be minted into from rows of its own
// (src/fleet/minter/answer.js, fleetOwners). For a mint that name is checked
// against the fleet the runner's job token binds; for the rest, a runner's
// Claude login included, whose binding names no fleet, it is the
// coordinator's word, as its list of who is in the fleet is: one that names
// another fleet is answered by that fleet's list, which a mint, bound to its
// own fleet, never is. No header is a coordinator holding one fleet, and
// everything is as it was.
//
// AND WHOSE ORGANIZATION A VAULT REQUEST READS: each fleet keeps a tree of
// its own here (src/fleet/minter/org.js, orgStore), so the header is passed
// on to the object with every vault request, and the legacy fleet, or no
// header, reads the rows that were here before there were fleets.
//
// The logins are kept in a Durable Object of this Worker's own, `LOGINS`,
// which no other script is bound to, and kept sealed to the deposit key, which
// the same object makes the first time it is asked and keeps beside them
// (`depositSecret` below). FLEETWRIGHT_MINTER_DEPOSIT_KEY, when set, is used
// instead: a fleet that made one by hand keeps it.

import { answerMintRequest, fleetOwners, fleetStanding, changeOwners, mismatchText, OWNERS_PREFIX, LEGACY_FLEET_ROW } from '../../src/fleet/minter/answer.js';
import { ORG_ADMINS_ROW, ORG_MEMBER_PREFIX, orgAdminsRow } from '../../src/fleet/minter/org.js';
import { answerDeposit, answerLogin, depositKeyAnswer } from '../../src/fleet/minter/claude.js';
import { answerGithubToken, SIGNIN_PREFIX } from '../../src/fleet/minter/github.js';
import { answerOrgProof, ORG_TEXT } from '../../src/fleet/minter/org-proof.js';
import { answerVaultDevice, answerVaultBox, answerVaultKeys, answerKeyHeld, answerClaudeFresh, answerClaudeCheck, forgetFleetTree } from '../../src/fleet/minter/vault.js';
import { generateKeyPair, sign } from '../../src/fleet/crypto.js';
import { moveFields, moveInput, MOVE_ORIGIN_RE, MOVE_WINDOW_MAX_MS } from '../../src/fleet/protocol/relocate.js';
import { forgetInput } from '../../src/fleet/protocol/forget-fleet.js';
import { importAppKey, checkRunnerRepoForApp, checkLinkedRepoForApp } from '../../src/core/repo-tokens.js';
import { importDepositKey, newDepositKey } from '../../src/fleet/seal.js';
import { storedSecret, snapshot, latestCopy, exportKeys, BACKUP_AFTER_MS, BACKUP_WARN_BYTES } from '../../src/fleet/minter/backup.js';
import { signerRoutes, SIGNER_VERBS } from '../../src/fleet/minter/sign-page.js';
import { VERBS } from '../../src/fleet/protocol/intents.js';
import { FLEET_HEADER, readFleetHeader } from '../../src/fleet/coordinator/tenants.js';

/** A request is a repository or a login, a job token and a public key. Anything bigger is not one. */
const MAX_BODY = 16 * 1024;

/** Everything this Worker answers. */
const ROUTES = ['/mint', '/runner-repo', '/linked-repo', '/github/token', '/claude/key', '/claude/deposit', '/claude/login', '/claude/check', '/vault/device', '/vault/box', '/vault/keys', '/vault/key-held', '/relocate', '/owners/prove', '/owners/add', '/owners/remove', '/owners/set', '/fleet/forget'];

/** The calls that change whose repositories a fleet of its own mints into. */
const OWNER_WRITES = ['/owners/prove', '/owners/add', '/owners/remove', '/owners/set'];

/** The status a refusal of a fleet's list or tree goes back with; anything else is 200. */
const REFUSAL_STATUS = /** @type {Record<string, number>} */ ({ bad_fleet: 400, bad_org: 400, legacy_fleet: 409, too_many: 409, unproven: 403, fleet_mismatch: 409, no_legacy: 503, no_store: 503 });

/** The calls that decide by whose repositories a fleet mints into. */
const OWNED_ROUTES = ['/mint', '/runner-repo', '/linked-repo', '/claude/login'];

/** The one public path: the deposit key's public half, and nothing else. */
export const KEY_PATH = '/.well-known/fleetwright-minter';

/** Where the object keeps the key it made. */
const DEPOSIT_ROW = 'deposit:key';
/** Where the object keeps the key it signs a box's key list with: a P-256 private JWK. */
const SIGNING_ROW = 'signing:key';
/**
 * Set while rows are being put back from a copy, and removed once the last is
 * in: an object found holding it was cut off part way, and is filled again.
 */
const RESTORING_ROW = 'restore:pending';

/**
 * The header that asks the public address for the keys sealed to the
 * operator's key instead of the public halves (exported, below). A header and
 * not a path or a query, because the deploy routes that one exact path here
 * and a route pattern with no wildcard matches no other path and no query.
 */
export const EXPORT_HEADER = 'x-fleetwright-export';

/**
 * The imported key, per isolate. Importing is cheap and done once; the PEM it
 * came from is kept beside it so a rotated secret is picked up on the next
 * request rather than on the next cold start.
 * @type {{ pem: string, key: Promise<CryptoKey> }|null}
 */
let imported = null;

/**
 * The setting's list of accounts: every one, for a coordinator holding one
 * fleet, and the legacy fleet's for one holding several (fleetOwners).
 * @param {Record<string, any>} env
 */
function settingOwners(env) {
  return String(env.FLEETWRIGHT_GITHUB_MINT_OWNERS || '').split(',').map((s) => s.trim()).filter(Boolean);
}

/** @param {Record<string, any>} env */
function legacySlug(env) {
  return String(env.FLEETWRIGHT_LEGACY_TENANT || '').trim().toLowerCase() || null;
}

/** @param {string} pem */
function keyFor(pem) {
  if (!imported || imported.pem !== pem) {
    const key = importAppKey(pem);
    imported = { pem, key };
    // A key that failed to import is forgotten, so the next request tries
    // again — and says why — instead of repeating a cached rejection for ever.
    key.catch(() => {
      if (imported?.key === key) imported = null;
    });
  }
  return imported.key;
}

/** The deposit key, per isolate, on the same terms as the App key above. @type {{ secret: string, key: Promise<{ privateKey: CryptoKey, publicKey: string }> }|null} */
let depositImported = null;

/** @param {string} secret */
function depositKeyFor(secret) {
  if (!depositImported || depositImported.secret !== secret) {
    const key = importDepositKey(secret);
    depositImported = { secret, key };
    key.catch(() => {
      if (depositImported?.key === key) depositImported = null;
    });
  }
  return depositImported.key;
}

/**
 * The deposit key, from the secret when one is set and from the object's own
 * storage otherwise, or null when this Worker has neither.
 *
 * @param {Record<string, any>} env
 * @returns {(() => Promise<{ privateKey: CryptoKey, publicKey: string }>)|null}
 */
function depositKeyFrom(env) {
  const secret = String(env.FLEETWRIGHT_MINTER_DEPOSIT_KEY || '');
  if (secret) return () => depositKeyFor(secret);
  if (!env.LOGINS) return null;
  return async () => {
    const stub = env.LOGINS.get(env.LOGINS.idFromName('logins'));
    const res = await stub.fetch('https://logins.internal/deposit-key', { method: 'POST', body: '{}' });
    /** @type {any} */
    const r = await res.json().catch(() => null);
    if (!r?.ok || typeof r.secret !== 'string') throw new Error('the login store did not give its key');
    return depositKeyFor(r.secret);
  };
}

/**
 * The logins, through this Worker's own Durable Object. One instance: a fleet
 * of friends is a handful of rows, and one place to read them from is one
 * place to reason about.
 *
 * @param {any} ns  the LOGINS namespace binding, or undefined
 * @returns {import('../../src/fleet/minter/claude.js').LoginStore|null}
 */
function loginsFrom(ns) {
  if (!ns) return null;
  const stub = ns.get(ns.idFromName('logins'));
  /** @param {string} op @param {Record<string, unknown>} body */
  const call = async (op, body) => {
    const res = await stub.fetch(`https://logins.internal/${op}`, { method: 'POST', body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`the login store answered ${res.status}`);
    return res.json();
  };
  return {
    get: async (id) => (await call('get', { id })).row ?? null,
    put: async (id, row) => {
      await call('put', { id, row });
    },
    fresh: async (id) => /** @type {any} */ (await call('claude/fresh', { id })),
  };
}

/**
 * The device sign-ins recorded for an account, through the same object, for a
 * Claude deposit to check its GitHub token against (src/fleet/minter/claude.js).
 *
 * @param {any} ns  the LOGINS namespace binding, or undefined
 * @returns {((userId: string) => Promise<any>)|null}
 */
function signInsFrom(ns) {
  if (!ns) return null;
  const stub = ns.get(ns.idFromName('logins'));
  return async (id) => {
    const res = await stub.fetch('https://logins.internal/signin', { method: 'POST', body: JSON.stringify({ id }) });
    if (!res.ok) throw new Error(`the login store answered ${res.status}`);
    return (/** @type {any} */ (await res.json())).row ?? null;
  };
}

/**
 * Where the logins are kept: rows of ciphertext, keyed by GitHub account id.
 * It answers this Worker and nothing else, because nothing else is bound to
 * it — and it would give anybody who was nothing they could open.
 */
export class ClaudeLogins {
  /**
   * @param {{ storage: { get: (k: string) => Promise<any>, put: (k: string, v: any) => Promise<void>, list?: (o?: { prefix?: string, limit?: number }) => Promise<Map<string, any>>, getAlarm?: () => Promise<number|null>, setAlarm?: (t: number) => Promise<void> } }} state
   * @param {Record<string, any>} [env]
   */
  constructor(state, env = {}) {
    // EVERY WRITE NOTED, so a copy is asked for after a change and not after
    // every read (backupSoon). Everything else passes through as it is.
    const storage = state.storage;
    this.dirty = false;
    this.storage = new Proxy(storage, {
      get: (target, prop) => {
        const v = /** @type {any} */ (target)[prop];
        if (typeof v !== 'function') return v;
        if (prop === 'put' || prop === 'delete') {
          return (/** @type {any[]} */ ...a) => {
            this.dirty = true;
            return v.apply(target, a);
          };
        }
        return v.bind(target);
      },
    });
    this.env = env;
    /** @type {Promise<string>|null} */
    this.made = null;
    /** @type {Promise<{ privateJwk: any, publicJwk: any }>|null} */
    this.signing = null;
    /** @type {Promise<void>|null} */
    this.ready = null;
  }

  /**
   * An empty object filled from the latest copy in R2, once, before it answers
   * anything (src/fleet/minter/backup.js). Only with the deposit key kept
   * outside the object, which is the only key that copy opens with, and only
   * when the object holds nothing at all: a copy is never laid over rows.
   *
   * A COPY THAT IS THERE AND WILL NOT BE READ stops the object answering,
   * rather than letting it start empty: the first thing written into it would
   * make it not empty, and the copy would never be read again. Unbinding
   * `BACKUP` is how an operator says to start empty anyway.
   *
   * CUT OFF PART WAY, it is filled again. The rows go back one at a time, so
   * an object stopped half way would hold some and look not empty; it holds
   * RESTORING_ROW too until the last is in, and that is what says to go on.
   *
   * @returns {Promise<void>}
   */
  restoreIfEmpty() {
    if (!this.ready) {
      this.ready = (async () => {
        if (!this.env.BACKUP || typeof this.storage.list !== 'function') return;
        const resuming = await this.storage.get(RESTORING_ROW);
        if (!resuming && (await this.storage.list({ limit: 1 })).size) return;
        const secret = String(this.env.FLEETWRIGHT_MINTER_DEPOSIT_KEY || '') || (await storedSecret(this.env.DEPOSIT_KEY_STORED));
        if (!secret) {
          console.warn('The minter is empty, and its deposit key is kept nowhere outside it, so no copy can be opened. Starting empty.');
          return;
        }
        const copy = await latestCopy(this.env.BACKUP, await depositKeyFor(secret));
        if (!copy) {
          if (resuming) throw new Error('a restore was cut off part way and its copy is no longer there');
          return;
        }
        await this.storage.put(RESTORING_ROW, { from: copy.at });
        for (const [k, v] of Object.entries(copy.rows)) await this.storage.put(k, v);
        await this.storage.delete(RESTORING_ROW);
        const n = Object.keys(copy.rows).length;
        console.log(`The minter was empty, and was filled from the copy made at ${new Date(copy.at).toISOString()}: ${n} ${n === 1 ? 'row' : 'rows'}.`);
      })();
      this.ready.catch(() => {
        this.ready = null;
      });
    }
    return this.ready;
  }

  /**
   * Whether the key kept outside agrees with the one this object holds, said
   * in the log when it does not. The object's own wins: it is the one every
   * vault here is sealed to, and a Secrets Store secret set to another key by
   * mistake must not take them all away. Never waited for.
   *
   * @param {string} name @param {any} binding @param {(outside: string) => boolean} same
   */
  agrees(name, binding, same) {
    storedSecret(binding).then(
      (outside) => {
        if (outside && !same(outside)) console.error(`The ${name} key in Secrets Store is not the one this minter holds; the one it holds is used. Put the exported one there (docs/vault.md).`);
      },
      () => {},
    );
  }

  /**
   * The copy written BACKUP_AFTER_MS after a change, when a bucket is bound
   * and no copy is due already. Only after a write: a read asking for one
   * every five minutes was two R2 writes and a listing for nothing new.
   */
  async backupSoon() {
    if (!this.dirty || !this.env.BACKUP || typeof this.storage.getAlarm !== 'function' || typeof this.storage.setAlarm !== 'function') return;
    try {
      if ((await this.storage.getAlarm()) === null) await this.storage.setAlarm(Date.now() + BACKUP_AFTER_MS);
    } catch {
      // The next answer asks again.
    }
  }

  /** Every row but the keys, copied to R2 and sealed to the deposit key (src/fleet/minter/backup.js). */
  async alarm() {
    if (!this.env.BACKUP || typeof this.storage.list !== 'function') return;
    await this.restoreIfEmpty();
    const secret = String(this.env.FLEETWRIGHT_MINTER_DEPOSIT_KEY || '') || (await this.depositSecret());
    // CLEARED BEFORE, so a write while the copy is made asks for the next.
    this.dirty = false;
    const made = await snapshot(this.env.BACKUP, await this.storage.list(), [DEPOSIT_ROW, SIGNING_ROW, RESTORING_ROW], await depositKeyFor(secret), Date.now());
    // ITS SIZE SAID, because the copy is every row in one object held in memory.
    const said = `The minter copied ${made.rows} rows to R2 (${Math.ceil(made.bytes / 1024)} KiB).`;
    if (made.bytes > BACKUP_WARN_BYTES) console.warn(`${said} That is large enough to split the copy before it grows much more.`);
    else console.log(said);
  }

  /**
   * The key the device-key list a box is given is signed with, made the first
   * time it is asked and kept beside the deposit key, once, for the reason the
   * deposit key is made once (depositSecret). A box pins its public half from
   * the well-known address (docs/signed-intents.md), so a second key would be
   * a box refusing every answer after the first.
   *
   * @returns {Promise<{ privateJwk: any, publicJwk: any }>}
   */
  signingKey() {
    if (!this.signing) {
      this.signing = (async () => {
        const halves = (/** @type {any} */ jwk) => {
          const { d: _d, key_ops: _ops, ...rest } = jwk;
          return { privateJwk: jwk, publicJwk: { ...rest, key_ops: ['verify'] } };
        };
        const kept = await this.storage.get(SIGNING_ROW);
        if (kept && typeof kept === 'object' && typeof kept.d === 'string') {
          this.agrees('signing', this.env.SIGNING_KEY_STORED, (outside) => JSON.parse(outside)?.d === kept.d);
          return halves(kept);
        }
        // KEPT OUTSIDE, from Secrets Store (src/fleet/minter/backup.js): the
        // object lost, and the key every box pinned brought back with it.
        const outside = await storedSecret(this.env.SIGNING_KEY_STORED);
        if (outside) {
          const jwk = JSON.parse(outside);
          if (jwk?.kty !== 'EC' || jwk?.crv !== 'P-256' || typeof jwk?.d !== 'string') throw new Error('the signing key in Secrets Store is not a P-256 private key');
          await this.storage.put(SIGNING_ROW, jwk);
          return halves(jwk);
        }
        const { privateJwk, publicJwk } = await generateKeyPair();
        await this.storage.put(SIGNING_ROW, privateJwk);
        return { privateJwk, publicJwk };
      })();
      this.signing.catch(() => {
        this.signing = null;
      });
    }
    return this.signing;
  }

  /**
   * The key this object made, made the first time it is asked.
   *
   * ONCE, even when two requests ask before the first has finished: they share
   * one promise, because this is the only instance and the only isolate it
   * runs in. Two keys would mean a phone sealing to the first while the vault
   * opens with the second. A failure is forgotten so the next ask tries again.
   *
   * @returns {Promise<string>}
   */
  depositSecret() {
    if (!this.made) {
      this.made = (async () => {
        const kept = await this.storage.get(DEPOSIT_ROW);
        if (typeof kept === 'string' && kept) {
          this.agrees('deposit', this.env.DEPOSIT_KEY_STORED, (outside) => JSON.parse(outside)?.d === JSON.parse(kept)?.d);
          return kept;
        }
        // KEPT OUTSIDE, from Secrets Store: the object lost, and the key every
        // vault and every copy in R2 is sealed to brought back with it.
        const outside = await storedSecret(this.env.DEPOSIT_KEY_STORED);
        if (outside) {
          await importDepositKey(outside);
          await this.storage.put(DEPOSIT_ROW, outside);
          return outside;
        }
        const { secret } = await newDepositKey();
        await this.storage.put(DEPOSIT_ROW, secret);
        return secret;
      })();
      this.made.catch(() => {
        this.made = null;
      });
    }
    return this.made;
  }

  /** @param {Request} request */
  async fetch(request) {
    try {
      await this.restoreIfEmpty();
    } catch (e) {
      return json(503, { ok: false, error: { code: 'restore_failed' }, text: `The minter is empty and its copy in R2 could not be read back (${/** @type {Error} */ (e).message}), so it answers nothing until it can. See docs/vault.md.` });
    }
    const answer = await this.answer(request);
    await this.backupSoon();
    return answer;
  }

  /**
   * WHICH FLEET'S ORGANIZATION a vault request reads, from the header the
   * Worker passed on: the legacy fleet's rows for none, or for the legacy
   * fleet named; a fleet of its own's rows for any other. And the one fleet
   * id a sealed request may name for it (vault.js, fleetSealProblem): the
   * named fleet's, or with no header the legacy fleet's, once it is known.
   *
   * REFUSED, rather than answered from an empty tree, where the legacy fleet
   * cannot be told: named under its slug with another id (fleetStanding,
   * `mismatch`), or named at all while this minter holds an organization from
   * before there were fleets and knows neither the legacy fleet's slug nor its
   * id. Either way its people would have found nobody where their
   * organization was, and filed a second one.
   *
   * @param {{ id: string, slug: string }|null} named
   * @returns {Promise<{ ok: true, fleet: string|null, sealFleet: string|null } | { ok: false, error: { code: string }, text: string }>}
   */
  async treeOf(named) {
    const slug = legacySlug(this.env);
    if (!named) return { ok: true, fleet: null, sealFleet: (await this.storage.get(LEGACY_FLEET_ROW))?.id ?? null };
    const standing = await fleetStanding(this.storage, named, { legacySlug: slug });
    if (standing.mismatch) return { ok: false, error: { code: 'fleet_mismatch' }, text: mismatchText(named.slug) };
    if (standing.legacy) return { ok: true, fleet: null, sealFleet: named.id };
    if (!standing.pinned && !slug && (await this.storage.get(ORG_ADMINS_ROW)) !== undefined) {
      return {
        ok: false,
        error: { code: 'no_legacy' },
        text: 'This minter holds an organization from before there were fleets and has not been told which fleet it is (FLEETWRIGHT_LEGACY_TENANT), so it answers no fleet’s organization until it is.',
      };
    }
    return { ok: true, fleet: named.id, sealFleet: named.id };
  }

  /**
   * Whether this minter keeps anything of a fleet of its own: a list of the
   * organizations it mints into, or an organization of its own here. The
   * legacy fleet is always kept; it is not asked here.
   *
   * @param {string} fleet
   */
  async keepsFleet(fleet) {
    if ((await this.storage.get(OWNERS_PREFIX + fleet)) !== undefined) return true;
    if ((await this.storage.get(orgAdminsRow(fleet))) !== undefined) return true;
    return typeof this.storage.list === 'function' && (await this.storage.list({ prefix: `${ORG_MEMBER_PREFIX}${fleet}:`, limit: 1 })).size > 0;
  }

  /** @param {Request} request */
  async answer(request) {
    const op = new URL(request.url).pathname.slice(1);
    /** @type {any} */
    const body = await request.json().catch(() => ({}));
    // THE VAULT RUNS HERE, in the one instance, and not in the Worker in front
    // of it: renewing an OAuth token rotates its refresh token, and only one
    // writer can make sure two boxes asking at once rotate it once. See the
    // lock in src/fleet/minter/vault.js.
    // ITS OWN KEY, to the Worker in front of it and to nothing else: no other
    // script is bound to this object. Not asked for when the secret is set.
    if (op === 'deposit-key') return json(200, { ok: true, secret: await this.depositSecret() });
    // THE PUBLIC HALF ONLY, for the well-known answer: the private half never
    // leaves this object.
    // THE KEYS THEMSELVES, sealed to the operator's key, only while the
    // Worker secret naming that key is set (src/fleet/minter/backup.js).
    if (op === 'export') {
      const to = String(this.env.FLEETWRIGHT_MINTER_EXPORT_TO || '');
      if (!to) return json(404, { ok: false, error: { code: 'not_exporting' }, text: 'No key to export to is set.' });
      const depositKey = String(this.env.FLEETWRIGHT_MINTER_DEPOSIT_KEY || '') || (await this.depositSecret());
      const { privateJwk } = await this.signingKey();
      return json(200, { ok: true, v: 1, sealed: await exportKeys(to, { depositKey, signingKey: privateJwk }, Date.now()) });
    }
    if (op === 'signing-key') {
      const { publicJwk } = await this.signingKey();
      return json(200, { ok: true, key: { kty: publicJwk.kty, crv: publicJwk.crv, x: publicJwk.x, y: publicJwk.y } });
    }
    // A MOVE, signed with the key every box pinned. The Worker in front has
    // checked the address is the named fleet's; this checks the move is in
    // the one shape a box takes BEFORE anything is signed, and, for the one
    // fleet this Worker keeps an id and a slug for (the legacy fleet, pinned
    // by fleetOwners), that the coordinator named the two together.
    if (op === 'relocate') {
      const move = moveFields(body?.move);
      if (!move) return json(400, { ok: false, error: { code: 'bad_move' } });
      /** @type {any} */
      const kept = await this.storage.get(LEGACY_FLEET_ROW);
      const slug = String(body?.slug ?? '');
      if (kept?.id && kept?.slug && (kept.id === move.fleet) !== (kept.slug === slug)) {
        return json(400, { ok: false, error: { code: 'fleet_mismatch' } });
      }
      const { privateJwk } = await this.signingKey();
      return json(200, { ok: true, signature: await sign(privateJwk, moveInput(move)) });
    }
    // A SIGN-IN RENEWED FOR A RUNNER here, under the vault's lock, because
    // the Worker in front cannot hold it (src/fleet/minter/claude-login.js).
    if (op === 'claude/fresh') {
      return json(200, await answerClaudeFresh(body, vaultConfig(this.env, this.storage, () => this.depositSecret())));
    }
    // WHETHER A KEY IS ONE A PERSON LISTED, for an operator grant: a
    // person's keys are theirs in every fleet, so no fleet is asked after.
    if (op === 'vault/key-held') {
      return json(200, await answerKeyHeld(body, vaultConfig(this.env, this.storage, () => this.depositSecret())));
    }
    const named = request.headers.has(FLEET_HEADER) ? readFleetHeader(request.headers.get(FLEET_HEADER)) : null;
    if (request.headers.has(FLEET_HEADER) && !named) return refusal('bad_fleet', 'The coordinator named its fleet in a shape it does not write, so nothing was asked.');
    if (op === 'claude/check' || op === 'vault/device' || op === 'vault/box' || op === 'vault/keys') {
      const tree = await this.treeOf(named);
      if (!tree.ok) return refusal(tree.error.code, tree.text);
      const { fleet, sealFleet } = tree;
      const scope = { fleet, sealFleet, named: Boolean(named) };
      if (op === 'claude/check') {
        // A FLEET THIS MINTER KEEPS NOTHING OF is not asked after, and leaves
        // no row: without that, a coordinator naming ids nobody made had a
        // check made for each, and its rows kept, every ten minutes.
        if (fleet && !(await this.keepsFleet(fleet))) return json(200, { ok: true, ended: [], refused: [], text: 'This minter keeps nothing for this fleet yet.' });
        return json(200, await answerClaudeCheck(body, { ...vaultConfig(this.env, this.storage, () => this.depositSecret()), ...scope }));
      }
      const config = { ...vaultConfig(this.env, this.storage, () => this.depositSecret(), () => this.signingKey()), ...scope };
      if (op === 'vault/keys') return json(200, await answerVaultKeys(body, config));
      return json(200, op === 'vault/device' ? await answerVaultDevice(body, config) : await answerVaultBox(body, config));
    }
    // A DEVICE'S GITHUB SIGN-IN finishes here too, beside the vault, because
    // it is recorded where the vault reads it (src/fleet/minter/github.js).
    if (op === 'github/token') {
      const config = vaultConfig(this.env, this.storage, () => this.depositSecret());
      const client = /** @type {{ clientId: string, secret: string }} */ (config.clients?.github);
      return json(200, await answerGithubToken(body, { depositKey: config.depositKey, clientId: client.clientId, clientSecret: client.secret, store: this.storage }));
    }
    // WHOSE REPOSITORIES A FLEET MINTS INTO, here because the rows are, and
    // so is the one writer that pins the legacy fleet once.
    if (op === 'owners') {
      const fleet = readFleetHeader(JSON.stringify(body?.fleet ?? null));
      if (!fleet) return json(400, { ok: false });
      return json(200, { ok: true, ...(await fleetOwners(this.storage, fleet, { seed: settingOwners(this.env), legacySlug: legacySlug(this.env) })) });
    }
    // AN ORGANIZATION ADDED, only with its owner's proof, which is opened
    // and checked here and never by the coordinator (org-proof.js).
    if (op === 'owners/prove') {
      if (!named) return refusal('legacy_fleet', ORG_TEXT.legacy);
      const config = vaultConfig(this.env, this.storage, () => this.depositSecret());
      const client = config.clients?.github;
      const done = await answerOrgProof(body, { depositKey: config.depositKey, clientId: client?.clientId, clientSecret: client?.secret, store: this.storage, fleet: named, legacySlug: legacySlug(this.env) });
      if (!done.ok) return json(done.status, { ok: false, error: done.error, text: done.text });
      return json(200, done);
    }
    // A FLEET OF ITS OWN'S LIST, CHANGED by its admins, and never the legacy
    // fleet's, which is the setting (answer.js, changeOwners). Taking one
    // away needs no proof; adding one does, so an add the coordinator says
    // it checked is refused: on a coordinator the operator runs, that would
    // be the operator's word for whose repositories a fleet mints into.
    if (op === 'owners/add' || op === 'owners/remove' || op === 'owners/set') {
      if (!named) return refusal('legacy_fleet', ORG_TEXT.legacy);
      const adds = op === 'owners/add' || (op === 'owners/set' && !(Array.isArray(body?.owners) && body.owners.length === 0));
      if (adds) {
        const standing = await fleetStanding(this.storage, named, { legacySlug: legacySlug(this.env) });
        if (standing.mismatch) return refusal('fleet_mismatch', mismatchText(named.slug));
        if (standing.legacy) return refusal('legacy_fleet', ORG_TEXT.legacy);
        return refusal('unproven', 'An organization is added to a fleet only with a fresh GitHub sign-in by one of its owners, sealed to this minter, so nothing was added.');
      }
      // THE EMPTY LIST IS A FLEET'S FIRST, and only its first: made when the
      // operator makes the fleet, and asked again when making it is
      // retried. A fleet that has a list already keeps it, so a retried
      // making never wipes organizations its admins have since proven
      // (second server review, items 3 and 4).
      if (op === 'owners/set') {
        const standing = await fleetStanding(this.storage, named, { legacySlug: legacySlug(this.env) });
        if (standing.mismatch) return refusal('fleet_mismatch', mismatchText(named.slug));
        if (standing.legacy) return refusal('legacy_fleet', ORG_TEXT.legacy);
        /** @type {any} */
        const kept = await this.storage.get(OWNERS_PREFIX + named.id);
        if (kept !== undefined && kept !== null) {
          const owners = Array.isArray(kept.owners) ? kept.owners : [];
          return json(200, { ok: true, owners, changed: false, text: 'This fleet’s list of organizations was made already, so it is kept as it is.' });
        }
      }
      const done = await changeOwners(this.storage, named, { op: /** @type {'add'|'remove'|'set'} */ (op.slice('owners/'.length)), ask: body }, { legacySlug: legacySlug(this.env) });
      return done.ok ? json(200, done) : refusal(done.error.code, done.text);
    }
    // A DELETED FLEET, FORGOTTEN: its list and its tree, and nothing of the
    // legacy fleet's, whose tree is every row from before there were fleets.
    if (op === 'fleet/forget') {
      if (!named) return refusal('bad_fleet', 'Forgetting a fleet names it, and this request named none.');
      const standing = await fleetStanding(this.storage, named, { legacySlug: legacySlug(this.env) });
      if (standing.mismatch) return refusal('fleet_mismatch', mismatchText(named.slug));
      if (standing.legacy) return refusal('legacy_fleet', 'The legacy fleet is not forgotten this way: its organization is the minter’s rows from before there were fleets.');
      const done = await forgetFleetTree(named.id, vaultConfig(this.env, this.storage, () => this.depositSecret()));
      if (!done.ok) return refusal(done.error.code, done.text);
      const owners = (await this.storage.get(OWNERS_PREFIX + named.id)) !== undefined;
      if (owners) await /** @type {any} */ (this.storage).delete(OWNERS_PREFIX + named.id);
      // AND ITS WORD THAT THE FLEET IS GONE, signed with the key every box
      // pinned, which the coordinator carries to them as `farewell`: a box
      // that pins its admins takes `forgetfleet` only with it (forget-fleet.js).
      const forget = { v: /** @type {1} */ (1), fleet: named.id, at: Date.now() };
      const { privateJwk } = await this.signingKey();
      const farewell = { forget, signature: await sign(privateJwk, forgetInput(forget)) };
      return json(200, { ...done, owners, farewell, text: `${done.text}${owners ? ' Its list of organizations went with it.' : ''}` });
    }
    const id = String(body?.id || '');
    if (!/^[0-9]{1,20}$/.test(id)) return json(400, { ok: false });
    if (op === 'get') return json(200, { ok: true, row: (await this.storage.get(`gh:${id}`)) ?? null });
    if (op === 'signin') return json(200, { ok: true, row: (await this.storage.get(`${SIGNIN_PREFIX}${id}`)) ?? null });
    if (op === 'put') {
      await this.storage.put(`gh:${id}`, body.row);
      return json(200, { ok: true });
    }
    return json(404, { ok: false });
  }
}

/**
 * Whose repositories the fleet the coordinator named mints into, from this
 * Worker's own rows (fleetOwners). With no object bound there are no rows,
 * so the legacy fleet is known by its slug alone and every other has nobody.
 *
 * @param {Record<string, any>} env
 * @param {{ id: string, slug: string, origin: string }} named
 * @returns {Promise<{ owners: string[], legacy: boolean }>}
 */
async function namedOwners(env, named) {
  if (!env.LOGINS) {
    const legacy = named.slug === legacySlug(env);
    return { owners: legacy ? settingOwners(env) : [], legacy };
  }
  const stub = env.LOGINS.get(env.LOGINS.idFromName('logins'));
  const res = await stub.fetch('https://logins.internal/owners', { method: 'POST', body: JSON.stringify({ fleet: named }) });
  /** @type {any} */
  const r = await res.json().catch(() => null);
  // NOBODY, when the rows cannot be read: a minter that cannot say whose
  // repositories a fleet mints into mints into none, and says so as one
  // with no list does.
  if (!res.ok || !r?.ok || !Array.isArray(r.owners)) return { owners: [], legacy: false };
  return { owners: r.owners.map(String), legacy: r.legacy === true };
}

/**
 * What the vault needs, from this Worker's environment.
 *
 * @param {Record<string, any>} env
 * @param {{ get: (k: string) => Promise<any>, put: (k: string, v: any) => Promise<void> }} storage
 * @param {() => Promise<string>} own  the key the object made, when no secret is set
 * @param {(() => Promise<{ privateJwk: any, publicJwk: any }>)|null} [signingKey]  the key a box's key list is signed with
 * @returns {import('../../src/fleet/minter/vault.js').VaultConfig}
 */
function vaultConfig(env, storage, own, signingKey = null) {
  const secret = String(env.FLEETWRIGHT_MINTER_DEPOSIT_KEY || '');
  return {
    depositKey: secret ? () => depositKeyFor(secret) : async () => depositKeyFor(await own()),
    signingKey,
    store: storage,
    clients: {
      github: { clientId: String(env.FLEETWRIGHT_GITHUB_CLIENT_ID || ''), secret: String(env.FLEETWRIGHT_GITHUB_CLIENT_SECRET || '') },
      cloudflare: { clientId: String(env.FLEETWRIGHT_CLOUDFLARE_CLIENT_ID || ''), secret: String(env.FLEETWRIGHT_CLOUDFLARE_CLIENT_SECRET || '') },
    },
  };
}

/**
 * A move for the fleet the coordinator names, to that fleet's own address
 * and no other (CONTRACT-T §5.1, src/fleet/protocol/relocate.js).
 *
 * WHY HERE AND NOT IN THE COORDINATOR: a box takes a move on this key's word
 * alone, and the coordinator is the party a box does not believe. So the one
 * thing a compromised coordinator could otherwise do with a move, hand a box
 * to an address of its choosing, is the one thing checked here: `to` is
 * `https://<the named fleet's slug>.<FLEETWRIGHT_TENANT_DOMAIN>`, and the
 * fleet in the move is the named fleet's id.
 *
 * WHAT IS AND IS NOT CHECKED ABOUT THE NAMING. The id and the slug are the
 * coordinator's header, as for every call here. For the legacy fleet this
 * Worker keeps the id and slug it was first named under (LEGACY_FLEET_ROW,
 * fleetOwners), and refuses a move that names one of them without the other
 * (`fleet_mismatch`). For any other fleet it keeps no such record, so what
 * holds is narrower: `to` is always under the tenant domain, never an address
 * of the coordinator's choosing; a box takes only a move whose fleet is the id
 * it pinned (relocate_fleet); and at the new address it goes back unless the
 * coordinator there names that same fleet in its first frame (`wrong_fleet`,
 * relocation.js), which a box not enrolled at the other label cannot be told.
 *
 * @param {any} ask  { from, to, notBefore, notAfter }
 * @param {{ id: string, slug: string, origin: string }|null} named
 * @param {Record<string, any>} env
 */
async function relocate(ask, named, env) {
  /** @param {string} code @param {string} text */
  const no = (code, text) => json(400, { ok: false, error: { code }, text });
  if (!named) return no('bad_fleet', 'A move is signed only for a fleet the coordinator names.');
  const domain = String(env.FLEETWRIGHT_TENANT_DOMAIN || '').trim().toLowerCase();
  const own = domain ? `https://${named.slug}.${domain}` : null;
  if (!own || ask?.to !== own) return no('bad_to', 'A fleet moves only to its own address.');
  if (typeof ask?.from !== 'string' || !MOVE_ORIGIN_RE.test(ask.from)) return no('bad_from', 'A move is from an https address.');
  const { notBefore, notAfter } = ask ?? {};
  if (!Number.isSafeInteger(notBefore) || !Number.isSafeInteger(notAfter) || notAfter <= notBefore || notAfter - notBefore > MOVE_WINDOW_MAX_MS) {
    return no('bad_window', 'A move is signed for at most thirty days.');
  }
  if (!env.LOGINS) return json(503, { ok: false, error: { code: 'no_store' }, text: 'This minting Worker has no storage bound, so it keeps no signing key.' });
  const move = { v: 1, fleet: named.id, from: ask.from, to: own, notBefore, notAfter };
  const stub = env.LOGINS.get(env.LOGINS.idFromName('logins'));
  const res = await stub.fetch('https://logins.internal/relocate', { method: 'POST', body: JSON.stringify({ move, slug: named.slug }) });
  /** @type {any} */
  const r = await res.json().catch(() => null);
  if (r?.error?.code === 'fleet_mismatch') return no('bad_fleet', "This fleet's id and address are not the same fleet's.");
  if (!res.ok || !r?.ok || typeof r.signature !== 'string') return json(503, { ok: false, error: { code: 'not_signed' }, text: 'The move could not be signed.' });
  return json(200, { ok: true, move, signature: r.signature });
}

/**
 * A refusal, with the status REFUSAL_STATUS gives its code.
 *
 * @param {string} code @param {string} text
 */
function refusal(code, text) {
  return json(REFUSAL_STATUS[code] ?? 200, { ok: false, error: { code }, text });
}

/** @param {number} status @param {unknown} body */
function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/**
 * What the one public path answers: the public halves, or, asked with
 * EXPORT_HEADER while the operator has named a key to export to, the keys
 * themselves sealed to it (src/fleet/minter/backup.js).
 *
 * @param {Request} request @param {Record<string, any>} env
 */
async function keyAnswer(request, env) {
  if (request.headers.get(EXPORT_HEADER) !== 'keys') return publicKey(env);
  const headers = { 'content-type': 'application/json', 'cache-control': 'no-store' };
  // ONLY WHILE ASKED FOR: the operator sets FLEETWRIGHT_MINTER_EXPORT_TO to
  // a key of their own, fetches this once, and deletes it again. Unset, this
  // is the same 404 as any path the Worker does not serve.
  if (!env.FLEETWRIGHT_MINTER_EXPORT_TO || !env.LOGINS || request.method !== 'GET') {
    return new Response(JSON.stringify({ ok: false, error: { code: 'not_exporting' }, text: 'This minting Worker is not exporting its keys.' }), { status: 404, headers });
  }
  const stub = env.LOGINS.get(env.LOGINS.idFromName('logins'));
  const res = await stub.fetch('https://logins.internal/export', { method: 'POST', body: '{}' });
  return new Response(await res.text(), { status: res.status, headers });
}

/**
 * The deposit key's public half, for anyone who asks: a phone, the deposit
 * tool, a person with curl. Nothing about who keeps what, and nothing private.
 *
 * NOT CACHED, so a key made for the first time, or a new secret, is what the
 * next ask sees. It is one small read of one row.
 *
 * @param {Record<string, any>} env
 */
async function publicKey(env) {
  const key = depositKeyFrom(env);
  const headers = { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*' };
  if (!key) {
    return new Response(JSON.stringify({ ok: false, error: { code: 'no_deposit_key' }, text: 'This minting Worker has no storage bound, so it keeps no key.' }), { status: 503, headers });
  }
  try {
    // `fleets`: this minter answers a box that names the fleet it pinned, in
    // what it signs (protocol 29, minter/vault.js boxFleet), so a box names
    // it only where that is so: a minter from before it would refuse the
    // signature over a field it does not know.
    return new Response(JSON.stringify({ ok: true, v: 1, key: (await key()).publicKey, ...(await signingPublic(env)), fleets: true }), { status: 200, headers });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: { code: 'bad_deposit_key' }, text: `The deposit key does not load: ${/** @type {Error} */ (e).message}.` }), { status: 503, headers });
  }
}

/**
 * The signing key's public half, which a box pins to check the key list it is
 * given (docs/signed-intents.md), or nothing when this Worker keeps no storage
 * to make one in. Never a reason to fail the deposit key's answer beside it:
 * a phone sealing a deposit has no use for it.
 *
 * @param {Record<string, any>} env
 * @returns {Promise<{ signing?: { kty: string, crv: string, x: string, y: string } }>}
 */
async function signingPublic(env) {
  if (!env.LOGINS) return {};
  try {
    const stub = env.LOGINS.get(env.LOGINS.idFromName('logins'));
    const res = await stub.fetch('https://logins.internal/signing-key', { method: 'POST', body: '{}' });
    /** @type {any} */
    const r = await res.json().catch(() => null);
    return r?.ok && r.key ? { signing: r.key } : {};
  } catch {
    return {};
  }
}

/**
 * Per verb the signing page signs, the parameters the fleet sets after the
 * person asked, which a signature leaves out (intent-signature.js). From the
 * protocol's own table, so the page and a box agree on the bytes.
 */
const SIGNER_FLEET_PARAMS = Object.fromEntries(
  SIGNER_VERBS.map((verb) => [verb, Object.entries(/** @type {any} */ (VERBS)[verb]?.params ?? {}).filter(([, p]) => p?.setBy === 'fleet').map(([k]) => k)]),
);

/**
 * The signing host, and only what it serves.
 *
 * @param {Request} request @param {URL} url @param {Record<string, any>} env
 */
async function signingHost(request, url, env) {
  const page = await signerRoutes({ method: request.method, path: url.pathname }, {
    // THE FLEETS WHOSE CREDENTIALS PAGES MAY OPEN IT: the coordinator's
    // origin, and on a coordinator that holds several fleets, `https://*.<domain>`
    // for every fleet's own address (sign-page.js, fleetsFrom). The page is
    // told which one opened it and answers only one of these.
    fleetOrigin: String(env.FLEETWRIGHT_FLEET_ORIGIN || ''),
    query: url.searchParams,
    // Where those fleets' sign-ins come back through, once it is switched
    // on (CONTRACT-T §3.6). Unset, each fleet's own callbacks.
    authHost: env.FLEETWRIGHT_AUTH_HOST || null,
    clientId: String(env.FLEETWRIGHT_GITHUB_CLIENT_ID || ''),
    fleet: String(env.FLEETWRIGHT_NAME || ''),
    fleetParams: SIGNER_FLEET_PARAMS,
    // A CLOUDFLARE SIGN-IN IS OFFERED ONLY WHERE ONE CAN BE KEPT: the client
    // this Worker renews with, its secret (the vault refuses without one) and
    // the client's registered scopes, which an authorize without asks for
    // nothing usable. The secret is looked at, never sent.
    cloudflare: env.FLEETWRIGHT_CLOUDFLARE_CLIENT_ID && env.FLEETWRIGHT_CLOUDFLARE_CLIENT_SECRET && env.FLEETWRIGHT_CLOUDFLARE_SCOPES
      ? { clientId: String(env.FLEETWRIGHT_CLOUDFLARE_CLIENT_ID), scopes: String(env.FLEETWRIGHT_CLOUDFLARE_SCOPES) }
      : null,
  });
  if (page) return new Response(request.method === 'HEAD' ? null : page.body, { status: page.status, headers: page.headers });
  if (url.pathname === KEY_PATH && (request.method === 'GET' || request.method === 'HEAD')) return keyAnswer(request, env);
  return new Response('Not here. This address serves the signing page and nothing else.', {
    status: 404,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

export default {
  /**
   * @param {Request} request
   * @param {Record<string, any>} env
   */
  async fetch(request, env) {
    const url = new URL(request.url);
    const signHost = String(env.FLEETWRIGHT_SIGNING_HOST || '').trim().toLowerCase();
    if (signHost && url.hostname.toLowerCase() === signHost) return signingHost(request, url, env);
    if (url.pathname === KEY_PATH && (request.method === 'GET' || request.method === 'HEAD')) {
      return keyAnswer(request, env);
    }
    if (request.method !== 'POST' || !ROUTES.includes(url.pathname)) {
      return json(404, { ok: false, error: { code: 'not_found' }, text: 'This Worker mints repository tokens and keeps each person’s vault for the coordinator, and does nothing else.' });
    }
    if (Number(request.headers.get('content-length') || 0) > MAX_BODY) {
      return json(413, { ok: false, error: { code: 'too_large' }, text: 'That is not a request for a repository token.' });
    }
    let ask;
    try {
      ask = await request.json();
    } catch {
      return json(400, { ok: false, error: { code: 'bad_request' }, text: 'The request was not JSON.' });
    }
    // WHICH FLEET, AND WHOSE REPOSITORIES IT MINTS INTO: asked of the rows
    // only by a call that mints or says what may be minted, and once.
    const header = request.headers.get(FLEET_HEADER);
    const named = readFleetHeader(header);
    // A NAME IT COULD NOT HAVE WRITTEN is refused, not read as none: none is
    // the legacy fleet, and a fault upstream must not become its list.
    if (header !== null && !named) {
      return json(400, { ok: false, error: { code: 'bad_fleet' }, text: 'The coordinator named its fleet in a shape it does not write, so nothing was asked.' });
    }
    if (url.pathname === '/relocate') return relocate(ask, named, env);
    // A FLEET'S LIST OR TREE CHANGED, in the object that keeps both, and
    // only for a fleet named: no header is the legacy fleet, whose list is
    // the setting, and which is not forgotten.
    if (OWNER_WRITES.includes(url.pathname) || url.pathname === '/fleet/forget') {
      if (!named) {
        return url.pathname === '/fleet/forget'
          ? refusal('bad_fleet', 'Forgetting a fleet names it, and this request named none.')
          : refusal('legacy_fleet', 'This fleet’s organizations are FLEETWRIGHT_GITHUB_MINT_OWNERS, set where the coordinator is deployed, and a deploy is what changes them.');
      }
      if (!env.LOGINS) return refusal('no_store', 'The minting Worker has no storage bound, so it keeps no fleet’s list.');
      const stub = env.LOGINS.get(env.LOGINS.idFromName('logins'));
      const res = await stub.fetch(`https://logins.internal${url.pathname}`, { method: 'POST', headers: { [FLEET_HEADER]: /** @type {string} */ (header) }, body: JSON.stringify(ask) });
      return json(res.status, await res.json());
    }
    const ofFleet = named && OWNED_ROUTES.includes(url.pathname) ? await namedOwners(env, named) : { owners: settingOwners(env), legacy: true };
    const owners = ofFleet.owners;
    if (url.pathname === '/mint') {
      const pem = String(env.FLEETWRIGHT_GITHUB_APP_KEY || '');
      return json(200, await answerMintRequest(ask, {
        appKey: pem ? () => keyFor(pem) : null,
        clientId: String(env.FLEETWRIGHT_GITHUB_CLIENT_ID || ''),
        owners,
        fleet: named ? { id: named.id, legacy: ofFleet.legacy } : null,
      }));
    }
    if (url.pathname === '/linked-repo') {
      const pem = String(env.FLEETWRIGHT_GITHUB_APP_KEY || '');
      const clientId = String(env.FLEETWRIGHT_GITHUB_CLIENT_ID || '');
      if (!pem || !clientId) {
        return json(200, { ok: false, needsMinter: true, error: { code: 'not_a_minter' }, text: 'The minting Worker holds no GitHub App key.' });
      }
      let key;
      try {
        key = await keyFor(pem);
      } catch (e) {
        return json(200, { ok: false, error: { code: 'bad_key' }, text: `The GitHub App key does not load: ${/** @type {Error} */ (e).message}.` });
      }
      const check = await checkLinkedRepoForApp({
        role: String(/** @type {any} */ (ask)?.role || ''),
        repo: String(/** @type {any} */ (ask)?.repo || ''),
        clientId,
        key,
        owners,
      });
      // NOT MINE TO SAY: a private role outside the accounts this key mints
      // into. The same answer as no key at all, so the coordinator asks a box
      // with the person's own connection — which can see exactly what they
      // can, and nothing of anybody else's.
      if (!check) {
        return json(200, { ok: false, needsMinter: true, error: { code: 'owner_not_allowed' }, text: 'That account is not one this fleet mints into.' });
      }
      return json(200, { ok: check.ok, linkedRepo: check, text: check.message });
    }
    if (url.pathname === '/runner-repo') {
      const pem = String(env.FLEETWRIGHT_GITHUB_APP_KEY || '');
      const clientId = String(env.FLEETWRIGHT_GITHUB_CLIENT_ID || '');
      // NOT CONFIGURED IS AN ANSWER, as for /mint, so the coordinator can ask
      // a permanent box instead when one is there.
      if (!pem || !clientId) {
        return json(200, { ok: false, needsMinter: true, error: { code: 'not_a_minter' }, text: 'The minting Worker holds no GitHub App key.' });
      }
      let key;
      try {
        key = await keyFor(pem);
      } catch (e) {
        return json(200, { ok: false, error: { code: 'bad_key' }, text: `The GitHub App key does not load: ${/** @type {Error} */ (e).message}.` });
      }
      const check = await checkRunnerRepoForApp({ repo: String(/** @type {any} */ (ask)?.repo || ''), clientId, key, owners });
      // NOT MINE TO SAY, as for /linked-repo: anything but a public repository
      // outside the accounts this key mints into.
      if (!check) {
        return json(200, { ok: false, needsMinter: true, error: { code: 'owner_not_allowed' }, text: 'That account is not one this fleet mints into.' });
      }
      return json(200, { ok: check.ok, runnerRepo: check, text: check.message });
    }
    // THE VAULT, AND A DEVICE'S SIGN-IN when there is storage to record it
    // in. Without, a sign-in still finishes here and opens no vault, which a
    // minter with no storage does not keep anyway.
    if (url.pathname === '/vault/device' || url.pathname === '/vault/box' || url.pathname === '/vault/keys' || url.pathname === '/vault/key-held' || url.pathname === '/claude/check' || (url.pathname === '/github/token' && env.LOGINS)) {
      if (!env.LOGINS) return json(200, { ok: false, error: { code: 'no_store' }, text: 'The minting Worker has no storage bound, so it keeps no vault.' });
      const stub = env.LOGINS.get(env.LOGINS.idFromName('logins'));
      // THE FLEET, PASSED ON, so the object reads that fleet's organization.
      const res = await stub.fetch(`https://logins.internal${url.pathname}`, { method: 'POST', headers: named ? { [FLEET_HEADER]: /** @type {string} */ (header) } : {}, body: JSON.stringify(ask) });
      // ITS STATUS TOO: a refusal of the fleet named (treeOf) is not a 200.
      return json(res.status, await res.json());
    }
    /** @type {import('../../src/fleet/minter/claude.js').ClaudeConfig} */
    const claude = { depositKey: depositKeyFrom(env), logins: loginsFrom(env.LOGINS), owners, signIns: signInsFrom(env.LOGINS) };
    if (url.pathname === '/github/token') {
      return json(200, await answerGithubToken(ask, {
        depositKey: claude.depositKey,
        clientId: String(env.FLEETWRIGHT_GITHUB_CLIENT_ID || ''),
        clientSecret: String(env.FLEETWRIGHT_GITHUB_CLIENT_SECRET || ''),
      }));
    }
    if (url.pathname === '/claude/key') return json(200, await depositKeyAnswer(claude));
    if (url.pathname === '/claude/deposit') return json(200, await answerDeposit(ask, claude));
    return json(200, await answerLogin(ask, claude));
  },
};
