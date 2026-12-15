// What Renovate reads outside its built-in managers, each a pin somebody
// would otherwise have to remember: the Node and the JDK every workflow sets
// up, images a workflow runs, the iOS app's Swift packages, and the sandbox's
// Node line. Each custom manager has to find exactly the lines it is for, or
// the pin stops moving and nothing says so.
//
//   node --test test/renovate-pins.test.js
//
// ASKED FOR: "Ensure anything we download is in renovate following our
// renovate policies". The images and the installer have tests of their own:
// test/pin-images.test.js, pin-xo-installer.test.js, pin-guest-agent.test.js,
// pin-homebrew-install.test.js, and the Gradle wrapper's checksum
// pin-gradle-wrapper.test.js.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { PINNED_IN } from '../scripts/claude-dialog-check.mjs';

const read = (/** @type {string} */ p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const config = JSON.parse(read('renovate.json'));
/** Every file in the repository a custom manager reads. */
const READ = execFileSync('git', ['ls-files'], { cwd: new URL('..', import.meta.url), encoding: 'utf8' }).split('\n')
  .filter((f) => f && config.customManagers.some((/** @type {any} */ m) => m.managerFilePatterns.some((/** @type {string} */ p) => new RegExp(p.slice(1, -1)).test(f))));
const WORKFLOWS = readdirSync(new URL('../.github/workflows/', import.meta.url)).filter((f) => /\.ya?ml$/.test(f)).map((f) => `.github/workflows/${f}`);

/** Every match Renovate's custom managers find in one file, with the manager's templates. @param {string} file */
function found(file) {
  const source = read(file);
  return config.customManagers
    .filter((/** @type {any} */ m) => m.managerFilePatterns.some((/** @type {string} */ p) => new RegExp(p.slice(1, -1)).test(file)))
    .flatMap((/** @type {any} */ m) => m.matchStrings.flatMap((/** @type {string} */ r) => [...source.matchAll(new RegExp(r, 'g'))].map((x) => ({
      datasource: x.groups?.datasource ?? m.datasourceTemplate,
      depName: x.groups?.depName ?? m.depNameTemplate,
      currentValue: x.groups?.currentValue,
      ...(x.groups?.currentDigest ? { currentDigest: x.groups.currentDigest } : {}),
    }))));
}

test('no update is proposed inside its three-day soak, and none is held for want of a date', () => {
  // ASKED FOR: Renovate should not open a pull request for an update that is
  // still inside its soak. Homebrew's installer and the XO installer followed
  // a branch through git-refs, which dates nothing, so they were marked
  // timestamp-optional and proposed the moment upstream committed: #1944
  // opened at once and sat red for three days while
  // scripts/pin-homebrew-install.mjs refused it. A rule that lets an update
  // through without a date is that pull request again.
  /** @type {string[]} */
  const optional = [];
  (function walk(/** @type {any} */ node, /** @type {string} */ at) {
    if (Array.isArray(node)) node.forEach((n, i) => walk(n, `${at}[${i}]`));
    else if (node && typeof node === 'object') {
      if (node.minimumReleaseAgeBehaviour === 'timestamp-optional') optional.push(`${at}: ${node.description ?? ''}`.slice(0, 120));
      for (const [k, v] of Object.entries(node)) walk(v, `${at}.${k}`);
    }
  })(config, 'renovate.json');
  assert.deepEqual(optional, [], 'these are proposed the moment they appear, soak or not');
  assert.equal(config.minimumReleaseAge, '3 days');
  // And with the soak required, a datasource that dates nothing is an update
  // Renovate holds for good, listed under the Dependency Dashboard's pending
  // checks and never proposed. So every datasource a custom manager reads is
  // one that dates its releases, by name: those Renovate's own table
  // (docs.renovatebot.com, key-concepts/minimum-release-age) marks as giving a
  // release timestamp, and a custom datasource whose transform writes one.
  // java-version is not on the list: it carries no dates, and the JDK pin sat
  // three builds behind until it was read from custom.adoptium instead.
  // git-refs is not either, which is why the two installers' commits are read
  // through github-digest. A datasource goes on DATED once that table says it
  // gives a timestamp, not before.
  const DATED = ['docker', 'github-digest', 'github-releases', 'github-tags', 'gitlab-releases', 'node-version', 'npm', 'pypi'];
  const dated = (/** @type {string} */ ds) => ds.startsWith('custom.')
    ? /"releaseTimestamp":/.test((config.customDatasources[ds.slice('custom.'.length)]?.transformTemplates ?? []).join('\n'))
    : DATED.includes(ds);
  const undated = READ.flatMap((file) => found(file).filter((d) => !dated(d.datasource)).map((d) => `${file}: ${d.depName} (${d.datasource})`));
  assert.deepEqual([...new Set(undated)], [], 'read from a datasource with no dates, so never proposed under the soak');
  const branches = READ.flatMap((file) => found(file).filter((d) => d.currentDigest && !/^v?\d/.test(String(d.currentValue))).map((d) => [d.depName, d.datasource]));
  assert.deepEqual(branches.sort(), [['homebrew-install', 'github-digest'], ['xo-installer', 'github-digest']]);
});

test('every exact node-version a workflow sets up is Renovate’s to move', () => {
  for (const file of WORKFLOWS) {
    const written = [...read(file).matchAll(/node-version: '(\d+\.\d+\.\d+)'/g)].map((m) => m[1]);
    const seen = found(file).filter((d) => d.datasource === 'node-version').map((d) => d.currentValue);
    assert.deepEqual(seen, written, file);
  }
  assert.ok(WORKFLOWS.some((f) => found(f).some((d) => d.datasource === 'node-version')), 'no workflow pin is read at all');
});

test('every java-version a workflow sets up, and the JDK mise installs, is Renovate’s to move', () => {
  for (const file of WORKFLOWS) {
    const written = [...read(file).matchAll(/java-version: '([^']+)'/g)].map((m) => m[1]);
    assert.deepEqual(found(file).filter((d) => d.datasource === 'custom.adoptium').map((d) => d.currentValue), written, file);
  }
  // Renovate's own mise manager is off for java (it read an undated
  // datasource and held every JDK for good), so this custom manager is the
  // only thing that moves the line. Written any other way, it would match
  // nothing, the soak check above would have nothing to object to, and the
  // dev JDK would stop moving with no one told.
  const java = /^java = "([^"]+)"$/m.exec(read('mise.toml'))?.[1];
  assert.ok(java, 'mise.toml pins no java');
  assert.deepEqual(found('mise.toml').map((d) => [d.datasource, d.depName, `temurin-${d.currentValue}`]), [['custom.mise-java', 'java-jdk', java]]);
});

test('an image a workflow runs is named by number, and Renovate reads it', () => {
  // A codename (bookworm) is a tag Renovate cannot move to the next release.
  for (const file of WORKFLOWS) {
    for (const m of read(file).matchAll(/docker run [^\n]*?\s(debian):([A-Za-z0-9._-]+)\s/g)) {
      assert.match(m[2], /^\d/, `${file}: debian:${m[2]} is a codename`);
    }
  }
  const images = WORKFLOWS.flatMap((f) => found(f).filter((d) => d.datasource === 'docker'));
  assert.ok(images.length >= 2, 'the installer and deb checks run images Renovate does not see');
  assert.doesNotMatch(read('worker/Containerfile'), /FROM \S+:bookworm/, 'the dockerfile manager cannot move a codename either');
});

test('every `# renovate:` comment in a workflow is read by a manager', () => {
  // mac-host.yml carried one for Claude Code that nothing read, and sat
  // thirteen releases behind the image it is meant to match.
  for (const file of WORKFLOWS) {
    const comments = (read(file).match(/# renovate: /g) ?? []).length;
    const annotated = found(file).filter((d) => d.datasource !== 'node-version' && d.datasource !== 'custom.adoptium' && d.datasource !== 'docker');
    assert.equal(annotated.length, comments, `${file}: ${comments} renovate comments, ${annotated.length} read`);
  }
});

test('every `# renovate:` comment in the session image’s Containerfile is read by a manager, the two engines’ included', () => {
  // The Codex and OpenCode pins were annotated like Claude Code's and no
  // manager matched them: the same comment nothing read that had left Claude
  // Code forty-eight releases behind. The adapters are written against an
  // engine's own protocol, so a pin that never moves is a box running an
  // engine nobody has looked at since.
  const file = 'sandbox/Containerfile';
  const written = [...read(file).matchAll(/# renovate: datasource=(\S+) depName=(\S+)[^\n]*\n(?:ARG \w+=|[^\n]*@)(\S+)/g)].map((m) => ({ datasource: m[1], depName: m[2], currentValue: m[3] }));
  assert.deepEqual(found(file).sort((a, b) => String(a.depName).localeCompare(String(b.depName))), written.sort((a, b) => a.depName.localeCompare(b.depName)));
  assert.deepEqual(found(file).filter((d) => ['@openai/codex', 'opencode-ai'].includes(d.depName)).map((d) => [d.datasource, d.depName, /^\d+\.\d+\.\d+$/.test(String(d.currentValue))]), [['npm', '@openai/codex', true], ['npm', 'opencode-ai', true]]);
});

test('the iOS app’s Swift packages and the sandbox’s Node line are read where they are written', () => {
  // EVERY PINNED PACKAGE IS ONE RENOVATE SEES: as many found as there are
  // exactVersion lines, each with its own version, so a package added without
  // its `# renovate:` comment is a failure here rather than a pin nothing moves.
  const project = read('apps/ios/project.yml');
  const pins = [...project.matchAll(/exactVersion: (\S+)/g)].map((m) => m[1]);
  const seen = found('apps/ios/project.yml');
  assert.deepEqual(seen.map((d) => d.currentValue), pins);
  assert.ok(seen.some((d) => d.depName === 'getsentry/sentry-cocoa' && d.datasource === 'github-releases'));
  const node = found('sandbox/Containerfile').filter((d) => d.depName === 'node-major');
  assert.deepEqual(node, [{ datasource: 'node-version', depName: 'node-major', currentValue: /ARG NODE_MAJOR=(\d+)/.exec(read('sandbox/Containerfile'))?.[1] }]);
  const rule = config.packageRules.find((/** @type {any} */ r) => r.matchDepNames?.includes('node-major'));
  assert.equal(rule.allowedVersions, '/^\\d*[02468]$/', 'LTS lines only');
});

test('the Gradle wrapper is checked against Gradle’s published digest, which the pin workflow moves with it', () => {
  // Not Renovate: the hosted app moves distributionUrl and leaves this line
  // (#2087), and scripts/pin-gradle-wrapper.mjs writes it
  // (test/pin-gradle-wrapper.test.js).
  assert.match(read('apps/android/gradle/wrapper/gradle-wrapper.properties'), /^distributionSha256Sum=[0-9a-f]{64}$/m);
});

test('Claude Code is held at the last release the dialog check can read, and the hold reaches every pin', () => {
  // From 2.1.339 the binary carries its JavaScript as bytecode only, and
  // scripts/claude-dialog-check.mjs, which reads that text, failed #2046 with
  // "the binary says it is an unknown version". The hold is a packageRule, and
  // a rule that names the package otherwise than the custom manager reports it
  // holds nothing: Renovate opens the same red pull request again.
  const pins = PINNED_IN.flatMap(found).filter((d) => d.depName === '@anthropic-ai/claude-code');
  assert.equal(pins.length, PINNED_IN.length, 'a file the check reads is not one Renovate reads');
  const rule = config.packageRules.find((/** @type {any} */ r) => r.allowedVersions && [...(r.matchPackageNames ?? []), ...(r.matchDepNames ?? [])].includes('@anthropic-ai/claude-code'));
  assert.ok(rule, 'nothing holds @anthropic-ai/claude-code');
  const ceiling = /^<=(\d+\.\d+\.\d+)$/.exec(rule.allowedVersions)?.[1];
  assert.ok(ceiling, `the hold is ${rule.allowedVersions}, not a ceiling`);
  const parts = (/** @type {string} */ v) => v.split('.').map(Number);
  for (const pin of pins) {
    const [a, b] = [parts(String(pin.currentValue)), parts(ceiling)];
    const over = a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
    assert.ok(over <= 0, `${pin.currentValue} is past the hold at ${ceiling}`);
  }
});
