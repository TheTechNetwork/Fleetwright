// Set up a machine later, as Android draws it: a join token for one new
// machine (docs/auth-and-join.md, "Join tokens").
//
//   node --test test/join-token-android-in-apps.test.js
//
// What a person sees: the section under Add a machine only where the fleet
// answers the list (C-2), the form whose button waits for a name the fleet
// will take, the warning above what to copy, Copy for the install command and
// for cloud-init, when it stops working, and the waiting ones with Cancel.
// The words are one list with the iPhone's (test/helpers/join-token-words.js),
// which test/join-token-ios-in-apps.test.js holds the other phone to.
//
// What the checks answer is JoinTokenTest.kt's, which runs them on the JVM;
// this reads the words, where each is drawn, and the wire.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { JOIN_TOKEN_WORDS, JOIN_TOKEN_TEMPLATES, JOIN_TOKEN_HOURS, JOIN_TOKEN_WIRE, bare } from './helpers/join-token-words.js';

const KT = 'apps/android/app/src/main/java/network/thetech/fleetwright/';
const read = (/** @type {string} */ p) => readFileSync(new URL(`../${KT}${p}`, import.meta.url), 'utf8');
const TOKEN = bare(read('JoinToken.kt'));
const SCREEN = bare(read('MachinesScreen.kt'));
const CLIENT = bare(read('Fleet.kt'));

/** The constant names JoinToken.kt gives the list's words. */
const NAMES = {
  section: 'SECTION', open: 'OPEN', explain: 'EXPLAIN', nameLabel: 'NAME_LABEL', namePrompt: 'NAME_PROMPT',
  nameProblem: 'NAME_PROBLEM', lifeLabel: 'LIFE_LABEL', accountLabel: 'ACCOUNT_LABEL', accountPrompt: 'ACCOUNT_PROMPT',
  make: 'MAKE', installLabel: 'INSTALL_LABEL', cloudLabel: 'CLOUD_LABEL', copyInstall: 'COPY_INSTALL',
  copyCloud: 'COPY_CLOUD', copyToken: 'COPY_TOKEN', copied: 'COPIED', shownOnce: 'SHOWN_ONCE', waiting: 'WAITING',
  noneWaiting: 'NONE_WAITING', cancel: 'CANCEL',
};

test('Android says every sentence of the list, word for word', () => {
  for (const [name, words] of Object.entries(JOIN_TOKEN_WORDS)) {
    if (['hour', 'day', 'week'].includes(name)) continue;
    assert.ok(TOKEN.includes(`const val ${NAMES[/** @type {keyof typeof NAMES} */ (name)]} = "${words}"`), `${name}: "${words}" is not JoinToken.${NAMES[/** @type {keyof typeof NAMES} */ (name)]}`);
  }
  const lives = [...TOKEN.matchAll(/Life\((\d+), "([^"]+)"\)/g)].map((m) => [Number(m[1]), m[2]]);
  assert.deepEqual(lives, [[JOIN_TOKEN_HOURS[0], JOIN_TOKEN_WORDS.hour], [JOIN_TOKEN_HOURS[1], JOIN_TOKEN_WORDS.day], [JOIN_TOKEN_HOURS[2], JOIN_TOKEN_WORDS.week]]);
  assert.match(TOKEN, /const val DEFAULT_HOURS = 24\b/);
  assert.ok(TOKEN.includes(`"${JOIN_TOKEN_TEMPLATES.warning[0]}$name${JOIN_TOKEN_TEMPLATES.warning[1]}$until${JOIN_TOKEN_TEMPLATES.warning[2]}"`), 'the warning is not the list’s');
  assert.ok(TOKEN.includes(`"${JOIN_TOKEN_TEMPLATES.until[0]}$whenText"`));
  assert.ok(TOKEN.includes(`"${JOIN_TOKEN_TEMPLATES.noInstall[0]}$token"`));
  assert.ok(TOKEN.includes(`val TOKEN_PATTERN = Regex("""${JOIN_TOKEN_WIRE.pattern}""")`));
  assert.ok(TOKEN.includes(`val NAME_PATTERN = Regex("""${JOIN_TOKEN_WIRE.namePattern}""")`));
});

test('Add a machine offers it only where the fleet answers the list, beside the pin, with the waiting ones and Cancel', () => {
  // C-2: null is "not offered", and the section is drawn only from a list.
  assert.match(SCREEN, /waitingJoins\?\.let \{ waiting ->\s*SectionHead\(JoinToken\.SECTION\)\s*OpenRow\(JoinToken\.OPEN\) \{ showJoin = true \}/);
  assert.match(CLIENT, /val \(status, text\) = exchange\("GET", "\/api\/join-tokens", null\)\s*if \(status != 200\) return@runCatching null/);
  const sheet = SCREEN.slice(SCREEN.indexOf('private fun AddMachineSheet('));
  assert.ok(sheet.indexOf('SectionHead("A machine you have")') < sheet.indexOf('SectionHead(JoinToken.SECTION)'), 'not beside the pin');
  assert.ok(sheet.indexOf('SectionHead(JoinToken.SECTION)') < sheet.indexOf('SectionHead("A machine for a while")'));
  assert.match(SCREEN, /if \(waiting\.isEmpty\(\)\) \{\s*Hint\(JoinToken\.NONE_WAITING\)/);
  assert.match(SCREEN, /Text\(join\.hostId, style = Design\.Style\.body/);
  assert.match(SCREEN, /Text\(JoinToken\.until\(joinWhen\(join\.expiresAt\)\)/);
  assert.match(SCREEN, /QuietButton\(\s*JoinToken\.CANCEL,\s*destructive = true,/);
  assert.match(CLIENT, /exchange\("DELETE", "\/api\/join-tokens\/\$id", null\)/);
  // Listed again whenever the sheet that makes one closes.
  assert.match(SCREEN, /if \(showJoin\) JoinTokenSheet\(settings, onDismiss = \{ showJoin = false; joinsAsked \+= 1 \}\)/);
  assert.match(SCREEN, /LaunchedEffect\(joinsAsked\) \{ waitingJoins = Fleet\(settings\)\.joinTokens\(\) \}/);
});

test('the form asks for the name, the life and the account, and offers the button only for what the fleet will take', () => {
  const sheet = SCREEN.slice(SCREEN.indexOf('private fun JoinTokenSheet('));
  assert.match(sheet, /label = \{ Text\(JoinToken\.NAME_LABEL\) \},\s*placeholder = \{ Text\(JoinToken\.NAME_PROMPT\) \}/);
  assert.match(sheet, /label = \{ Text\(JoinToken\.ACCOUNT_LABEL\) \},\s*placeholder = \{ Text\(JoinToken\.ACCOUNT_PROMPT\) \}/);
  // Each life a 48dp radio row TalkBack reads as one choice of three.
  assert.match(sheet, /JoinToken\.LIVES\.forEach \{ life ->\s*Row\(\s*Modifier\.fillMaxWidth\(\)\.heightIn\(min = 48\.dp\)\s*\.selectable\(selected = hours == life\.hours, enabled = !making, role = Role\.RadioButton/);
  assert.match(sheet, /val runAsWrong = runAsProblem\(runAs\)/, 'the account is not checked as the pin’s is');
  assert.match(sheet, /PrimaryButton\(\s*JoinToken\.MAKE,\s*enabled = !making && JoinToken\.canMake\(name\) && runAsWrong == null,/);
  const fn = /suspend fun makeJoinToken\([\s\S]*?\n {4}\}/.exec(CLIENT);
  assert.ok(fn, 'makeJoinToken is gone');
  assert.match(fn[0], /mutableMapOf<String, Any>\("hostId" to hostId\.trim\(\), "hours" to hours\)/);
  assert.match(fn[0], /if \(sent != null\) fields\["runAs"\] = sent/);
  assert.match(fn[0], /post\("\/api\/join-tokens", body\)/);
});

test('the result leads with the warning, then the command and cloud-init with Copy, and shows nothing it cannot vouch for', () => {
  const sheet = SCREEN.slice(SCREEN.indexOf('private fun JoinTokenSheet('));
  const result = sheet.slice(sheet.indexOf('made?.let { join ->'));
  const warning = result.indexOf('JoinToken.warning(join.hostId, joinWhen(join.expiresAt))');
  assert.ok(warning > 0, 'the warning is not drawn');
  assert.ok(warning < result.indexOf('JoinToken.COPY_INSTALL'), 'the warning is not above what to copy');
  assert.match(result, /Copyable\(JoinToken\.INSTALL_LABEL, install, JoinToken\.COPY_INSTALL\)/);
  assert.match(result, /Copyable\(JoinToken\.CLOUD_LABEL, it, JoinToken\.COPY_CLOUD\)/);
  assert.match(result, /Copyable\(null, JoinToken\.noInstall\(join\.token\), JoinToken\.COPY_TOKEN, copying = join\.token\)/);
  assert.match(result, /Hint\(JoinToken\.SHOWN_ONCE\)/);
  assert.match(sheet, /setPrimaryClip\(android\.content\.ClipData\.newPlainText\(copy, copying\)\)/);
  const fn = /suspend fun makeJoinToken\([\s\S]*?\n {4}\}/.exec(CLIENT)?.[0] ?? '';
  assert.match(fn, /val install = if \(dropped\) null else JoinToken\.checkedInstall\(reply, token\)/);
  assert.match(fn, /cloudInit = if \(install == null\) null else JoinToken\.cloudInit\(cloud, install, token\)/);
});
