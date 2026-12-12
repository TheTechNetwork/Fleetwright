// The words both phones show for taking a copy of this fleet, under You ›
// This fleet (FleetExport.swift, FleetExport.kt).
//
// ONE LIST FOR TWO TESTS. Each phone's layer is checked by a test of its own
// (test/fleet-export-ios-in-apps.test.js, test/fleet-export-android-in-apps.test.js),
// because the two layers are two branches on one base and each has to be
// green with only its own phone changed. Both hold their phone to this, so the
// phones say the same sentences without either test reading the other phone.
// The sentences say what the coordinator does (src/fleet/coordinator/tenant-export.js):
// the copy is for an admin, holds no credential, and names what it left out;
// and a reply that is not a copy is said as that (C-5).

export const FLEET_EXPORT_WORDS = Object.freeze({
  button: 'Export a copy of this fleet',
  about: 'Its people, machines and settings as one file, without credentials, to keep somewhere other than Cloudflare.',
  working: 'Taking a copy…',
  notAdmin: 'Only an admin can take a copy of this fleet.',
  notTaken: 'The copy was not taken.',
  notACopy: 'The reply was not a copy of this fleet.',
});

/**
 * The sentence for a copy taken, in the pieces around its two counts: "Copied
 * 23 rows, with credentials left out. The copy names the 9 rows it skipped and
 * why." The second sentence only when something was left out. What each phone
 * builds from these is run by FleetExportTests.swift and FleetExportTest.kt.
 */
export const FLEET_EXPORT_TAKEN = Object.freeze({
  copied: ['Copied ', ', with credentials left out.'],
  skipped: [' The copy names the ', ' it skipped and why.'],
  one: '1 row',
  many: ' rows',
});

/** The route the button asks (worker/src/fleet-do.js). */
export const FLEET_EXPORT_ROUTE = '/api/tenant/export';
