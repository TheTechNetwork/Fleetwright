// API keys and machines on a box of your own, on the two phones and the
// signing page (docs/api-engines.md): what a person sees, and
// what each client sends.
//
//   node --test test/api-engines-in-apps.test.js
//
// A read of the sources, not a run: the Swift and the Kotlin compile only in
// CI. The signing page is plain JavaScript, so its rules are run, here in a
// VM and in a browser in test/sign-page.test.js. What a build cannot check
// is what this holds:
//
//   1. THE TABLES ARE THE FLEET'S. Which providers there are, what each is
//      called, how a model on one is written and which vault item its key is
//      kept under are written four times: by the fleet (`API_PROVIDERS`), by
//      each phone and by the page. This imports the fleet's and holds the
//      other three to it.
//   2. WHAT IS SENT IS WHAT THE FLEET TAKES. The paid-key switch is one
//      field in a request of its own (`checkBudgetSettings`): it is built
//      here as each phone builds it and handed to the code that reads it.
//   3. NOTHING IS OFFERED THAT IS REFUSED (C-2), and nothing is drawn that
//      nobody sent (C-5): a key's row only for a provider an engine is on,
//      a switch only for a fleet that sent it, no restart on a machine that
//      has none, no network for a machine that is on nobody's network.
//   4. THE THREE SAY IT IN THE SAME WORDS.
//   5. A BOX OF YOUR OWN IS THE ONE SANDBOX PLACE A PHONE DRAWS. A place,
//      an image and a machine there come through the sandbox seam marked
//      `own`, and each phone says them in the same words, none of which says
//      rented, a cloud, a provider or a template. A sandbox row the fleet did
//      not mark `own` is not drawn at all: this release makes machines at no
//      other sandbox place (E2B is parked on its own branch), so a phone
//      cannot tell what one would be.
//
// Identifiers are matched as `\w+` wherever the rule does not depend on one,
// and a control is found by the words beside it and the block it sits in, so
// renaming a function changes nothing here and removing the rule does.
//
// What a vault, a machine and the coordinator do with any of it is their own
// tests' business (test/vault.test.js, test/api-engines*.test.js,
// test/own-*.test.js). That an engine item is kept by `put` under a name
// the vault knows, emptied afterwards and never offered a Test is
// test/engines-in-apps.test.js, which this does not repeat.

import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { iosSources } from './helpers/ios-sources.js';
import { androidSources } from './helpers/android-sources.js';
import { API_PROVIDERS, API_KEY_ITEMS, ENGINES, checkEngines, credentialOf, providerOf } from '../src/fleet/protocol/engines.js';
import { approvalNeeded, checkBudgetSettings } from '../src/fleet/protocol/budgets.js';
import { imageWhere, placeKind } from '../src/fleet/coordinator/core.js';
import { signerRoutes } from '../src/fleet/minter/sign-page.js';

const IOS = iosSources();
const ANDROID = androidSources();
const PAGE = readFileSync(new URL('../src/fleet/minter/sign-page.js', import.meta.url), 'utf8');
const BOTH = /** @type {const} */ ([['iOS', IOS], ['Android', ANDROID]]);

/** `assert.match`, saying which rule went and not the megabytes it went from. @param {string} src @param {RegExp} re @param {string} what */
const has = (src, re, what) => assert.ok(re.test(src), `${what}\n  looked for ${re}`);
/** A string as a regex that matches it and nothing else. @param {string} s */
const lit = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** The captures of the first match, or a failure that says what was being looked for. @param {string} src @param {RegExp} re @param {string} what */
const caught = (src, re, what) => {
  const m = re.exec(src);
  assert.ok(m, `${what}\n  looked for ${re}`);
  return m.slice(1);
};
/** The first capture. @param {string} src @param {RegExp} re @param {string} what */
const found = (src, re, what) => caught(src, re, what)[0];
/** How many times a source holds a string. @param {string} src @param {string} text */
const count = (src, text) => src.split(text).length - 1;
/** The one place a string is. @param {string} src @param {string} text @param {string} name */
const only = (src, text, name) => {
  assert.equal(count(src, text), 1, `${name} has ${JSON.stringify(text)} ${count(src, text)} times, and this reads the one`);
  return src.indexOf(text);
};

const indent = (/** @type {string} */ line) => /^ */.exec(line)?.[0].length ?? 0;
const isComment = (/** @type {string} */ line) => /^\s*(?:\/\/|\/\*|\*)/.test(line);

/**
 * The lines that open the blocks a place sits inside, innermost first, read
 * off the indentation. The place's own line is first when it opens one.
 * @param {string} src @param {number} at
 */
function headers(src, at) {
  const lineStart = src.lastIndexOf('\n', at - 1) + 1;
  const before = src.slice(0, lineStart).split('\n');
  let depth = indent(src.slice(lineStart));
  /** @type {string[]} */
  const chain = [];
  for (let i = before.length - 2; i >= 0 && depth > 0; i -= 1) {
    const line = before[i];
    if (!line.trim() || isComment(line) || indent(line) >= depth) continue;
    depth = indent(line);
    chain.push(line.trim());
  }
  return chain;
}

/**
 * Whether a place is drawn only where a condition holds: one of the blocks
 * it sits in asks it, or it sits in a view of its type's own that is drawn
 * only from such a block, or on a line that asks it first.
 * @param {string} src @param {number} at @param {RegExp} gate
 */
function gated(src, at, gate) {
  const chain = headers(src, at);
  if (chain.some((h) => gate.test(h))) return true;
  const own = chain.map((h) => /\bvar (\w+): some View \{/.exec(h)?.[1]).find(Boolean);
  if (!own) return false;
  // Every use of that view inside the type it belongs to.
  const type = src.lastIndexOf(`\n${chain[chain.length - 1]}`, at) + 1;
  const end = src.indexOf('\n}\n', type);
  const uses = [...src.slice(type, end).matchAll(new RegExp(`(?<![.\\w])${own}\\b(?!:)`, 'g'))].map((m) => type + /** @type {number} */ (m.index));
  return uses.length > 0 && uses.every((use) => {
    const line = src.slice(src.lastIndexOf('\n', use - 1) + 1, use).trim();
    return gate.test(line) || headers(src, use).some((h) => gate.test(h));
  });
}

/**
 * A block's text: from the line a place is on to the line that closes it,
 * which is the next line indented no deeper that starts with a bracket.
 * @param {string} src @param {number} at
 */
function block(src, at) {
  const lineStart = src.lastIndexOf('\n', at - 1) + 1;
  const lines = src.slice(lineStart).split('\n');
  const depth = indent(lines[0]);
  const out = [lines[0]];
  for (const line of lines.slice(1)) {
    out.push(line);
    // A line that closes one bracket and opens another, as the end of a
    // parameter list does, is not the end.
    if (line.trim() && indent(line) <= depth && /^[})\]]/.test(line.trim()) && !/[{(]$/.test(line.trim())) break;
  }
  return out.filter((line) => !isComment(line)).join('\n');
}

/** A sentence with whatever a phone or the page puts into it marked the same way. @param {string} s */
const plain = (s) => s.replace(/\\\(\w+(?:\.\w+)?\)/g, '{}').replace(/\$\{\w+(?:\.\w+)?\}/g, '{}').replace(/\$\w+/g, '{}');
/** Every sentence in a piece of source: a string literal with a space in it. @param {string} src */
const sentences = (src) => [...src.matchAll(/"((?:[^"\\\n]|\\.)*)"/g)].map((m) => m[1]).filter((s) => s.includes(' ')).map(plain);

/** A sentence with `{}` where something is put into it, as a pattern for it written in Swift or in Kotlin. @param {string} s */
const written = (s) => lit(s).replace(/\\\{\\\}/g, () => '(?:\\\\\\(\\w+\\)|\\$\\{\\w+\\}|\\$\\w+)');

const SANDBOX_ANCHOR = 'The time is added to when it would have ended.';
/**
 * The one place each phone keeps its words about a machine on a box of its
 * own, found by a sentence that is in it.
 * @param {string} name @param {string} src
 */
const sandboxWords = (name, src) => block(src, src.lastIndexOf(name === 'iOS' ? '\nenum ' : '\nobject ', only(src, `"${SANDBOX_ANCHOR}"`, name)) + 1);

/**
 * What a phone calls one of those sentences, found by the sentence, so a
 * test can ask where it is drawn without knowing its name.
 * @param {string} name @param {string} src @param {string} sentence
 */
const named = (name, src, sentence) => found(
  sandboxWords(name, src),
  name === 'iOS'
    ? new RegExp(`static (?:let|func) (\\w+)(?: = |\\([^)\\n]*\\) -> String \\{\\s*)"${written(sentence)}"`)
    : new RegExp(`(?:const val|fun) (\\w+)(?: = |\\([^)\\n]*\\): String =\\s*)"${written(sentence)}"`),
  `${name} lost: ${sentence}`,
);

/**
 * How many places a phone draws one of those words, by the name `named`
 * found for it. Counted with the name of the place they are kept in, since
 * another screen's words may have one of the same name.
 * @param {string} name @param {string} src @param {string} word
 */
const uses = (name, src, word) => {
  const kept = found(sandboxWords(name, src), name === 'iOS' ? /^enum (\w+) \{/ : /^object (\w+) \{/, `this did not find what ${name} keeps its words about a sandbox place in`);
  return (src.match(new RegExp(`\\b${kept}\\.${word}\\b`, 'g')) ?? []).length;
};

/**
 * How each phone knows a row is on a box of the person's own, found from
 * where `own` is read off the wire and never by a name: on iOS the answer is
 * decoded into a property by the field's name, on Android a reader fills one
 * by hand. `sandbox` is what a row asks to know it is a sandbox place at
 * all, `kept` is where `own` is kept, and `flags` is what each of the three
 * rows (a place, an image, a machine) asks of itself: a sandbox place AND
 * `own` true, which is the only thing that makes it so.
 * @param {string} name @param {string} src
 */
function ownFlag(name, src) {
  const ios = name === 'iOS';
  const sandbox = found(src, ios ? /var (\w+): Bool \{ kind == "sandbox" \}/ : /val (\w+): Boolean get\(\) = kind == "sandbox"/, `${name} does not know a sandbox place by the fleet’s word for it`);
  const kept = ios ? ['own'] : [...new Set([...src.matchAll(/\b(\w+) = (?:\w+\(\w+, "own"\)|if \(\w+\.has\("own"\) && !\w+\.isNull\("own"\)\) \w+\.optBoolean\("own"\) else null),/g)].map((m) => m[1]))];
  assert.equal(kept.length, 1, `${name} does not read \`own\` off a place, an image and a machine into one property`);
  const rule = ios ? `var (\\w+): Bool \\{ ${sandbox} && ${kept[0]} == true \\}` : `val (\\w+): Boolean get\\(\\) = ${sandbox} && ${kept[0]} == true`;
  const flags = [...src.matchAll(new RegExp(rule, 'g'))].map((m) => m[1]);
  assert.ok(flags.length > 0, `${name} never asks whether a sandbox place is a box of the person’s own\n  looked for ${rule}`);
  return { sandbox, kept: kept[0], flags };
}

/**
 * What a row on Hypervisors asks to know its place is a box of the person's
 * own: what the fleet's row for the place says (`ownFlag`), and nothing the
 * phone worked out.
 * @param {string} name @param {string} src @param {string} own
 */
const ownRow = (name, src, own) => found(
  src,
  name === 'iOS' ? new RegExp(`var (\\w+): Bool \\{ fleet\\?\\.${own} == true \\}`) : new RegExp(`val (\\w+): Boolean get\\(\\) = fleet\\?\\.${own} == true`),
  `${name}’s Hypervisors page does not know a box of your own`,
);

/**
 * The page of a container on a box of the person's own, in its two parts:
 * what it is, and what can be done to it.
 * @param {string} name @param {string} s
 */
function ownPage(name, s) {
  if (name === 'iOS') {
    // By where the page chooses between it and a machine on a hypervisor.
    const [facts, work] = caught(s, /if (?:\w+)\.\w+ \{\s*(\w+)\(\w+\)\s*(\w+)\(\w+\)\s*\} else \{\s*facts\(\w+\)\s*traffic\(\w+\)\s*reach\(\w+\)\s*work\(\w+\)\s*\}/, 'iOS draws a container on a box of your own as a machine on your hypervisor');
    return { facts: block(s, s.indexOf(`private func ${facts}(`)), work: block(s, s.indexOf(`private func ${work}(`)) };
  }
  // The branch of the page it gets, which opens by saying where it is, cut
  // where what can be done to it begins.
  const at = s.search(/\n\s*\w+\.\w+ -> \{\n\s*SectionHead\("This machine"\)\n[^\n]*\n\s*Fact\("On", \w+\.\w+\)/);
  assert.ok(at > 0, 'Android draws a container on a box of your own as a machine on your hypervisor');
  const whole = block(s, at + 1);
  const cut = whole.indexOf('SectionHead("Work it")');
  assert.ok(cut > 0, 'Android’s container on a box of your own has nothing that can be done to it');
  return { facts: whole.slice(0, cut), work: whole.slice(cut) };
}

/** The signing page's own helpers, as it serves them, run and not read. */
async function pageHelpers() {
  const page = await signerRoutes({ method: 'GET', path: '/' }, /** @type {any} */ ({ fleetOrigin: 'https://fleet.test', clientId: 'Iv23liTEST' }));
  const ctx = vm.createContext({ crypto: globalThis.crypto, TextEncoder, TextDecoder, btoa, atob });
  vm.runInContext(String(page?.body).split('<script>')[1].split('</script>')[0], ctx);
  return /** @type {any} */ (ctx).SIGNER;
}
/** Arrays and objects made in the page's VM, as this realm's own, so they compare. @param {unknown} v */
const here = (v) => JSON.parse(JSON.stringify(v));

const PROVIDERS = Object.entries(API_PROVIDERS).map(([id, p]) => ({ id, says: p.says, prefix: p.opencode, item: p.item }));
const KEY = 'e2b_0123456789abcdef0123';

// ---------------------------------------------------------------------------
// An engine on an API key
// ---------------------------------------------------------------------------

test('the providers, their names, how a model on one is written and where its key is kept are the fleet’s own table, on both phones and the page', async () => {
  // One row a provider on each phone: its id, what it is called, the prefix
  // of a model on it and its vault item, in the fleet's order.
  const row = (/** @type {{ id: string, says: string, prefix: string, item: string }} */ p, /** @type {string} */ sep) =>
    `\\(\\w+${sep}"${lit(p.id)}", \\w+${sep}"${lit(p.says)}", \\w+${sep}"${lit(p.prefix)}", \\w+${sep}"${lit(p.item)}"\\)`;
  for (const [name, src, sep] of /** @type {const} */ ([['iOS', IOS, ': '], ['Android', ANDROID, ' = ']])) {
    has(src, new RegExp(PROVIDERS.map((p) => `\\w+${row(p, sep)},\\s*`).join('')), `${name} does not hold the fleet’s API providers, each as the fleet has it and in its order`);
    const rows = src.match(new RegExp(`\\w+\\(\\w+${sep}"[\\w-]+", \\w+${sep}"[^"\\n]+", \\w+${sep}"\\w+", \\w+${sep}"apikey:[\\w-]+"\\)`, 'g')) ?? [];
    assert.equal(rows.length, PROVIDERS.length, `${name} offers ${rows.length} API providers and the fleet has ${PROVIDERS.length}`);
  }
  const S = await pageHelpers();
  assert.deepEqual(here(S.API_PROVIDERS), PROVIDERS, 'the signing page holds another table of API providers');
  // And the page's list of what an engine runs on is the vault's.
  assert.deepEqual(here(S.ENGINE_ITEMS), [ENGINES.codex.credential, ENGINES.opencode.credential, ...API_KEY_ITEMS]);
});

test('which item an engine runs on is the fleet’s rule: the key of the provider its model names, and otherwise the engine’s own sign-in', async () => {
  // THE RULE, read off the fleet: a provider only for OpenCode, by what its
  // model starts with, whatever comes after the first slash.
  const choices = [
    { engine: 'codex' },
    { engine: 'codex', model: 'openrouter/gpt-5' },
    { engine: 'opencode', model: 'github-copilot/gpt-5' },
    ...PROVIDERS.flatMap((p) => [{ engine: 'opencode', model: `${p.prefix}/m0del` }, { engine: 'opencode', model: `${p.prefix}/vendor/m0del` }]),
    { engine: 'opencode', model: 'elsewhere/m0del' },
    { engine: 'opencode' },
  ];
  const S = await pageHelpers();
  for (const choice of choices) {
    assert.equal(S.engineItemOf(choice), credentialOf(choice), `the signing page keeps ${JSON.stringify(choice)} on another item than the fleet hands it`);
  }
  // SO A KEY'S ROW IS OFFERED FOR THE PROVIDER AN ENGINE IS ON, and no
  // other; a Copilot row is not offered for an OpenCode that runs on a key;
  // and a kept key can be forgotten whatever the member runs on now.
  const offered = (/** @type {unknown[]} */ engines, /** @type {string[]} */ kept) => here(S.engineItems(engines, kept));
  for (const p of PROVIDERS) {
    assert.deepEqual(offered([{ engine: 'claude-code' }, { engine: 'opencode', model: `${p.prefix}/vendor/m0del` }], []), [p.item]);
    assert.deepEqual(offered([{ engine: 'claude-code' }], [p.item]), [p.item], 'a kept key has no row to forget it from');
  }
  assert.deepEqual(offered([{ engine: 'opencode', model: 'github-copilot/gpt-5' }], []), [ENGINES.opencode.credential], 'a key’s row is offered to a member with no engine on that provider');
  assert.deepEqual(offered([{ engine: 'codex' }, { engine: 'claude-code' }], ['claude']), [ENGINES.codex.credential]);
  // The page reads each engine with its model, which is what says the provider.
  has(PAGE, /\{ engine: (\w+)\.engine, model: typeof \1\.model === 'string' \? \1\.model : '' \}/, 'the signing page reads a member’s engines without their models, so it cannot tell which provider one is on');

  // THE PHONES, the same rule read as text: OpenCode only, the model up to
  // its first slash, matched against a provider's prefix.
  const iosProvider = found(IOS, /func (\w+)\(of \w+: \w+\) -> \w+\? \{\s*guard (?:\w+)\.engine == "opencode", let (?:\w+) = \w+\.model else \{ return nil \}\s*let (?:\w+) = \w+\.components\(separatedBy: "\/"\)\.first \?\? ""\s*return \w+\.first \{ \$0\.\w+ == \w+ \}\s*\}/, 'iOS does not find an engine’s provider by what its model starts with, for OpenCode alone');
  const androidProvider = found(ANDROID, /fun (\w+)\(\w+: \w+\): \w+\? \{\s*if \(\w+\.engine != "opencode"\) return null\s*val (?:\w+) = \w+\.model \?: return null\s*val (?:\w+) = \w+\.substringBefore\("\/"\)\s*return \w+\.firstOrNull \{ it\.\w+ == \w+ \}\s*\}/, 'Android does not find an engine’s provider by what its model starts with, for OpenCode alone');
  // The item: the provider's, and the engine's own sign-in when it has none.
  const iosItem = found(IOS, new RegExp(`func (\\w+)\\(for (\\w+): \\w+\\) -> String\\? \\{\\s*${iosProvider}\\(of: \\2\\)\\?\\.\\w+ \\?\\? \\w+\\(\\2\\.engine\\)\\s*\\}`), 'iOS does not keep an engine on its provider’s key, or forgets the engine’s own sign-in');
  const androidItem = found(ANDROID, new RegExp(`fun (\\w+)\\((\\w+): \\w+\\): String\\? = ${androidProvider}\\(\\2\\)\\?\\.\\w+ \\?: \\w+\\(\\2\\.engine\\)\\n`), 'Android does not keep an engine on its provider’s key, or forgets the engine’s own sign-in');
  // And that is what decides which rows a vault's screen offers.
  has(IOS, new RegExp(`kept\\.contains\\((\\w+)\\) \\|\\| engines\\.contains \\{ ${iosItem}\\(for: \\$0\\) == \\1 \\}`), 'iOS offers a key’s row by some other rule than which item an engine runs on');
  has(ANDROID, new RegExp(`(\\w+) in kept \\|\\| engines\\.any \\{ ${androidItem}\\(it\\) == \\1 \\}`), 'Android offers a key’s row by some other rule than which item an engine runs on');
  // The fleet's own rule, so this test reads what it is checking against.
  assert.equal(providerOf({ engine: 'opencode', model: 'openrouter/a/b' }), 'openrouter');
  assert.equal(providerOf({ engine: 'codex', model: 'openrouter/a' }), null);
});

test('a key’s row is named for its provider, pasted into a field that hides it, with who bills it said under the field, the same on all three', async () => {
  const S = await pageHelpers();
  // THE ROW'S TITLE: the provider, then "API key".
  has(IOS, /if let (\w+) = \w+\(item: name\) \{ return "\\\(\1\.\w+\) API key" \}/, 'iOS does not name a key’s row for its provider');
  has(ANDROID, /(\w+\(name\)) != null -> "\$\{\1\?\.\w+\} API key"/, 'Android does not name a key’s row for its provider');
  for (const p of PROVIDERS) assert.equal(S.itemLabel(p.item), `${p.says} API key`);

  // THE LINE UNDER THE FIELD: one sentence, the same on all three, naming
  // the provider as where its limit is set.
  const iosLine = caught(IOS, /func (\w+)\(_ \w+: \w+\) -> String \{\s*"(Billed by the token\.[^"\n]+)"\s*\}/, 'iOS has no line saying who bills an API key');
  const androidLine = caught(ANDROID, /fun (\w+)\(\w+: \w+\): String =\s*"(Billed by the token\.[^"\n]+)"/, 'Android has no line saying who bills an API key');
  assert.equal(plain(androidLine[1]), plain(iosLine[1]), 'the phones say who bills an API key differently');
  for (const p of PROVIDERS) assert.equal(S.apiKeyBillingLine(p.says), plain(iosLine[1]).replace('{}', p.says), 'the signing page says who bills an API key differently');
  for (const words of [/\bbudget\b/, /\bset at \{\}/]) assert.match(plain(iosLine[1]), words, 'the line no longer says where a key’s limit is set, or that no budget counts it');

  // PASTED INTO A FIELD THAT HIDES IT, with that line straight under it, in
  // the branch a provider's key has.
  has(IOS, new RegExp(`\\} else if let (\\w+) = \\w+\\(item: name\\) \\{[\\s\\S]{0,260}?SecureField\\("\\\\\\(\\1\\.\\w+\\) API key", text: \\$\\w+\\)[\\s\\S]{0,160}?Text\\(${iosLine[0]}\\(\\1\\)\\)`), 'iOS shows an API key as it is typed, or does not say who bills it under the field');
  has(ANDROID, new RegExp(`\\} else if \\((\\w+) != null\\) \\{[\\s\\S]{0,400}?label = \\{ Text\\("\\$\\{\\1\\.\\w+\\} API key"\\) \\},\\s*singleLine = true,\\s*visualTransformation = PasswordVisualTransformation\\(\\),[\\s\\S]{0,220}?Hint\\(${androidLine[0]}\\(\\1\\)\\)`), 'Android shows an API key as it is typed, or does not say who bills it under the field');
  has(PAGE, /var value = (\w+) \? field\('The ' \+ \1\.says \+ ' API key', 'password'\) : /, 'the signing page shows an API key as it is typed');
  has(PAGE, /form\.appendChild\(value\);\s*(?:\/\/[^\n]*\n\s*)*if \((\w+)\) form\.appendChild\(el\('p', 'lede', S\.apiKeyBillingLine\(\1\.says\)\)\);/, 'the signing page does not say who bills an API key under its field');

  // NO TEST, as for the two sign-ins: the vault does not try a key, so
  // neither phone lists one among what it can ask a service about.
  const iosTestable = found(IOS, /static func isTestable\(_ name: String\) -> Bool \{\s*\[([^\]\n]*)\]\.contains\(name\)/, 'iOS no longer says which kept items can be tested');
  const androidTestable = found(ANDROID, /fun isTestable\(name: String\): Boolean = name in setOf\(([^)\n]*)\)/, 'Android no longer says which kept items can be tested');
  for (const [name, list] of [['iOS', iosTestable], ['Android', androidTestable]]) {
    for (const item of [...API_KEY_ITEMS, 'sandbox:e2b']) assert.ok(!list.includes(`"${item}"`), `${name} offers Test for ${item}, which the vault does not try`);
  }
});

test('the OpenCode model field says the three ways a model is written and what each runs on, the same on both phones, and each is one the fleet takes', () => {
  const ios = caught(IOS, /let (\w+) = "(OpenCode needs a model\. [^"\n]+)"/, 'iOS has no line under OpenCode’s model');
  const android = caught(ANDROID, /const val (\w+) = "(OpenCode needs a model\. [^"\n]+)"/, 'Android has no line under OpenCode’s model');
  assert.equal(android[1], ios[1], 'the phones say how an OpenCode model is written differently');
  // Every form the fleet takes is named, and nothing it would refuse.
  const forms = ios[1].match(/[\w-]+\/<model>/g) ?? [];
  assert.deepEqual([...forms].sort(), ['github-copilot/<model>', ...PROVIDERS.map((p) => `${p.prefix}/<model>`)].sort(), 'the line names other ways to write a model than the fleet takes');
  for (const form of forms) {
    const checked = checkEngines([{ engine: 'opencode', model: form.replace('<model>', 'm0del') }]);
    assert.equal(checked.ok, true, `the line offers ${form}, which the fleet refuses`);
  }
  // And what each runs on: the member's Copilot token, or a key billed by the token.
  assert.match(ios[1], /github-copilot\/<model>, it runs on the member’s Copilot token\./);
  assert.match(ios[1], /it runs on an API key and is billed by the token\./);
  // Drawn under OpenCode's model field, and under no other engine's.
  has(IOS, new RegExp(`if \\w+ == "opencode" \\{\\s*Text\\(${ios[0]}\\)`), 'iOS does not say how an OpenCode model is written under its field');
  has(ANDROID, new RegExp(`if \\(\\w+\\.engine == "opencode"\\) Hint\\(${android[0]}\\)`), 'Android does not say how an OpenCode model is written under its field');
  // THE PHONE CHECKS ONLY THAT THERE IS ONE. Which prefix it has is the
  // fleet's to refuse, in its own sentence, so a provider added to the
  // fleet's table needs no new build to be typed.
  for (const [name, src] of BOTH) {
    for (const p of PROVIDERS) assert.ok(!new RegExp(`hasPrefix\\("${p.prefix}|startsWith\\("${p.prefix}`).test(src), `${name} decides for itself which model prefixes are allowed`);
  }
  const refused = checkEngines([{ engine: 'opencode', model: 'elsewhere/m0del' }]);
  assert.equal(refused.ok, false);
  assert.ok(!refused.ok && PROVIDERS.every((p) => refused.text.includes(`${p.prefix}/<model>`)), 'the fleet no longer says which prefixes it takes when it refuses one; the phones rely on that sentence');
});

test('a machine’s page says the API providers its operator turned on, by the fleet’s names, and draws nothing when it names none', () => {
  // The names are the table's (the first test); one this build never met is
  // shown as the fleet sent it (C-5).
  const iosName = found(IOS, /func (\w+)\(_ (\w+): String\) -> String \{\s*\w+\.first \{ \$0\.\w+ == \2 \}\?\.\w+ \?\? \2\s*\}/, 'iOS makes up a name for a provider it never met');
  const androidName = found(ANDROID, /fun (\w+)\((\w+): String\): String = \w+\.firstOrNull \{ it\.\w+ == \2 \}\?\.\w+ \?: \2\n/, 'Android makes up a name for a provider it never met');
  // The line, and no line at all for a machine that names none.
  const iosLine = found(IOS, new RegExp(`func (\\w+)\\(_ \\w+: \\[String\\]\\?\\) -> String\\? \\{[\\s\\S]{0,120}?guard !(\\w+)\\.isEmpty else \\{ return nil \\}\\s*return "API keys turned on for: " \\+ \\2\\.map\\(${iosName}\\)\\.joined\\(separator: ", "\\)`), 'iOS says a machine’s API providers by other names, or says something for a machine with none');
  const androidLine = found(ANDROID, new RegExp(`fun (\\w+)\\(\\w+: List<String>\\?\\): String\\? \\{[\\s\\S]{0,120}?if \\((\\w+)\\.isEmpty\\(\\)\\) return null\\s*return "API keys turned on for: " \\+ \\2\\.joinToString\\(", "\\) \\{ ${androidName}\\(it\\) \\}`), 'Android says a machine’s API providers by other names, or says something for a machine with none');
  // Read off the machine's own report, and drawn on its page.
  has(IOS, /var apiProviders: \[String\]\? = nil\n/, 'iOS does not read a machine’s API providers');
  has(ANDROID, /apiProviders = health\?\.optJSONArray\("apiProviders"\)\?\.let \{/, 'Android does not read a machine’s API providers off its report');
  has(IOS, new RegExp(`if let (\\w+) = ${iosLine}\\(health\\?\\.apiProviders\\) \\{\\s*Text\\(\\1\\)`), 'iOS never draws a machine’s API providers');
  has(ANDROID, new RegExp(`${androidLine}\\(h\\?\\.apiProviders\\)\\?\\.let \\{ Hint\\(it\\) \\}`), 'Android never draws a machine’s API providers');
});

// ---------------------------------------------------------------------------
// Asking before a session on a paid key
// ---------------------------------------------------------------------------

// What each phone keeps the fleet's `paidApi` in, found from where it is read
// off the wire: on iOS the property the answer is decoded into by its name,
// which nothing may default; on Android the one a reader fills by hand, which
// answers null for a field that is not there.
has(IOS, /var paidApi: Bool\? = nil\n/, 'iOS reads a switch the fleet did not send as something');
const PAID = /** @type {const} */ ({
  iOS: 'paidApi',
  Android: found(ANDROID, /\b(\w+) = \w+\(\w+, "paidApi"\),/, 'Android does not read the paid-key switch off the setting'),
});

test('the paid-key switch is drawn only for a fleet that sent it, never from a default of the phone’s (C-5)', () => {
  const label = /(?:let|const val) (\w+) = "Ask before a session on a paid API key"\n/;
  const line = /(?:let|const val) (\w+) = "A key is billed by the token and no budget here counts it, so this is on until an admin turns it off\."\n/;
  for (const [name, src] of BOTH) {
    const ios = name === 'iOS';
    // THE DRAFT IS WHATEVER THE FLEET SENT, nothing included: it starts as
    // nothing, and no line of the app turns nothing into on or off.
    const draft = found(src, new RegExp(`\\n\\s*(\\w+) = \\w+\\.${PAID[name]}\\n`), `${name} does not take the paid-key switch from the fleet’s answer`);
    has(src, ios ? new RegExp(`@State private var ${draft}: Bool\\?\\n`) : new RegExp(`var ${draft} by remember \\{ mutableStateOf<Boolean\\?>\\(null\\) \\}`), `${name} starts the paid-key switch at a value nobody sent`);
    assert.ok(!new RegExp(`\\b${draft} \\?[?:] (?:true|false)\\b`).test(src), `${name} reads a switch the fleet did not send as on or off`);
    // THE BLOCK THAT ASKS WHETHER IT WAS SENT. In it the switch has a name
    // of its own: on iOS the unwrapped draft, on Android a copy of it.
    const [sent, gate] = ios
      ? [found(src, new RegExp(`if let (\\w+) = ${draft} \\{\\n`), 'iOS does not ask whether the fleet sent the switch before drawing it'), new RegExp(`^if let \\w+ = ${draft} \\{$`)]
      : (() => {
        const copy = found(src, new RegExp(`val (\\w+) = ${draft}\\n\\s*if \\(\\1 != null\\) \\{`), 'Android does not ask whether the fleet sent the switch before drawing it');
        return [copy, new RegExp(`^if \\(${copy} != null\\) \\{$`)];
      })();
    // The label is drawn twice, as a switch and as a word, and both times
    // inside that block.
    const said = found(src, label, `${name} has no label for the paid-key switch`);
    const uses = [...src.matchAll(new RegExp(`\\(${said}[,)]`, 'g'))].map((m) => /** @type {number} */ (m.index));
    assert.equal(uses.length, 2, `${name} draws the paid-key switch’s label ${uses.length} times; this reads a switch and a word`);
    for (const at of uses) assert.ok(headers(src, at).some((h) => gate.test(h)), `${name} draws the paid-key switch for a fleet that did not send one`);
    // The switch shows what was sent, and somebody who is not an admin reads
    // the same thing as a word.
    has(src, ios ? new RegExp(`Toggle\\(${said}, isOn: Binding\\(get: \\{ ${sent} \\}, set: \\{ ${draft} = \\$0 \\}\\)\\)`) : new RegExp(`\\.toggleable\\(value = ${sent}, enabled = !busy, role = Role\\.Switch, onValueChange = \\{ ${draft} = it \\}\\)`), `${name}’s paid-key switch shows something other than what the fleet sent, or changes something other than the draft`);
    has(src, ios ? new RegExp(`Text\\(${sent} \\? "On" : "Off"\\)`) : new RegExp(`Text\\(if \\(${sent}\\) "On" else "Off",`), `${name} shows somebody who is not an admin nothing about the paid-key switch`);
    // And the one line under it is in the same block.
    const why = found(src, line, `${name} lost the line under the paid-key switch`);
    const drawn = [...src.matchAll(new RegExp(`(?:Text|Hint)\\(${why}\\)`, 'g'))].map((m) => /** @type {number} */ (m.index));
    assert.equal(drawn.length, 1, `${name} does not draw the line under the paid-key switch once`);
    assert.ok(headers(src, drawn[0]).some((h) => gate.test(h)), `${name} explains a switch it did not draw`);
  }
  // Android reads the field by hand: absent is null, and never false.
  const flag = found(ANDROID, new RegExp(`\\b${PAID.Android} = (\\w+)\\(\\w+, "paidApi"\\),`), 'Android does not read the paid-key switch off the setting');
  has(ANDROID, new RegExp(`fun ${flag}\\(\\w+: JSONObject\\?, (\\w+): String\\): Boolean\\? =\\s*if \\(\\w+ != null && \\w+\\.has\\(\\1\\) && !\\w+\\.isNull\\(\\1\\)\\) \\w+\\.optBoolean\\(\\1\\) else null`), 'Android reads a switch the fleet did not send as off');
});

test('Save sends the paid-key switch alone in its own request, only when the fleet sent it and the draft moved it', () => {
  // THE BODY, one field, to the setting's route.
  const iosSend = found(IOS, /func (\w+)\(_ (\w+): Bool\) async throws -> \w+ \{\s*let (?:\w+): \[String: Any\] = \["paidApi": \2\]\s*return [^\n]*send\("PUT", "\/api\/budgets\/settings", body: \w+\)/, 'iOS does not send the paid-key switch as `{ paidApi }`');
  const androidSend = found(ANDROID, /fun (\w+)\((\w+): Boolean\)[^\n]*\{\s*runCatching \{\s*val (?:\w+) = JSONObject\(\)\.put\("paidApi", \2\)\s*\w+\(send\("PUT", "\/api\/budgets\/settings", \w+\)\)/, 'Android does not send the paid-key switch as `{ paidApi }`');
  // The fleet takes exactly that, and keeps everything it was not sent.
  const was = { budgets: 'ask', dangerous: true, paidApi: true, workTypes: ['deploy'] };
  assert.deepEqual(checkBudgetSettings({ paidApi: false }, was), { ok: true, budgets: 'ask', dangerous: true, paidApi: false, workTypes: ['deploy'] }, 'the fleet no longer takes `{ paidApi }` alone and keeps the rest');

  // WHEN: after the three were taken, the fleet's answer carried a setting,
  // there is a draft of the switch at all, and it differs from the fleet's.
  const iosDraft = found(IOS, new RegExp(`\\n\\s*(\\w+) = \\w+\\.${PAID.iOS}\\n`), 'iOS has no draft of the paid-key switch');
  has(IOS, new RegExp(`if (\\w+)\\.ok == true, let (\\w+) = \\1\\.settings, let (\\w+) = ${iosDraft}, \\3 != \\2\\.${PAID.iOS} \\{[\\s\\S]{0,120}?\\1 = try await [^\\n]*\\.${iosSend}\\(\\3\\)`), 'iOS sends the paid-key switch to a fleet that never sent one, or when nothing about it changed');
  const androidDraft = found(ANDROID, new RegExp(`\\n\\s*(\\w+) = \\w+\\.${PAID.Android}\\n`), 'Android has no draft of the paid-key switch');
  has(ANDROID, new RegExp(`val (\\w+) = ${androidDraft}\\n\\s*if \\(\\w+\\?\\.ok == true && (\\w+) != null && \\1 != null && \\1 != \\2\\.${PAID.Android}\\) \\{[\\s\\S]{0,120}?\\.${androidSend}\\(\\1\\)`), 'Android sends the paid-key switch to a fleet that never sent one, or when nothing about it changed');
  // And a draft that moved only the switch still counts as something to save.
  has(IOS, new RegExp(`\\|\\| ${iosDraft} != \\w+\\?\\.${PAID.iOS}\\n`), 'iOS does not offer Save when only the paid-key switch changed');
  has(ANDROID, new RegExp(`\\|\\| ${androidDraft} != \\w+\\.${PAID.Android}\\)\\n`), 'Android does not offer Save when only the paid-key switch changed');
});

test('a start that waits because of a paid key says the fleet’s sentence, and neither phone has words of its own for that reason', () => {
  // The fleet's reason, so this reads what the phones are sent: on unless
  // somebody turned it off, a kind and a sentence.
  const need = approvalNeeded({ settings: { budgets: 'off', dangerous: false, workTypes: [] }, member: { id: 'debbie', name: 'Debbie' }, spend: null, start: { dangerous: false, paid: true } });
  assert.ok('reasons' in need && need.reasons.length === 1 && need.reasons[0].kind === 'paid-api' && need.reasons[0].text.includes('API key'), 'the fleet no longer asks about a paid key by default; this test reads its reason');
  // Drawn by its sentence, as every reason is (test/budgets-in-apps.test.js):
  // a phone that named the kinds would show this one as nothing.
  for (const [name, src] of BOTH) assert.ok(!src.includes('"paid-api"'), `${name} has words of its own for a paid-key reason, where the fleet’s sentence is the reason`);
});

// ---------------------------------------------------------------------------
// A machine on a box of your own (docs/api-engines.md, "A machine on a box
// of your own")
// ---------------------------------------------------------------------------

// The sentences, as asked for. `{}` is the box's name, which is the row's
// `provider`; with none sent it is "one of your machines", and the one
// sentence that would put an apostrophe on that starts another way.
const OWN_SAID = [
  'One of your machines',
  'On one of your machines',
  'one of your machines',
  'A container on {}, one of your own machines. It ends when its time runs out, with everything on it.',
  'A container on {}, one of your own machines.',
  'A network, a lab, a restart, a resize and a console need a hypervisor.',
  'The time is added to when it would have ended.',
  'On {}: more time and end',
  '{}’s operator turned this on, on that machine, and turns it off there.',
  'Its operator turned this on, on that machine, and turns it off there.',
];
// More time there is added to the end it had, and each choice says how much.
const OWN_TIMES = /** @type {const} */ ([[30, '30 more minutes'], [60, '1 more hour'], [120, '2 more hours']]);
// How a provider's machine counted its time, which is not how a box does.
const FROM_NOW = ['30 minutes from now', '1 hour from now', '2 hours from now'];

test('what is said of a machine on a box of your own is the same on both phones, sentence for sentence, and none of it says rented, a cloud, a provider or a template', () => {
  // Every sentence in the one place each phone keeps them, compared as a
  // set: what is put into a sentence is written differently in Swift and in
  // Kotlin, and marked the same here. Exactly the sentences asked for, so a
  // sentence nobody asked for cannot sit in that place unread.
  const said = (/** @type {string} */ name, /** @type {string} */ src) => [...new Set(sentences(sandboxWords(name, src)))].sort();
  for (const [name, src] of BOTH) {
    assert.deepEqual(said(name, src), [...OWN_SAID].sort(), `${name} says something other than what is asked of a machine on a box of your own`);
    for (const [, mine] of OWN_TIMES) assert.ok(src.includes(`"${mine}"`), `${name} lost: ${mine}`);
  }
  // None of them borrows a word that is true of a provider's rented machine
  // and false of a box you enrolled.
  for (const words of [...OWN_SAID, ...OWN_TIMES.map(([, mine]) => mine)]) {
    assert.ok(!/rented|cloud|sandbox|provider|template|can read/i.test(words), `“${words}” says of a box of your own what was true of a provider’s`);
  }
});

test('a place, an image and a machine are on a box of your own only when the fleet said `own: true`, and a sandbox one that does not say so is not drawn at all', () => {
  for (const [name, src] of BOTH) {
    const ios = name === 'iOS';
    const { sandbox, kept, flags } = ownFlag(name, src);
    // All three rows ask it, each of itself: the place, the image, the machine.
    assert.equal(flags.length, 3, `${name} asks whether a row is on a box of your own of ${flags.length} kinds of row; a place, an image and a machine each need it`);
    if (ios) {
      // Decoded by the field's name, and nothing when the field is not there.
      assert.equal(count(src, `var ${kept}: Bool? = nil\n`), 3, 'iOS reads an `own` nobody sent as something');
    } else {
      // Read by hand in three places, each answering null for a field that
      // is not there and never a default of the phone's.
      const helper = found(src, new RegExp(`\\b${kept} = (\\w+)\\(\\w+, "own"\\),`), 'Android does not read `own` off a place');
      has(src, new RegExp(`val ${helper} = \\{ (\\w+): JSONObject, (\\w+): String -> if \\(\\1\\.has\\(\\2\\) && !\\1\\.isNull\\(\\2\\)\\) \\1\\.optBoolean\\(\\2\\) else null \\}`), 'Android reads an `own` nobody sent as off or on');
      assert.equal((src.match(new RegExp(`\\b${kept} = (?:${helper}\\(\\w+, "own"\\)|if \\(\\w+\\.has\\("own"\\) && !\\w+\\.isNull\\("own"\\)\\) \\w+\\.optBoolean\\("own"\\) else null),`, 'g')) ?? []).length, 3, 'Android does not read `own` off a place, an image and a machine');
      assert.ok(!/opt(?:Boolean)?\("own", /.test(src), 'Android reads an `own` nobody sent as a default of its own');
    }
    // And no line turns nothing into yes: only `true` is true (ownFlag).
    assert.ok(!new RegExp(`\\b${kept} (?:\\?\\?|\\?:) true\\b|\\b${kept} != false\\b`).test(src), `${name} reads an \`own\` nobody sent as true`);

    // A SANDBOX ROW THAT DOES NOT SAY `own: true` IS LEFT OUT as each of the
    // three lists is read off the wire, so no screen can draw it. This
    // release makes machines at no other sandbox place, and a phone that
    // drew one would have to call it something it cannot know (C-5).
    const left = ios ? `\\.filter \\{ !\\$0\\.${sandbox} \\|\\| \\$0\\.${flags[0]} \\}` : `\\.filter \\{ !it\\.${sandbox} \\|\\| it\\.${flags[0]} \\}`;
    for (const field of ['hypervisors', 'vmImages', 'vmMachines']) {
      const at = ios ? src.indexOf(`struct Reply: Codable { let ${field}: [`) : src.indexOf(`.optJSONArray("${field}") ?: return@runCatching`);
      assert.ok(at > 0, `this did not find where ${name} reads \`${field}\``);
      const reader = src.slice(at, src.indexOf('\n    }\n', at));
      has(reader, new RegExp(left), `${name} keeps a sandbox row of \`${field}\` that the fleet did not say is on a box of your own`);
    }
  }
});

test('an image on a box of your own is offered as a machine on that box, by its name, with no network, group or lab to choose; an image on a hypervisor is said as before', () => {
  // The fleet's own words, so this reads what it holds the phones to.
  assert.equal(imageWhere('sandbox', 'deb132'), 'deb132', 'the fleet no longer says an image on a box of your own goes to that box, by name');
  for (const [name, src, where] of /** @type {const} */ ([
    ['iOS', IOS, (/** @type {string} */ o) => new RegExp(`var (\\w+): String \\{\\s*if ${o} \\{ return (\\w+) \\?\\? \\w+\\.(\\w+) \\}\\s*return \\w+ \\? "([^"\\n]+)" : "([^"\\n]+)"\\s*\\}`)],
    ['Android', ANDROID, (/** @type {string} */ o) => new RegExp(`val (\\w+): String\\s*get\\(\\) = if \\(${o}\\) (\\w+) \\?: \\w+\\.(\\w+) else if \\(\\w+\\) "([^"\\n]+)" else "([^"\\n]+)"`)],
  ])) {
    const ios = name === 'iOS';
    const { sandbox, flags: [own] } = ownFlag(name, src);
    // A BOX OF YOUR OWN IS NAMED by its own name, so the picker reads "New
    // machine from Linux on deb132", and with no name sent it is one of your
    // machines. Every other image is on a hypervisor, as the fleet says it:
    // there is no third word for a sandbox place that is not your own.
    const [word, provider, unnamed, proxmox, xo] = caught(src, where(own), `${name} does not say where a machine from an image goes, or still has words for a sandbox place that is not a box of your own`);
    has(src, new RegExp(`(?:static let|const val) ${unnamed} = "one of your machines"\\n`), `${name} calls an unnamed box of your own something other than one of your machines`);
    // The box as the fleet sent it, which is the wire's `provider`: on iOS
    // the property the answer is decoded into by its name, on Android the
    // one read off the image by hand.
    if (ios) assert.equal(provider, 'provider', 'iOS names a box of your own by something other than what the fleet sent');
    else has(src, new RegExp(`\\b${provider} = \\w+\\.optString\\("provider"\\)\\.takeIf \\{ it\\.isNotBlank\\(\\) && it != "null" \\},`), 'Android names a box of your own by something other than what the fleet sent');
    assert.equal(proxmox, imageWhere('proxmox'));
    assert.equal(xo, imageWhere('xo'));
    const label = found(src, ios ? new RegExp(`var (\\w+): String\\? \\{\\s*${own} \\? "New machine from \\\\\\(name\\) on \\\\\\(${word}\\)" : nil\\s*\\}`) : new RegExp(`val (\\w+): String\\? get\\(\\) = if \\(${own}\\) "New machine from \\$name on \\$${word}" else null`), `${name} does not offer an image on a box of your own as a machine on that box`);
    has(src, ios ? new RegExp(`\\? "\\\\\\(image\\.label\\), ready now" : image\\.${label} \\?\\? image\\.label\\)`) : new RegExp(`else image\\.${label} \\?: image\\.label\\n`), `${name} offers an image on a box of your own as a machine on a hypervisor`);

    // NO NETWORK, GROUP OR LAB, whatever was sent: New session draws each
    // of those pickers from the image's own lists, and an image at a sandbox
    // place is handed to it with none. A container is on its box's network.
    if (ios) {
      const offered = found(src, new RegExp(`var (\\w+): \\w+ \\{\\s*guard ${sandbox} else \\{ return self \\}\\s*var (\\w+) = self\\s*\\2\\.networks = nil\\s*\\2\\.groups = nil\\s*\\2\\.labs = nil\\s*return \\2\\s*\\}`), 'iOS offers a network, a group or a lab for an image on a box of your own');
      has(src, new RegExp(`\\.vmImages \\?\\? \\[\\]\\)(?:\\.filter \\{[^}\\n]*\\})?\\.map\\(\\\\\\.${offered}\\)`), 'iOS hands New session an image on a box of your own with whatever networks were sent');
      has(src, /if vmLab\.isEmpty, let networks = chosenImage\?\.networks, !networks\.isEmpty \{/, 'iOS draws the network picker from something other than the image’s own list');
    } else {
      const boxed = found(src, /val (\w+) = \w+ == "sandbox"\n/, 'Android does not know an image at a sandbox place as it reads one');
      has(src, new RegExp(`networks = if \\(${boxed}\\) null else \\w+\\([^\\n]*\\n\\s*groups = if \\(${boxed}\\) null else \\w+\\([^\\n]*\\n\\s*labs = if \\(${boxed}\\) null else \\w+\\(`), 'Android offers a network, a group or a lab for an image on a box of your own');
      has(src, /val networks = images\.firstOrNull \{ it\.template == template \}\?\.networks\.takeIf \{/, 'Android draws the network picker from something other than the image’s own list');
    }
  }
});

test('a machine on a box of your own is said in its own words wherever one is drawn, each where the row was asked whether it is one, and nothing a provider’s machine was called is left', () => {
  for (const [name, src] of BOTH) {
    const ios = name === 'iOS';
    const { flags: [own] } = ownFlag(name, src);
    const word = (/** @type {string} */ sentence) => named(name, src, sentence);

    // UNDER NEW SESSION › WHERE, for the image chosen, once it was asked
    // whether that image is on a box of your own.
    const machine = word('A container on {}, one of your own machines. It ends when its time runs out, with everything on it.');
    if (ios) {
      has(src, new RegExp(`\\} else if let (\\w+) = chosenImage, \\1\\.${own} \\{\\s*(?:\\/\\/[^\\n]*\\n\\s*)*Text\\(\\w+\\.${machine}\\(\\1\\.\\w+\\)\\)`), 'iOS says what a machine on a box of your own is of some other image, or not at all');
    } else {
      const chosen = found(src, new RegExp(`val (\\w+) = images\\.firstOrNull \\{ it\\.template == template \\}\\?\\.takeIf \\{ platform == "vm" && it\\.${own} \\}`), 'Android does not know when the image chosen is on a box of your own');
      has(src, new RegExp(`\\} else if \\(${chosen} != null\\) \\{\\s*(?:\\/\\/[^\\n]*\\n\\s*)*Text\\(\\w+\\.${machine}\\(${chosen}\\.\\w+\\),`), 'Android says what a machine on a box of your own is of some other image, or not at all');
    }
    assert.equal(uses(name, src, machine), 1, `${name} says what a machine on a box of your own is somewhere this did not read`);

    // ON A MACHINE'S OWN PAGE, the row to its page there: chosen from the
    // fleet's row for that machine, and from nothing else.
    const link = word('On {}: more time and end');
    has(src, ios
      ? new RegExp(`= \\(try\\? await \\w+\\.vmMachines\\(\\)\\)\\?\\.first \\{ \\$0\\.name == hostId && \\$0\\.${own} \\}\\s*\\.map \\{ \\w+\\.${link}\\(\\$0\\.\\w+\\) \\}`)
      : new RegExp(`= Fleet\\(settings\\)\\.vmMachines\\(\\)\\.getOrNull\\(\\)\\?\\.firstOrNull \\{ it\\.name == hostId && it\\.${own} \\}\\s*\\?\\.let \\{ \\w+\\.${link}\\(it\\.\\w+\\) \\}`), `${name} decides a machine is on a box of your own from something other than the fleet’s word`);
    assert.equal(uses(name, src, link), 1, `${name} says “On {}: more time and end” somewhere this did not read`);
    // Every other `vm-` machine keeps the row it had.
    has(src, ios ? /Text\(\w+ \?\? "On your hypervisor: console, SSH, size and end"\)/ : /OpenRow\(\w+ \?: "On your hypervisor: console, SSH, size and end"\)/, `${name} promises a console, SSH and a size on a machine’s page whatever it is`);

    // ON HYPERVISORS: "One of your machines" where a hypervisor says its
    // kind, and images counted as a hypervisor's are.
    const rowOwn = ownRow(name, src, own);
    const kind = word('One of your machines');
    has(src, ios
      ? new RegExp(`var \\w+: String \\{ ${rowOwn} \\? \\w+\\.${kind} : proxmox \\? "Proxmox VE" : "Xen Orchestra" \\}`)
      : new RegExp(`val \\w+: String get\\(\\) = if \\(${rowOwn}\\) \\w+\\.${kind} else if \\(proxmox\\) "Proxmox VE" else "Xen Orchestra"`), `${name} calls a place something other than a hypervisor or one of your machines`);
    assert.equal(uses(name, src, kind), 1, `${name} says “One of your machines” somewhere this did not read`);
    has(src, ios
      ? /if let (\w+) = \w+\.images \{ \w+\.append\(\1 == 1 \? "1 image" : "\\\(\1\) images"\) \}/
      : /\w+\.images\?\.let \{ \w+\.add\(if \(it == 1\) "1 image" else "\$it images"\) \}/, `${name} counts what a place makes a machine from as something other than images`);

    // NOTHING A PROVIDER'S MACHINE WAS CALLED IS LEFT to fall back on: an
    // unnamed place is one of your machines (the test above), never "a
    // sandbox provider".
    assert.equal(count(src, '"a sandbox provider"'), 0, `${name} can still call a place “a sandbox provider”`);
  }
});

test('machines are listed under two headings, each drawn only over machines of its kind: on your hypervisor, and on one of your machines', () => {
  for (const [name, src] of BOTH) {
    const ios = name === 'iOS';
    const { sandbox, flags: [own] } = ownFlag(name, src);
    // "On your hypervisor" over the machines at no sandbox place.
    has(src, ios
      ? new RegExp(`let (\\w+) = \\w+\\.filter \\{ !\\$0\\.${sandbox} \\}\\s*if !\\1\\.isEmpty \\{\\s*SectionHead\\("On your hypervisor"\\)`)
      : new RegExp(`val (\\w+) = \\w+\\.filter \\{ !it\\.${sandbox} \\}[\\s\\S]{0,200}?if \\(\\1\\.isNotEmpty\\(\\)\\) \\{\\s*SectionHead\\("On your hypervisor"\\)`), `${name} lists a container on a box of your own as on your hypervisor`);
    // Its own heading over the machines on a box of your own: once, only
    // when there are any, and over that list.
    const l = found(src, new RegExp(ios ? `let (\\w+) = \\w+\\.filter\\(\\\\\\.${own}\\)` : `val (\\w+) = \\w+\\.filter \\{ it\\.${own} \\}`), `${name} has no list of the machines on a box of your own`);
    const h = named(name, src, 'On one of your machines');
    has(src, ios
      // iOS draws the heading as SectionHead, placed as a List row.
      ? new RegExp(`if !${l}\\.isEmpty \\{\\s*SectionHead\\(\\w+\\.${h}\\)(?:\\s*\\.\\w+\\([^\\n]*\\))*\\s*\\w+\\(${l}\\)\\s*\\}`)
      // Android draws the list under its heading as rows (PoolMachineRows).
      : new RegExp(`if \\(${l}\\.isNotEmpty\\(\\)\\) \\{\\s*SectionHead\\(\\w+\\.${h}\\)\\s*PoolMachineRows\\(${l},`), `${name} draws “On one of your machines” over other machines, or over none`);
    assert.equal(uses(name, src, h), 1, `${name} draws “On one of your machines” somewhere this did not read`);
    // AND NO THIRD: the block that draws the two has two headings.
    const at = src.indexOf('SectionHead("On your hypervisor")');
    // The block they are both in: the first around it that is not an `if`.
    const opens = /** @type {string} */ (headers(src, at).find((h) => !/^if\b/.test(h)));
    const list = block(src, src.lastIndexOf(opens, at));
    assert.equal(count(list, 'SectionHead('), 2, `${name} lists machines under ${count(list, 'SectionHead(')} headings; there are two places a machine of yours can be`);
  }
});

test('New session asks for the Claude sign-in for every new machine, one on a box of your own included: a machine there is handed it like a VM, so with none kept the session can’t start and the page says so', () => {
  const words = 'Set up Claude first, or this session can\'t start.';
  for (const [name, src] of BOTH) {
    const ios = name === 'iOS';
    const { sandbox, flags: [own] } = ownFlag(name, src);
    // NOTHING SKIPS IT FOR AN IMAGE: no block the words sit in asks what
    // kind of place the image is on. It is asked for when no sign-in is kept.
    const at = only(src, `"${words}"`, name);
    const asked = headers(src, at).filter((h) => new RegExp(`\\b(?:${sandbox}|${own})\\b`).test(h));
    assert.deepEqual(asked, [], `${name} skips the Claude sign-in for some image`);
    assert.ok(headers(src, at).some((h) => /\bclaude == (?:\.missing|ClaudeKept\.Missing)\b/.test(h)), `${name} asks for the Claude sign-in by some other rule than that none is kept`);
    // And an image says "can't", not "may not": a machine made from one has
    // nothing to fall back on, on a hypervisor or on a box.
    has(src, ios ? new RegExp(`Text\\(chosenImage != nil\\s*\\? "${lit(words)}"`) : new RegExp(`if \\(platform == "vm"\\) "${lit(words)}"`), `${name} tells somebody choosing an image that the session may start with no Claude sign-in`);
  }
});

test('a machine on a box of your own has the short page: More time and End and nothing a hypervisor has, which one line says; and its place’s page says whose switch it is and edits no key', () => {
  for (const [name, src] of BOTH) {
    const ios = name === 'iOS';
    const { flags: [own] } = ownFlag(name, src);

    // ITS OWN BRANCH OF THE PAGE, chosen by the fleet's word that it is on a
    // box of your own.
    has(src, ios
      ? new RegExp(`if (\\w+)\\.${own} \\{\\s*\\w+\\(\\1\\)\\s*\\w+\\(\\1\\)\\s*\\} else \\{\\s*facts\\(\\1\\)`)
      : new RegExp(`\\n\\s*\\w+\\.${own} -> \\{\\n\\s*SectionHead\\("This machine"\\)`), `${name} draws a machine on a box of your own as one on your hypervisor, with a console, a restart and a size it has not got`);
    const { facts, work } = ownPage(name, src);

    // WHAT IT IS: which machine it is on, its state, when it ends, and
    // nothing it has not got.
    for (const fact of ['"On"', '"State"', '"Ends"']) assert.ok(facts.includes(`(${fact},`), `${name}’s machine on a box of your own does not say ${fact}`);
    for (const [what, re] of /** @type {const} */ ([['an SSH address', /ssh/i], ['a console', /console/i], ['a network', /"Network"|\.network\b/], ['a size', /"Size"|cpus|memory/], ['an address of its own', /\.address\b|\.ip\b/]])) {
      assert.ok(!re.test(facts), `${name}’s machine on a box of your own shows ${what}, which it has not got`);
    }
    // Under it, which box, and then what it would need a hypervisor for,
    // each once.
    const footer = named(name, src, 'A container on {}, one of your own machines.');
    const note = named(name, src, 'A network, a lab, a restart, a resize and a console need a hypervisor.');
    has(facts, new RegExp(`(?:Text|Hint)\\(\\w+\\.${footer}\\(\\w+\\.\\w+\\)\\)`), `${name} does not say which box a machine on a box of your own is on`);
    has(facts, new RegExp(`(?:Text|Hint)\\(\\w+\\.${note}\\)`), `${name} does not say what a machine on a box of your own would need a hypervisor for`);
    for (const said of [footer, note]) assert.equal(uses(name, src, said), 1, `${name} says ${said} somewhere this did not read`);

    // WHAT CAN BE PRESSED: three lengths of more time, and End, which asks
    // first. Nothing in what it is, and nothing else in what can be done.
    assert.ok(work.includes('"More time"'), `${name}’s machine on a box of your own has no More time`);
    has(work, /act\("extend", (?:minutes: )?\w+\)/, `${name}’s More time does not ask for more time`);
    has(work, ios ? /Button\("End it now", role: \.destructive\) \{ asking = \.end \}/ : /QuietButton\("End it now", onClick = \{ asking = "stop" \}, enabled = !busy, destructive = true\)/, `${name} ends a machine on a box of your own without asking`);
    if (ios) {
      assert.equal(count(work, 'Menu("More time")'), 1, 'iOS has no More time');
      assert.equal(count(work, 'Button('), 4, 'iOS offers something other than three lengths of more time and End');
      assert.ok(!/Button\(|Menu\(|Toggle\(|Stepper\(|Picker\(|onTapGesture/.test(facts), 'iOS offers something to press in what a machine is');
    } else {
      assert.equal(count(work, 'QuietButton('), 2, 'Android offers something other than more time, drawn once for its three lengths, and End');
      assert.ok(!/TextButton\(|PrimaryButton\(|\bButton\(|clickable|toggleable|Switch\(|Slider\(/.test(work), 'Android offers something other than more time and End');
      assert.ok(!/Button\(|clickable|toggleable|Switch\(/.test(facts), 'Android offers something to press in what a machine is');
    }
    // AND NOTHING THE MACHINE THAT MADE IT REFUSES (C-2).
    for (const [what, re] of /** @type {const} */ ([
      ['Restart', /"Restart|"reboot"|\.restart\b/],
      ['a new size', /"resize"|\.resize\b|Stepper\(|Counter\(|vCPU|GiB/],
      ['a console', /console/i],
      ['a terminal or SSH', /ssh|terminal/i],
      ['a Claude sign-in to hand it', /Claude|sign-in|login/i],
      ['a way to another page', /NavigationLink|OpenRow\(|Link\(/],
    ])) {
      assert.ok(!re.test(work) && !re.test(facts), `${name}’s machine on a box of your own offers ${what}, which the machine that made it refuses`);
    }
    // MORE TIME IS ADDED to the end it had: each choice says how much more,
    // the line under them says so, and nothing is counted from now.
    if (ios) {
      for (const [minutes, mine] of OWN_TIMES) has(work, new RegExp(`Button\\("${mine}"\\) \\{ Task \\{ await act\\("extend", minutes: ${minutes}\\) \\} \\}`), `iOS does not offer “${mine}”`);
    } else {
      has(work, new RegExp(`listOf\\(${OWN_TIMES.map(([minutes, mine]) => `${minutes} to "${mine}"`).join(', ')}\\)\\.forEach`), 'Android does not offer the three lengths of more time, each saying how much more');
    }
    const time = named(name, src, 'The time is added to when it would have ended.');
    has(work, new RegExp(`(?:Text|Hint)\\(\\w+\\.${time}\\)`), `${name} does not say under More time that it is added`);
    for (const theirs of FROM_NOW) assert.equal(count(src, `"${theirs}"`), 0, `${name} offers “${theirs}”, which is not how a box counts its time`);

    // THE PLACE'S PAGE. Whose switch it is, for a box of your own alone:
    // no screen here turns it on or off, so the page says who does.
    const rowOwn = ownRow(name, src, own);
    const whose = found(sandboxWords(name, src), ios
      ? /static func (\w+)\(_ (\w+): String\?\) -> String \{\s*guard let \2 else \{ return "Its operator turned this on, on that machine, and turns it off there\." \}\s*return "\\\(\2\)’s operator turned this on, on that machine, and turns it off there\."\s*\}/
      : /fun (\w+)\((\w+): String\?\): String =\s*if \(\2 == null\) "Its operator turned this on, on that machine, and turns it off there\."\s*else "\$\{\2\}’s operator turned this on, on that machine, and turns it off there\."/, `${name} does not say whose switch a box of your own is, with its name and without one`);
    const at = only(src, `.${whose}(`, name);
    has(src, ios
      ? new RegExp(`if row\\.${rowOwn} \\{\\s*Text\\(\\w+\\.${whose}\\(row\\.fleet\\?\\.provider\\)\\)`)
      : new RegExp(`if \\(row\\.${rowOwn}\\) Text\\(\\w+\\.${whose}\\(row\\.fleet\\?\\.provider\\),`), `${name} says whose switch it is of a hypervisor, or by something other than the box’s name as the fleet sent it`);

    // AND NOTHING THAT EDITS A KEY (C-2): there is none, so the page offers
    // to replace, forget or keep nothing.
    const pageAt = Math.max(...(ios ? ['\nstruct '] : ['\nprivate fun ', '\ninternal fun ', '\nfun ']).map((open) => src.lastIndexOf(open, at))) + 1;
    const page = block(src, pageAt);
    assert.ok(page.includes(ios ? '.navigationTitle(row.title)' : 'FullScreen(title = row.title'), `this did not find ${name}’s page for one place`);
    assert.ok(!/"(?:Replace|Forget|Keep in your vault|Add a sandbox provider)/.test(page), `${name}’s page for a place offers to replace, forget or keep a key`);
    // Everything that page can do is a Proxmox VE cluster's setup, as it
    // was: each thing it offers sits in the block that asks for one.
    const offered = [...src.slice(pageAt, src.indexOf('\n}\n', pageAt)).matchAll(ios ? /\n\s*action\(\w+\.\w+, /g : /\n\s*ActionRow\(/g)].map((m) => pageAt + /** @type {number} */ (m.index) + m[0].length - 1);
    assert.ok(offered.length > 0, `this did not find what ${name}’s page for a place offers`);
    assert.ok(offered.every((p) => headers(src, p).some((h) => /^if \(?row\.proxmox\)? \{$/.test(h))), `${name}’s page for a place offers something to a place that is not a Proxmox VE cluster`);
    // On iOS each of those is a way to another screen, and the one that
    // draws them is the only such way the page has.
    if (ios) assert.equal(count(page, 'NavigationLink'), 1, 'iOS’s page for a place has a way to another screen that is not one of a Proxmox VE cluster’s');
  }
});

test('a box of your own that has no image to offer says why on its row and on its page, in the attention colour, while it is reached as well, and where “Ready” would be', () => {
  for (const [name, src] of BOTH) {
    const ios = name === 'iOS';
    const { flags: [own] } = ownFlag(name, src);
    const rowOwn = ownRow(name, src, own);
    // THE BOX'S OWN SENTENCE, the first one any of its machines said, for a
    // box of your own alone, and WHETHER OR NOT IT WAS REACHED: nothing in
    // the rule asks. Unchanged, since it is the box's to word.
    const why = found(src, ios
      ? new RegExp(`var (\\w+): String\\? \\{\\s*guard ${rowOwn} else \\{ return nil \\}\\s*return fleet\\?\\.boxes\\.compactMap \\{ \\$0\\.problem \\}\\.first \\{ !\\$0\\.isEmpty \\}\\s*\\}`)
      : new RegExp(`val (\\w+): String\\?\\s*get\\(\\) = if \\(${rowOwn}\\) fleet\\?\\.boxes\\?\\.firstNotNullOfOrNull \\{ (\\w+) -> \\2\\.problem\\?\\.takeIf \\{ it\\.isNotBlank\\(\\) \\} \\} else null\\n`), `${name} does not take a box of your own’s reason from what its machine said, or asks whether it was reached first`);
    // DRAWN TWICE, in the attention colour: on the row in place of its one
    // status, and on the page in place of its verdict. "Ready" over a box
    // that is still building its image would be a claim (C-5).
    const drawn = [...src.matchAll(ios
      ? new RegExp(`if let (\\w+) = row\\.${why} \\{\\s*Text\\(\\1\\)\\s*\\.fleetType\\(\\.\\w+\\)\\s*\\.foregroundStyle\\(Design\\.Palette\\.attention\\)(?:\\s*\\.textSelection\\(\\.enabled\\))?\\s*\\} else \\{\\s*Text\\(HypervisorWords\\.(status|answer)\\(`, 'g')
      : new RegExp(`val (\\w+) = row\\.${why}\\s*if \\(\\1 != null\\) \\{\\s*(?:SelectionContainer \\{ )?Text\\(\\1, style = Design\\.Style\\.\\w+, color = Design\\.Palette\\.attention\\.now\\)(?: \\})?\\s*\\} else \\{[\\s\\S]{0,120}?HypervisorWords\\.(status|answer)\\(`, 'g'))].map((m) => m[2]);
    assert.deepEqual(drawn.sort(), ['answer', 'status'], `${name} does not draw a box of your own’s reason on its row and on its page, each where its status would be`);
    assert.equal(count(src, `row.${why}`), 2, `${name} draws a box of your own’s reason somewhere this did not read`);
    // The colour the page already has for a machine that could not reach a place.
    has(src, ios ? /box\.reachable == false \? Design\.Palette\.attention :/ : /false -> Design\.Palette\.attention\.now\n/, `${name}’s page no longer says “Can’t reach” in the attention colour, which this reason is drawn in`);
    // Said once: the page does not repeat it under that machine's Details.
    has(src, ios ? new RegExp(`if !row\\.${rowOwn} \\{\\s*if let \\w+ = box\\.problem, `) : new RegExp(`if \\(!row\\.${rowOwn}\\) box\\.problem\\?\\.takeIf`), `${name} says a box of your own’s reason twice on one page`);
  }
});

// ---------------------------------------------------------------------------
// A sandbox provider's key kept before this release
// ---------------------------------------------------------------------------

test('a sandbox provider’s key kept before this release is still listed under the person’s saved credentials, named for what it was, and forgetting it does not promise it back, the same on both phones', () => {
  // The vault keeps no new one and gives a kept one to no box, and its
  // person can still forget it (src/fleet/minter/vault.js); the CHANGELOG
  // tells them to, on this list. What it says must not be the sentence
  // every other item has: "getting it back means typing it in again" is
  // not so of a key no vault will take.
  const words = 'No machine is given it in this release. Once forgotten it cannot be added again.';
  for (const [name, src] of BOTH) {
    const ios = name === 'iOS';
    // STILL LISTED: the list of what is kept leaves out only the items an
    // engine runs on, which have rows of their own, and a `sandbox:` item is
    // none of those. Every row on that list offers Forget, asking first
    // (test/vault-test-in-apps.test.js).
    const left = found(src, ios ? /ForEach\(kept\.items\.filter \{ !(\w+)\.contains\(\$0\.name\) \}/ : /val \w+ = kept\.items\.filter \{ it\.name !in (\w+) \}/, `${name} no longer lists what a person keeps`);
    const engineItems = found(src, new RegExp(ios ? `\\nlet ${left} = \\[([^\\]\\n]*)\\]\\n` : `\\nval ${left} = listOf\\(([^)\\n]*)\\)\\n`), `${name} does not say which items an engine runs on`);
    assert.ok(!engineItems.includes('"sandbox:'), `${name} leaves a sandbox provider’s key off the list of what is kept, so it cannot be forgotten`);
    // The prefix it was kept under, as the vault names it.
    const prefix = found(src, ios ? /\nlet (\w+) = "sandbox:"\n/ : /\ninternal const val (\w+) = "sandbox:"\n/, `${name} does not know the name a sandbox provider’s key was kept under`);
    // Named as what it was, and which one.
    has(src, ios
      ? new RegExp(`if (\\w+)\\.hasPrefix\\(${prefix}\\) \\{ return "Sandbox provider key \\(\\\\\\(\\1\\.dropFirst\\(${prefix}\\.count\\)\\)\\)" \\}`)
      : new RegExp(`(\\w+)\\.startsWith\\(${prefix}\\) -> "Sandbox provider key \\(\\$\\{\\1\\.removePrefix\\(${prefix}\\)\\}\\)"`), `${name} does not name a sandbox provider’s key kept before this release`);
    // What forgetting it costs, said before it is done.
    has(src, ios
      ? new RegExp(`if \\w+\\.hasPrefix\\(${prefix}\\) \\{\\s*return "${lit(words)}"\\s*\\}`)
      : new RegExp(`\\w+\\.startsWith\\(${prefix}\\) ->\\s*"${lit(words)}"`), `${name} promises a sandbox provider’s key back, or says nothing of what forgetting it costs`);
    assert.equal(count(src, `"${words}"`), 1, `${name} says what forgetting it costs somewhere this did not read`);
  }
});

test('Android’s keyboard is told that each field taking a key, a token or a sign-in file is a password', () => {
  // DOTS ON THE SCREEN TELL THE KEYBOARD NOTHING. With the default text
  // keyboard it may suggest from what was typed and learn it. A password
  // field has no suggestions and is not learned from. iOS says this with
  // SecureField, which the tests above already hold it to.
  const password = /val (\w+) = KeyboardOptions\(keyboardType = KeyboardType\.Password, capitalization = KeyboardCapitalization\.None, autoCorrectEnabled = false\)/g;
  const names = new Set([...ANDROID.matchAll(password)].map((m) => m[1]));
  assert.ok(names.size > 0, 'Android has no password keyboard for a credential’s field');
  const fields = [...ANDROID.matchAll(/label = \{ Text\("(\$\{\w+\.\w+\} API key|GitHub Copilot token|auth\.json)"\) \},[\s\S]{0,260}?keyboardOptions = (\w+),/g)];
  // An engine's API key, the Copilot token, the Codex file.
  assert.equal(fields.length, 3, 'a credential’s field moved, and this no longer reads all three');
  for (const [, label, options] of fields) assert.ok(names.has(options), `Android’s keyboard is not told that "${label}" is a password`);
});
