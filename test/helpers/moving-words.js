// The words both phones show when a fleet moves to an address of its own
// (Moving.swift, Moving.kt; docs/tenancy.md, "Moving to fltwrt.com").
//
// ONE LIST FOR TWO TESTS. Each phone's layer is checked by a test of its own
// (test/moving-ios-in-apps.test.js, test/moving-android-in-apps.test.js),
// because the two layers are two branches on one base and each has to be
// green with only its own phone changed. Both hold their phone to this, so the
// phones say the same sentences without either test reading the other phone.
//
// The sentences say what the coordinator and the phone do: the phone follows
// only a move it checked, and says the answer is unknown when a check fails (C-5);
// an admin sees what still uses the old address, a Move button only where a
// machine can take one (C-2), and for an older machine the command that moves it
// by hand.

export const MOVING_WORDS = Object.freeze({
  cannotTell: 'Whether this fleet moved is unknown: the move could not be checked, so this phone kept the address above.',
  noticeTitle: 'Fleet address',
  sectionTitle: 'Fleet address',
  stillOld: 'Still on the old address',
  notSeen: 'Not seen since the move',
  moveButton: 'Move',
  copy: 'Copy',
  allSeen: 'Everything has been seen at the new address.',
  failed: 'What still uses the old address is unknown.',
  tryAgain: 'Try again',
  moving: 'Asking it to move…',
});

/**
 * The sentences with something in them, as the pieces around each value, in
 * order: `here` is "This fleet is at bbb.fltwrt.com. fleet.thetech.network
 * answers for it until 4 April 2027."
 */
export const MOVING_TEMPLATES = Object.freeze({
  noticeBody: ["Your fleet's address is now ", '.'],
  here: ['This fleet is at ', '. ', ' answers for it until ', '.'],
  lastUsed: ['Last used the old address ', ''],
  speaks: ['Speaks protocol ', '. Change it on the machine:'],
  answered: ['The request came back with status ', '.'],
  copyFor: ['Copy the command for ', ''],
});

/** A machine that has not said which protocol it speaks. */
export const SPEAKS_UNKNOWN = 'Has not said which protocol it speaks. Change it on the machine:';

/** The address a person types first, now that a fleet has one of its own. */
export const ADDRESS_PLACEHOLDER = 'https://yourname.fltwrt.com';

/** What the phones ask and read (worker/src/fleet-do.js, src/fleet/protocol/intents.js). */
export const MOVING_WIRE = Object.freeze({
  route: '/api/moving',
  me: '/api/me',
  movedField: 'moved',
  verb: 'relocate',
  context: 'relocate',
  minterKeyPath: '/.well-known/fleetwright-minter',
  fixture: 'relocate-move',
});
