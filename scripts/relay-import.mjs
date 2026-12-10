#!/usr/bin/env node
// Copy the fleets registered with the old relay to push-apn-relay, once, so
// every self-hoster's FLEETWRIGHT_RELAY_FLEET and _SECRET open the new relay
// as a sender of the Fleetwright app, and they change only the address.
// CONTRACT-T §14.6 and §9 step 6; the owner runs it, after approving it.
//
//   RELAY_EXPORT_KEY=… RELAY_IMPORT_KEY=… node scripts/relay-import.mjs \
//     --from https://fleet.thetech.network --to https://push.consultinc.group
//
// ONLY HASHES AND DATES MOVE. The old relay's export (src/fleet/relay/relay.js,
// `exportFleets`) gives each fleet's id, its secret's SHA-256 and the days it
// was made and last used, and nothing else: no secret, which neither side
// has, and no sign-in callback or key, which stay with the sign-in relay that
// uses them. This writes each as a sender row of push-apn-relay's,
// `s:<fleet id> = { app: "fleetwright", secret: <the same hash> }`, through
// its import route.
//
// BOTH ENDS ARE TEMPORARY AND OPEN FOR AN HOUR: RELAY_EXPORT_KEY and
// RELAY_EXPORT_OPENED_AT (ms since the epoch, `date +%s000`) as secrets on the
// fleetwright-relay Worker, RELAY_IMPORT_KEY and its own opening time on
// push-apn-relay's (its import workflow sets those). Each closes itself an
// hour after it was opened; delete them after.
//
// SAFE TO RUN AGAIN, AND RUN TWICE. The export only reads, and push-apn-relay
// keeps a sender it already has (`kept` in its answer), so a second run adds
// only the fleets registered since the first. The order (docs/push.md):
//
//   1. push-apn-relay deployed;
//   2. this repository's coordinator and relay deployed, forwarding off, so
//      the old relay still delivers and the export is there;
//   3. this script;
//   4. this script again, just before the next step, for late registrations;
//   5. the repository variable FLEETWRIGHT_RELAY_FORWARD_PUSH=1 and a deploy,
//      after which the old relay hands push on and registers no push-only
//      fleet.
//
// THE IMPORT ROUTE IS push-apn-relay's AND NOT IN ITS PUBLIC CONTRACT, being
// temporary: `POST /v1/import` with `Authorization: Bearer <RELAY_IMPORT_KEY>`
// and `{ app, senders: [{ id, secret, made, used }] }`, answered with
// `{ ok, imported, kept }` (push-apn-relay's src/relay.js, `importSenders`).
//
// Prints counts, never a hash.

import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { from: { type: 'string' }, to: { type: 'string', default: 'https://push.consultinc.group' } } });
const from = String(values.from || '').replace(/\/+$/, '');
const to = String(values.to || '').replace(/\/+$/, '');
const exportKey = process.env.RELAY_EXPORT_KEY ?? '';
const importKey = process.env.RELAY_IMPORT_KEY ?? '';
if (!/^https:\/\/[^/\s]+$/.test(from) || !/^https:\/\/[^/\s]+$/.test(to)) {
  console.error('Give both relays as origins: --from https://<the old relay\'s host> --to https://<push-apn-relay>.');
  process.exit(2);
}
if (!exportKey || !importKey) {
  console.error('Set RELAY_EXPORT_KEY and RELAY_IMPORT_KEY in the environment, the values just put on the two Workers.');
  process.exit(2);
}

let after = '';
let read = 0;
let imported = 0;
for (;;) {
  const page = await fetch(`${from}/relay/v1/export${after ? `?after=${encodeURIComponent(after)}` : ''}`, { headers: { authorization: `Bearer ${exportKey}` } });
  const got = /** @type {any} */ (await page.json().catch(() => null));
  if (!page.ok || !got?.ok || !Array.isArray(got.fleets)) {
    console.error(`The old relay did not export (${page.status}): ${got?.text ?? 'no answer'}. ${imported} of ${read} imported so far.`);
    process.exit(1);
  }
  read += got.fleets.length;
  if (got.fleets.length) {
    const senders = got.fleets.map((/** @type {any} */ f) => ({ id: f.fleet, secret: f.secret, ...(Number.isSafeInteger(f.made) ? { made: f.made } : {}), ...(Number.isSafeInteger(f.used) ? { used: f.used } : {}) }));
    const res = await fetch(`${to}/v1/import`, {
      method: 'POST',
      headers: { authorization: `Bearer ${importKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ app: 'fleetwright', senders }),
    });
    const done = /** @type {any} */ (await res.json().catch(() => null));
    if (!res.ok || !done?.ok) {
      console.error(`push-apn-relay did not import (${res.status}): ${done?.error?.text ?? done?.text ?? 'no answer'}. ${imported} of ${read} imported so far.`);
      process.exit(1);
    }
    imported += Number(done.imported ?? senders.length);
  }
  if (!got.next) break;
  after = String(got.next);
}
console.log(`${imported} of ${read} fleets imported as senders of the Fleetwright app.`);
console.log('Run it once more just before forwarding is switched on, then delete RELAY_EXPORT_KEY and RELAY_EXPORT_OPENED_AT from the fleetwright-relay Worker and close push-apn-relay\'s import.');
