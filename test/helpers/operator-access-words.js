// The words both phones show for a fleet of its own as its admins look after
// it (OperatorAccess.swift, OperatorAccess.kt; docs/tenancy.md): operator
// access, what the operator did, the fleet's deletion, and the GitHub
// organizations its runners are given tokens for.
//
// ONE LIST FOR TWO TESTS. Each phone's layer is checked by a test of its own
// (test/operator-access-ios-in-apps.test.js,
// test/operator-access-android-in-apps.test.js), because the two layers are
// two branches on one base and each has to be green with only its own phone
// changed. Both hold their phone to this, so the phones say the same
// sentences without either test reading the other phone.
//
// What the sentences promise is what the coordinator does: Look reads the
// routes in OPERATOR_ROUTES.look and nothing that shows what a session says
// or holds; Look and fix adds the routes and verbs in OPERATOR_ROUTES.fix
// (src/fleet/coordinator/operator.js). A state the phone could not read is
// said as unknown and never as Off (C-5).

export const OPERATOR_WORDS = Object.freeze({
  sectionTitle: 'Operator access',
  off: 'Off. The operator cannot see or change this fleet.',
  turnOn: 'Turn on…',
  turnOff: 'Turn off now',
  unknown: 'Whether operator access is on is unknown.',
  tryAgain: 'Try again',
  look: 'Look',
  fix: 'Look and fix',
  lookBody: "The operator can see this fleet's machines, sessions and their states, events, people, budgets and tasks. Not what any session says or holds, and nothing changes.",
  fixBody: "Everything Look shows, and the operator can stop a session, remove a machine, update, upgrade or reboot one that does not pin its admins, cancel a pin and send an invitation again. Never start or read a session, or touch anybody's sign-ins.",
  footnote: 'The operator runs this coordinator and could change the code that keeps this promise. Machines that pin their own admins and set FLEETWRIGHT_REQUIRE_SIGNED=all take nothing from the operator either way.',
  sheetTitle: 'Turn on operator access',
  levelHead: 'What the operator may do',
  durationHead: 'For how long',
  oneHour: '1 hour',
  oneDay: '24 hours',
  oneWeek: '7 days',
  turnOnButton: 'Turn on',
  cancel: 'Cancel',
  notSigned: 'This phone could not sign the grant, so operator access is still off.',
  noFleetId: 'This fleet did not say its id, so this phone cannot make a grant for it.',
  auditTitle: 'What the operator did',
  auditEmpty: 'Nothing yet.',
  auditUnknown: 'What the operator did is unknown.',
});

export const DELETION_WORDS = Object.freeze({
  sectionTitle: 'Deleting this fleet',
  cancel: 'Cancel deletion',
  confirm: 'Confirm',
  ask: 'Ask the operator to delete this fleet…',
  askTitle: 'Ask the operator to delete this fleet?',
  askBody: 'The operator can then delete it, seven days after they schedule it, and every admin is told each day until then. Take a copy first with Export a copy of this fleet.',
  askButton: 'Ask the operator',
  withdraw: 'Withdraw the request',
  unknown: 'Whether this fleet is being deleted is unknown.',
});

export const ORG_WORDS = Object.freeze({
  sectionTitle: 'GitHub organizations',
  about: "This fleet's runners can be given GitHub tokens for these organizations.",
  none: 'None yet.',
  add: 'Add an organization…',
  sheetTitle: 'Add an organization',
  field: 'Organization name',
  why: 'GitHub asks you to sign in, so this fleet can check that you are an owner of the organization and that the Fleetwright app is installed on it.',
  signInAndAdd: 'Sign in to GitHub and add',
  working: 'Checking with GitHub…',
  remove: 'Remove',
  unknown: 'Which GitHub organizations this fleet uses is unknown.',
  noSignIn: 'This fleet cannot start a GitHub sign-in.',
});

/**
 * The sentences with something in them, as the pieces around each value, in
 * order: `on` is "On: Look, until Thu 14 Jan 18:00, turned on by
 * eli@example.com."
 */
export const OPERATOR_TEMPLATES = Object.freeze({
  on: ['On: ', ', until ', ', turned on by ', '.'],
  auditRow: ['', ' · ', ' · ', ' · ', ''],
  answered: ['The request came back with status ', '.'],
  scheduled: ['This fleet will be deleted on ', '.'],
  confirmedBy: ['Confirmed by ', '.'],
  asked: ['', ' asked the operator to delete this fleet.'],
  addedBy: ['Added by ', ' on ', ''],
  removeAsk: ["Stop giving this fleet's runners tokens for ", '?'],
});

/**
 * How a time is written in these sentences, the same on both phones: a grant's
 * end and an audit row in the phone's own time zone, and the deletion day in
 * UTC, as src/fleet/coordinator/lifecycle.js `dayOf` writes it in the push.
 */
export const OPERATOR_DATES = Object.freeze({
  until: 'EEE d MMM HH:mm',
  day: 'EEE d MMM yyyy',
});

/** The grant's durations, as the phones offer them (operator-grant.js GRANT_DURATIONS_MS). */
export const GRANT_CHOICES = Object.freeze([
  ['oneHour', 3_600_000],
  ['oneDay', 86_400_000],
  ['oneWeek', 604_800_000],
]);

/** What the phones ask and send (worker/src/fleet-do.js, src/fleet/protocol/operator-grant.js). */
export const OPERATOR_WIRE = Object.freeze({
  access: '/api/operator',
  audit: '/api/operator/audit',
  deletion: '/api/tenant/deletion',
  deleteRequest: '/api/tenant/delete-request',
  orgs: '/api/github/orgs',
  context: 'operator-grant',
  fixture: 'operator-grant',
});
