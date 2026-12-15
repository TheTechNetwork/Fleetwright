// The words both phones show for a join token: Add a machine, Set up a
// machine later (JoinToken.swift, JoinToken.kt; docs/auth-and-join.md,
// "Join tokens").
//
// ONE LIST FOR TWO TESTS. Each phone's layer is checked by a test of its own
// (test/join-token-ios-in-apps.test.js, test/join-token-android-in-apps.test.js),
// because each phone is its own pull request and has to be green with only
// its own phone changed. Both hold their phone to this list, so the phones
// say the same sentences without either test reading the other phone.
//
// What the sentences have to carry: that the token adds ONE machine under ONE
// name until a time (the warning, which is the whole of what a leaked one
// costs), where it goes and where it never goes, and that it is shown once.

export const JOIN_TOKEN_WORDS = Object.freeze({
  section: 'Set up a machine later',
  open: 'New join token',
  explain: 'For a machine nobody will be at when it installs: an image build, cloud-init or a script. It joins once, by itself, under the name you give it here.',
  nameLabel: 'Machine name',
  namePrompt: 'The name it joins as',
  nameProblem: 'Letters, digits, dot, dash and underscore, starting with a letter or digit, up to 64.',
  lifeLabel: 'Works for',
  hour: '1 hour',
  day: '1 day',
  week: '7 days',
  accountLabel: 'Account it runs as',
  accountPrompt: 'Blank for whoever runs the install',
  make: 'Make join token',
  installLabel: 'On the machine, as root:',
  cloudLabel: 'Or as its cloud-init, for its first boot:',
  copyInstall: 'Copy install command',
  copyCloud: 'Copy cloud-init',
  copyToken: 'Copy join token',
  copied: 'Copied',
  shownOnce: 'Shown once. Copy it now: your fleet keeps no copy it can show again.',
  waiting: 'Waiting to join',
  noneWaiting: 'None waiting.',
  cancel: 'Cancel',
});

/** The sentences with something in them, as the pieces around each value, in order. */
export const JOIN_TOKEN_TEMPLATES = Object.freeze({
  // The sentence the issue's design turns on: one machine, one name, until a time.
  warning: ['Anyone with this can add a machine named ', ' to your fleet until ', ". Put it in that one machine's setup, never in an image others start from."],
  until: ['Until ', ''],
  noInstall: ['On that machine: fleetwright-sidecar enrol ', ''],
});

/** The lives offered, in hours, as the coordinator takes them (`hours`). */
export const JOIN_TOKEN_HOURS = Object.freeze([1, 24, 168]);

/** What the phones ask (src/fleet/coordinator/join-tokens.js, worker/src/fleet-do.js). */
export const JOIN_TOKEN_WIRE = Object.freeze({
  route: '/api/join-tokens',
  pattern: '^fwj_[0-9a-f]{12}_[0-9a-f]{48}$',
  namePattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$',
});

/** Code without its commentary, so a rule is never confused with a note about one. @param {string} s */
export const bare = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
