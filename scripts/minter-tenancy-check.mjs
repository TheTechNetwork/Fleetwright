// What the minter holds of fleets, read from its copy in R2, before a deploy
// that gives each fleet an organization of its own (tenancy D1).
//
//   node scripts/minter-tenancy-check.mjs <deposit-key.json>
//   node scripts/minter-tenancy-check.mjs <deposit-key.json> <latest.json>
//
// WHY. From D1 the minter reads the legacy fleet's organization from the rows
// it always had, and every other fleet's from rows under that fleet's id. It
// tells which fleet is the legacy one by the id it pinned the first time the
// coordinator named the legacy slug (`legacy:fleet`, src/fleet/minter/answer.js).
// So before the deploy, two things are worth knowing: whether the pin is
// there, and which id it names; and whether any fleet already has
// organization rows under an id of its own, and whether that id is the
// pinned one, which would mean the legacy fleet was once read as another.
//
// WHAT IT CANNOT TELL is who wrote the unprefixed rows. They are the legacy
// fleet's by definition, whoever filed them, so it prints their org admins
// and member ids, and no address any member is filed at, for a person who
// knows the fleet to look at.
//
// READ-ONLY, AND OFFLINE. Nothing here talks to the minter or writes
// anywhere. The rows come from the copy the minter itself writes to R2 five
// minutes after any change (src/fleet/minter/backup.js), sealed to its deposit
// key, so reading them takes that key: the file `scripts/minter-key-export.mjs
// open` wrote, which docs/vault.md says to delete once it is in Secrets Store.
// Without it, run that export again first.
//
// With one argument it prints the command that fetches the copy; with two it
// opens the copy and says what it holds. The copy can be five minutes behind.
import { readFileSync } from 'node:fs';
import { importDepositKey, open, MINTER_BACKUP_AAD } from '../src/fleet/seal.js';
import { backupPrefix } from '../src/fleet/minter/backup.js';

const [keyFile, copyFile] = process.argv.slice(2);
if (!keyFile) {
  process.stderr.write('usage: minter-tenancy-check.mjs <deposit-key.json> [<latest.json>]\n');
  process.exit(2);
}
const key = await importDepositKey(readFileSync(keyFile, 'utf8'));
const object = `${await backupPrefix(key.publicKey)}latest.json`;

if (!copyFile) {
  process.stdout.write(
    `The minter's latest copy is ${object} in its backup bucket (fleetwright-minter-backup, or FLEETWRIGHT_MINTER_BACKUP_BUCKET). Fetch it, which reads and changes nothing:\n\n` +
      `  cd worker && npx wrangler r2 object get fleetwright-minter-backup/${object} --remote --file latest.json\n\n` +
      `Then: node scripts/minter-tenancy-check.mjs ${keyFile} worker/latest.json\n`,
  );
  process.exit(0);
}

/** @type {any} */
const copy = JSON.parse(readFileSync(copyFile, 'utf8'));
if (copy?.v !== 1 || copy.depositPublic !== key.publicKey) {
  process.stderr.write('That copy was not made under this deposit key.\n');
  process.exit(1);
}
/** @type {any} */
const inside = await open({ privateKey: key.privateKey, publicKey: key.publicKey, aad: MINTER_BACKUP_AAD, sealed: copy.sealed });
/** @type {Record<string, any>} */
const rows = inside?.rows ?? {};
const keys = Object.keys(rows).sort();

const pin = rows['legacy:fleet'];
/** Rows of one fleet's own organization, by the fleet id in their key. @type {Map<string, number>} */
const ownTrees = new Map();
let legacyTree = 0;
for (const k of keys) {
  const fleet = /^org:([a-z0-9]{20}):admins$/.exec(k)?.[1] ?? /^org[ml]:([a-z0-9]{20}):/.exec(k)?.[1];
  if (fleet) ownTrees.set(fleet, (ownTrees.get(fleet) ?? 0) + 1);
  else if (k === 'org:admins' || /^org[ml]:[^:]+$/.test(k)) legacyTree += 1;
}
const owners = keys.filter((k) => k.startsWith('owners:'));

const lines = [`A copy made ${new Date(Number(inside.at)).toISOString()}, holding ${keys.length} rows.`];
lines.push(pin?.id
  ? `The legacy fleet is pinned: ${pin.slug} is ${pin.id}, since ${new Date(Number(pin.at)).toISOString()}.`
  : 'No legacy fleet is pinned. The first request naming FLEETWRIGHT_LEGACY_TENANT pins it.');
lines.push(`The legacy fleet's organization: ${legacyTree} rows (org:admins, orgm:, orgl:).`);
const admins = Array.isArray(rows['org:admins']?.admins) ? rows['org:admins'].admins : [];
lines.push(`  Its org admins: ${admins.length ? admins.join(', ') : 'nobody'}.`);
const members = keys.filter((k) => /^orgm:[^:]+$/.test(k) && !rows[k]?.removed).map((k) => `${k.slice('orgm:'.length)} (${rows[k]?.kind === 'agent' ? 'agent' : 'person'})`);
lines.push(`  Its members: ${members.length ? members.join(', ') : 'none'}.`);
for (const k of owners) {
  const id = k.slice('owners:'.length);
  const list = Array.isArray(rows[k]?.owners) ? rows[k].owners.join(', ') : '(none)';
  lines.push(`${k}: ${list}${id === pin?.id ? ' (the legacy fleet, from FLEETWRIGHT_GITHUB_MINT_OWNERS)' : ''}`);
}
if (ownTrees.size) {
  for (const [id, n] of ownTrees) lines.push(`A fleet's own organization, ${id}: ${n} rows.${id === pin?.id ? ' THIS IS THE PINNED LEGACY ID, whose organization should be unprefixed.' : ''}`);
} else {
  lines.push('No fleet has an organization of its own yet.');
}
const fine = Boolean(pin?.id) && ![...ownTrees.keys()].includes(pin?.id);
lines.push(fine ? 'Nothing here stands in the way of the deploy.' : 'Look at the lines above before the deploy.');
process.stdout.write(`${lines.join('\n')}\n`);
