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
// BOTH ENDS ARE TEMPORARY AND OFF UNTIL THEIR KEY EXISTS: RELAY_EXPORT_KEY as
// a secret on the fleetwright-relay Worker, RELAY_IMPORT_KEY on
// push-apn-relay's. Set both for the run, delete both after it. A run twice
// writes the same rows twice, so a run cut short is run again.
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
console.log('Now delete RELAY_EXPORT_KEY from the fleetwright-relay Worker and RELAY_IMPORT_KEY from push-apn-relay.');
