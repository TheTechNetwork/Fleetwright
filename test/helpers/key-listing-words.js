// What both phones say about whether their own signing key is listed, under
// You › GitHub beside the GitHub sign-in, and when turning operator access on
// stops because it is not (DeviceSigning.swift, DeviceSigning.kt, `KeyListing`;
// docs/signed-intents.md, "Listing a phone's key").
//
// WHY THERE IS A LINE AT ALL. A phone listed its key only on its way to
// sending a machine a command, at most once in ten minutes, and threw away
// the vault's answer when it was refused. An admin signed in to GitHub, whose
// key had never been listed, turned operator access on and was told to sign
// in to GitHub, which listed nothing. The line says which it is, the vault's
// own reason when it refused, and offers a button that asks again now.
//
// ONE LIST, held to each phone by that phone's own test and to the
// coordinator's not_listed sentence by test/operator-access.test.js, which
// names the button.

export const KEY_LISTING_WORDS = Object.freeze({
  listed: 'This phone\'s key is listed, so your machines can check what it signs.',
  notYet: 'This phone\'s key is not listed yet, so it signs nothing.',
  /** Before the vault's own sentence, which follows after a space. */
  refusedLead: 'This phone\'s key is not listed, so it signs nothing.',
  listing: 'Listing this phone\'s key…',
  listKey: 'List this phone\'s key',
  /** When turning operator access on stops: before the vault's own sentence. */
  grantLead: 'This phone\'s key could not be listed, so operator access is still off.',
  /** In place of the vault's sentence when nothing came back to say why. */
  noAnswer: 'The vault did not answer.',
});
