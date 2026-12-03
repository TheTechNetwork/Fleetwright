// Every person runs every engine, set up from the Android phone (protocol 25,
// docs/engines.md): what a machine's page says about its image and its
// engines, what New session asks of a person's own session, and a sign-in
// for somebody with no member.
//
//   node --test test/engines-android-in-apps.test.js
//
// A read of the Kotlin, like the other *-in-apps tests: it compiles only in
// CI. What a build cannot check is what this holds (C-2, C-5):
//
//   1. THE WORDS ARE FIXED, the same as iOS: the four session images, the
//      Engines section's one word a row, New session's two sentences. Which
//      words is held here; that iOS says the same is the cross-phone test's.
//   2. NOTHING IS OFFERED THAT WOULD BE REFUSED: the two images with engines,
//      a person's own engine and their own sign-in only on a machine that
//      speaks 25; a switch only for whoever may change the machine and only
//      where there is something its own setting can change; the image with
//      engines only where the image is all that is missing and may be
//      switched; Start not where the machine does not run the engine chosen.
//   3. NULL IS UNKNOWN, NEVER NONE: a machine that says `engines: null` is
//      not read as one that runs Claude Code alone, and the narrowing a
//      machine too old to send stays null and offers no switch.
//   4. WHAT IS SENT IS WHAT THE FLEET TAKES: the person's engine in the one
//      line a member's travel in (`encodeEngines`), never beside a member;
//      a sign-in with no member sends none; `boxengines` the whole list off.
//
// Identifiers are matched as `\w+` wherever the rule does not depend on one.
// What a machine and your fleet do with any of it is their own tests'.

import test from 'node:test';
import assert from 'node:assert/strict';
import { androidSources } from './helpers/android-sources.js';
import { ENGINE_IDS, API_PROVIDERS, API_KEY_ITEMS, encodeEngines, decodeEngines } from '../src/fleet/protocol/engines.js';

const ANDROID = androidSources();

/** `assert.match`, saying which rule went and not the megabytes it went from. @param {string} src @param {RegExp} re @param {string} what */
const has = (src, re, what) => assert.ok(re.test(src), `${what}\n  looked for ${re}`);
/** A string as a regex that matches it and nothing else. @param {string} s */
const lit = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** The first capture, or a failure that says what was being looked for. @param {string} src @param {RegExp} re @param {string} what */
const found = (src, re, what) => {
  const m = re.exec(src);
  assert.ok(m, `${what}\n  looked for ${re}`);
  return m[1];
};
/** A function's body, from where it opens to its closing brace at the same indent. @param {string} src @param {string} opens @param {string} what */
const fn = (src, opens, what) => {
  const at = src.indexOf(opens);
  assert.ok(at >= 0, `${what}\n  looked for ${opens}`);
  const indent = /[ \t]*$/.exec(src.slice(0, at))?.[0] ?? '';
  const end = src.indexOf(`\n${indent}}\n`, at);
  assert.ok(end > at, `${what}: its end was not found`);
  return src.slice(at, end);
};

// The protocol a person's own engines need, read off the source so the rules
// below hold whatever it is called. Asked inside each test, so each fails on
// its own rule.
const protocol = () => found(ANDROID, /const val (\w+) = 25\n/, 'Android does not know the protocol a person’s own engines need');

test('Android: a machine’s session image is one of four, and the two with engines are offered only to a machine that takes them', () => {
  // The four, by the machine's word and the person's, in the order offered.
  has(ANDROID, /listOf\(\s*"minimal" to "No browser",\s*"browser" to "Browser",\s*"engines" to "Engines",\s*"browser-engines" to "Browser and engines",\s*\)/, 'Android does not name the four session images, or names them in another order');
  // From 25 all four; below it, the first two, which a machine below 25 takes.
  has(ANDROID, new RegExp(`if \\(\\(\\w+ \\?: 0\\) >= ${protocol()}\\) (\\w+) else \\1\\.take\\(2\\)`), 'Android offers the images with engines to a machine that refuses them');
  // The page: a word for somebody who may not switch it, the choice for
  // somebody who may, and anything else is a custom image named as one.
  has(ANDROID, /pinned \|\| \w+\(v\) == null -> Text\(\s*\(if \(pinned\) "Fixed on this machine: " else "Custom image: "\)/, 'Android draws a choice over an image it has no word for');
  has(ANDROID, /!actsOnBox -> Hint\(\w+\(v\)\.orEmpty\(\)\)[\s\S]{0,120}?else -> \w+\(v, h\.protocol, busy\) \{ value -> run \{ it\.sandbox\(hostId, to = value\) \} \}/, 'Android lets somebody who may not switch the image choose one, or offers the images without asking what the machine takes');
});

test('Android: a machine’s Engines section says one word a row, Unknown where the machine did not say, and offers only what would work', () => {
  for (const word of ['Engines', 'Runs here', 'Not in this image', 'Turned off on this machine', 'Needs sessions in a container', 'Unknown', 'Use the image with engines']) {
    assert.ok(ANDROID.includes(`"${word}"`), `Android does not say “${word}” on a machine’s Engines section`);
  }
  const rows = fn(ANDROID, 'internal fun machineEngineRows(', 'Android does not work out a machine’s Engines rows');
  // UNKNOWN FOR EVERY ROW where the machine did not say what it runs: the
  // three engines, in the fleet's order, then the providers.
  assert.ok(ANDROID.includes(`listOf(${ENGINE_IDS.map((id) => `"${id}"`).join(', ')})`), 'Android’s engines are not the fleet’s, in its order');
  has(rows, /val (\w+) = host\.engines\s*if \(\1 == null\) \{\s*return ENGINE_IDS\.map \{ \w+\(it, engineName\(it\), \w+\.UNKNOWN\) \} \+\s*API_PROVIDERS\.map \{ \w+\(it\.id, it\.says, \w+\.UNKNOWN, provider = true\) \}/, 'Android says something other than Unknown about engines on a machine that did not say what it runs');
  for (const p of Object.values(API_PROVIDERS)) assert.ok(ANDROID.includes(`says = "${p.says}"`), `Android does not name ${p.says} under OpenCode`);
  // THE FIRST THAT IS TRUE, in this order: off by the machine's own setting
  // (with its switch at off), runs here (with its switch only where the
  // machine says what is off), no container, not in this image (the one row
  // that may offer the image), and what is left: turned off, with no switch.
  // THE MACHINE'S OWN SWITCH ONLY ON A PUBLISHED IMAGE: on a custom one the
  // engines are its operator's setting and the list turned off does not
  // apply, so nothing below may read it there.
  has(rows, /val (\w+) = variant != null && sessionImageWord\(variant\) != null\s*val (\w+) = host\.enginesOff\.takeIf \{ \1 \}/, 'Android draws the machine’s own engine switch on a custom image');
  assert.equal((rows.match(/host\.enginesOff/g) ?? []).length, 1, 'Android reads what a machine turned off past the published-image gate');
  has(rows, new RegExp([
    'id == ENGINE_DEFAULT -> \\w+\\(id, name, \\w+\\.RUNS\\)',
    '(\\w+) != null && id in \\1 -> \\w+\\(id, name, \\w+\\.TURNED_OFF, on = false\\)',
    'id in \\w+ -> \\w+\\(id, name, \\w+\\.RUNS, on = if \\(\\1 != null\\) true else null\\)',
    'host\\.sessionsUncontained -> \\w+\\(id, name, \\w+\\.NEEDS_CONTAINER\\)',
    'host\\.enginesImage\\?\\.contains\\(id\\) == false -> \\w+\\(id, name, \\w+\\.NOT_IN_IMAGE, useImage = imageSwitchable\\)',
    'else -> \\w+\\(id, name, \\w+\\.TURNED_OFF\\)',
  ].join('\\s*')), 'Android says the wrong word for an engine, or offers a switch or the image where it would do nothing');
  // A PROVIDER FOLLOWS OPENCODE: where OpenCode does not run, its word and
  // no switch.
  has(rows, /(\w+)\.state != \w+\.RUNS -> \w+\(p\.id, p\.says, \1\.state, provider = true\)/, 'Android offers an API provider on a machine where OpenCode does not run');
  // No container is a machine with no sandbox, or one turned off.
  has(ANDROID, /val sessionsUncontained: Boolean\s*get\(\) = sandboxUnavailable \|\|\s*\(listOfNotNull\(sandboxedWhy\) \+ sandboxedAlso\)\.any \{ it == "off" \|\| it == "platform" \} \|\|\s*\(sandboxed == false && sandboxedWhy == null\)/, 'Android says an engine needs a container on a machine whose sessions are in one');

  // THE SWITCH ONLY FOR WHOEVER MAY CHANGE THE MACHINE, and it sends the
  // whole list turned off with `boxengines`.
  has(ANDROID, /val switchable = on != null && actsOnBox/, 'Android offers the engines switch to somebody who may not change the machine');
  has(ANDROID, /setEnginesOff = \{ line -> run \{ it\.boxEngines\(hostId, engines = line\) \} \},\s*setProvidersOff = \{ line -> run \{ it\.boxEngines\(hostId, providers = line\) \} \},/, 'Android’s engines switch sends something other than the list turned off');
  has(ANDROID, /intent\(\s*"boxengines",\s*buildMap \{\s*if \(engines != null\) put\("engines", engines\)\s*if \(providers != null\) put\("providers", providers\)\s*\},\s*host = host,\s*\)/, 'Android does not send `boxengines` to the machine, or drops a list of none turned off');
  has(ANDROID, /\(if \(on\) off - id else off \+ id\)\.distinct\(\)\.joinToString\(","\)/, 'Android sends part of what is turned off, or not as a comma list');
  // THE IMAGE WITH ENGINES only where this person may switch the image and
  // the machine takes it, keeping the browser where it has one.
  has(ANDROID, new RegExp(`val imageSwitchable = actsOnBox && !pinned && !h\\.sandboxUnavailable &&\\s*\\w+\\(variant\\) != null && \\(h\\.protocol \\?: 0\\) >= ${protocol()}`), 'Android offers the image with engines where it cannot be switched');
  has(ANDROID, /"minimal" -> "engines"\s*"browser" -> "browser-engines"\s*else -> null/, 'Android’s image with engines drops the browser, or is offered for an image that has engines');
  has(ANDROID, /useImage = \{ to -> run \{ it\.sandbox\(hostId, to = to\) \} \},/, 'Android’s “Use the image with engines” does not switch the image');
});

test('Android: what a machine reports of its engines keeps null as unknown', () => {
  // `engines: null` from 25 is not a machine from before engines.
  has(ANDROID, /\.let \{ (\w+) -> if \(health != null && health\.has\("engines"\) && health\.isNull\("engines"\)\) \1\.copy\(engines = null\) else \1 \}/, 'Android reads a machine that cannot tell what it runs as one that runs Claude Code alone');
  // The image's engines and the narrowing: absent and null stay null, so a
  // machine too old to say gets no switch.
  for (const field of ['enginesImage', 'enginesOff', 'apiProvidersOff']) {
    has(ANDROID, new RegExp(`${field} = health\\?\\.optJSONArray\\("${field}"\\)\\?\\.let \\{ arr ->\\s*\\(0 until arr\\.length\\(\\)\\)\\.mapNotNull \\{[^\\n]*\\}\\s*\\},\\n`), `Android reads a missing ${field} as an answer`);
  }
  // The answer to `boxengines` is believed over a health frame that is behind it.
  for (const field of ['enginesOff', 'apiProvidersOff']) {
    has(ANDROID, new RegExp(`${field} = json\\.optJSONArray\\("${field}"\\)\\?\\.let \\{`), `Android does not read ${field} off the machine’s answer`);
    has(ANDROID, new RegExp(`r\\.${field}\\?\\.let \\{ now -> host = host\\?\\.let \\{ it\\.copy\\(${field} = now\\) \\} \\}`), `Android shows ${field} as it was before the machine answered`);
  }
  // A person's own sign-in on a machine has no member and is kept, not dropped.
  has(ANDROID, /if \(\(member\.isBlank\(\) && !owner\.startsWith\("person\."\)\) \|\| engine\.isBlank\(\)\) null/, 'Android drops a person’s own sign-in from what a machine reports');
});

test('Android: New session asks a person’s own session for its engine, says where a machine does not run it, and offers no Start there', () => {
  // ONLY THE PERSON'S OWN, on a machine the fleet already has: a member's
  // session runs on the member's engines.
  has(ANDROID, /val ownSession = chosenMember\.isEmpty\(\) && platform\.isEmpty\(\)/, 'Android asks a member’s session, or a new machine’s, for an engine');
  // UNSAID: only Claude Code, with the sentence.
  assert.ok(ANDROID.includes('"This machine has not said which engines it runs."'), 'Android does not say that the machine has not said which engines it runs');
  has(ANDROID, /val engineChoices = if \(enginesUnsaid\) \{\s*listOf\(ENGINE_DEFAULT\)\s*\}/, 'Android offers another engine where no machine said what it runs');
  has(ANDROID, /if \(enginesUnsaid\) \{\s*Text\(engineName\(ENGINE_DEFAULT\)[^\n]*\n\s*Hint\(\w+\.UNSAID\)/, 'Android does not say why only Claude Code is offered');
  // A MACHINE RUNS ONE for a person only where it says so and speaks 25.
  has(ANDROID, new RegExp(`engine == ENGINE_DEFAULT \\|\\| \\(\\(host\\.protocol \\?: 0\\) >= ${protocol()} && host\\.engines\\.orEmpty\\(\\)\\.contains\\(engine\\)\\)`), 'Android offers a person’s own engine on a machine that does not run it, or would refuse it');
  // "<machine> does not run Codex.", by the engine's name, and then no Start.
  has(ANDROID, /"\$\w+ does not run \$\{engineName\(\w+\)\}\."/, 'Android does not say which machine does not run which engine');
  has(ANDROID, /if \((\w+) == null\) PrimaryButton\(\s*text = "Start",\s*enabled = settings\.configured && (\w+) == null,/, 'Android offers Start on a machine that does not run the engine chosen, or with OpenCode and no model');
  has(ANDROID, /engine == "opencode" && \w+\.isEmpty\(\) -> "OpenCode needs a model\."/, 'Android starts OpenCode with no model');

  // WHAT IS SENT: the fleet's own line for one engine, a model after the
  // fleet's separator, and nothing for Claude Code.
  const sep = encodeEngines([{ engine: 'codex', model: 'model-a' }]).slice('codex'.length, -'model-a'.length);
  has(ANDROID, new RegExp(`if \\(engine == ENGINE_DEFAULT\\) return null\\s*val (\\w+) = model\\.trim\\(\\)\\s*return if \\(\\1\\.isEmpty\\(\\)\\) engine else "\\$engine${lit(sep)}\\$\\1"`), 'Android writes a person’s engine in another shape than the fleet’s line');
  for (const line of ['codex', `codex${sep}model-a`, `opencode${sep}github-copilot/model-a`]) assert.equal(decodeEngines(line).ok, true, `the fleet does not read ${line}`);
  // A model that would be read as a second engine is not sent.
  has(ANDROID, /\w+\.any \{ it == ',' \|\| it == '=' \|\| it\.isWhitespace\(\) \}/, 'Android sends a model that the fleet would read as more than one engine');
  // NEVER BESIDE A MEMBER: your fleet refuses the pair.
  has(ANDROID, /if \(member\.isNullOrBlank\(\) && !engines\.isNullOrBlank\(\)\) put\("engines", engines\)/, 'Android sends a person’s own engines beside a member');
  has(ANDROID, /engines = if \(ownSession\) \w+\(\w+, \w+\) else null,/, 'Android names engines for a session that is not the person’s own');
  has(ANDROID, /member = request\.member,\s*engines = request\.engines,/, 'Android drops the person’s engine on the way to the fleet');
});

test('Android: somebody with no member keeps every engine’s sign-in and key, and signs an engine in for themselves', () => {
  // ALL FOUR ROWS: the two sign-ins and a key for each provider.
  assert.deepEqual(['codex', 'copilot', ...API_KEY_ITEMS], ['codex', 'copilot', 'apikey:openrouter', 'apikey:ai-gateway']);
  has(ANDROID, /fun (\w+)\(noMember: Boolean, engines: List<EngineChoice>, kept: List<String>\): List<String> =\s*if \(noMember\) ENGINE_VAULT_ITEMS else/, 'Android offers somebody with no member only some engines’ rows');
  has(ANDROID, /val (\w+) = member == null && contents != null && contents\?\.custody\?\.member == null/, 'Android does not tell a person with no member from one whose vault has not answered');
  has(ANDROID, /val signsInAs = member\?\.id \?: contents\?\.custody\?\.member \?: if \((\w+)\) "" else null/, 'Android has nobody to sign an engine in as for a person with no member');
  const offered = found(ANDROID, /fun (\w+)\(engines: List<EngineChoice>, kept: List<String>\): List<String> = \w+\(ownNoMember, engines, kept\)/, 'Android’s vault screen does not ask whether the person has a member');
  has(ANDROID, new RegExp(`${offered}\\(whoseEngines, kept\\.items\\.map \\{ it\\.name \\}\\)\\.forEach \\{ name ->`), 'Android’s vault screen does not offer a person with no member every engine');
  // NO MEMBER IS SENT for a person's own: an empty one is not an id.
  has(ANDROID, /if \(member\.isEmpty\(\)\) \{\s*intent\("enginesignin", mapOf\("engine" to engine, "action" to action, "reply" to reply\), host = host, idempotencyKey = id\)\s*\} else \{/, 'Android sends a member with a person’s own sign-in');
  // ONLY ON A MACHINE THAT SPEAKS 25, which takes a sign-in with no member.
  has(ANDROID, new RegExp(`val (\\w+) = if \\(member\\.isEmpty\\(\\)\\) ${protocol()} else EngineSignin\\.PROTOCOL_NEEDED\\s*val \\w+ = EngineSignin\\.places\\(engine, hosts, keys, grants, memberName, \\1\\)`), 'Android offers a person’s own sign-in on a machine too old to take one');
  has(fn(ANDROID, 'fun places(', 'Android does not work out where an engine can be signed in'), /if \(\(host\.protocol \?: 0\) < needs\) \{/, 'Android holds a person’s own sign-in to the member’s protocol');
});
