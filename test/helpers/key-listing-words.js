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

// WHERE EVERY OTHER SENTENCE SENDS A PERSON TO LIST IT. Both phones used to
// have a "Runners" heading where a person signed in to GitHub, and four
// sentences on each phone, the coordinator's remedy and the minter's
// not_bound still said "under Runners" after it was gone, so they sent a
// person nowhere. The sign-in is under You › GitHub, signing in there lists
// the key, and the button above asks again when that did not; a sentence
// about a key that is not listed names both, because a person signed in
// already has nothing left to sign in to. The button is named as it is
// drawn, with the apostrophe a sentence uses. Each phone's own test holds it
// to these (test/you-github-android-in-apps.test.js,
// test/you-github-ios-in-apps.test.js), and test/signed-carry.test.js the
// coordinator's remedy.
const LIST_KEY = KEY_LISTING_WORDS.listKey.replaceAll('\'', '’');
const LISTS_IT = `Signing in to GitHub under You › GitHub lists it, and if this phone is signed in already, ${LIST_KEY} there asks again and says why when it cannot.`;

export const YOU_GITHUB_WORDS = Object.freeze({
  /** In place of the toggle that lets a session start sessions, and when an MCP client's delegation could not be signed. */
  notListed: `This phone signs once its key is listed. ${LISTS_IT}`,
  /** An engine sign-in a box refused `signature_required`, after the box's name. */
  engineSignature: ` takes this only when this phone signed it, and this phone’s key is not listed yet. ${LISTS_IT} Then try again.`,
  /** Remove member on a phone with no GitHub sign-in, where the fleet keeps a vault. */
  removalNeedsGitHub: 'Sign in to GitHub under You › GitHub first. Removing a member also tells the vault, which keeps who may use its credentials.',
  /** The coordinator's remedy for a phone's request a box refused for want of a signature (core.js, remedyFor). */
  appRemedy: `Your phone signs what it sends once its key is listed. Signing in to GitHub under You › GitHub lists it, and if your phone is signed in already, ${LIST_KEY} there asks again and says why when it cannot. Then ask again.`,
});

/** A sentence that names the Runners heading as a place to go, which no screen has. */
export const RUNNERS_AS_A_PLACE = /under \*?Runners\b|Runners (?:from|on) this phone/;

/** Code without its commentary, so a note about what a sentence used to say is not taken for the sentence. */
export const bare = (/** @type {string} */ s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*$/gm, '');
