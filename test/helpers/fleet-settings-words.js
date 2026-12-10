// The words both phones show for who may sign in to a fleet and what it is
// called, on People (FleetSettings.swift, PeopleSheet.kt).
//
// ONE LIST FOR TWO TESTS. Each phone's layer is checked by a test of its own
// (test/tenancy-ios-in-apps.test.js, test/tenancy-android-in-apps.test.js),
// because the two layers are two branches on one base and each has to be
// green with only its own phone changed. Both hold their phone to this, so
// the phones say the same sentences without either test reading the other
// phone. The sentences say what the coordinator does (fleet-settings.js):
// an allowlist of whole addresses and `@domain`, the people invited let in
// whatever it says, the deployment's two settings named where a fleet reads
// them, and could-not-load said as that (C-5).

export const FLEET_SETTINGS_WORDS = Object.freeze({
  allowHead: 'Who may sign in',
  nameHead: "This fleet's name",
  empty: 'Nobody is on the list. Only the people invited can sign in.',
  entryPlaceholder: '@example.com or someone@example.com',
  add: 'Add to the list',
  remove: 'Remove',
  saveName: 'Save the name',
  couldNotLoad: 'Could not load who may sign in.',
  invitedNone: 'Nobody invited yet.',
  allowFleet:
    'A whole address lets in one person, and @example.com everybody at that domain. ' +
    'The people invited above can sign in whatever this list says.',
  allowEnvironment: 'This list is FLEETWRIGHT_AUTH_ALLOW where this fleet is deployed, and is changed there.',
  nameFleet: 'What an invitation calls this fleet.',
  nameEnvironment:
    'What an invitation calls this fleet. It is FLEETWRIGHT_NAME where this fleet is deployed, ' +
    'and is changed there.',
});

/** The routes the screen reads and changes, as openapi.json names them. */
export const FLEET_SETTINGS_ROUTES = Object.freeze(['/api/settings', '/api/settings/allow', '/api/settings/name']);
