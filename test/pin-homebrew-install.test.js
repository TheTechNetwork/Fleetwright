// Homebrew's installer's pin, kept current by Renovate in two halves:
// Renovate moves HOMEBREW_INSTALL_COMMIT in install/install.sh to the head of
// Homebrew/install's main (github-digest), and scripts/pin-homebrew-install.mjs
// writes the SHA-256 of install.sh at it, on a line naming the commit it
// hashed (renovate.json's custom manager says why it cannot).
//
//   node --test test/pin-homebrew-install.test.js
//
// What it pins runs with an administrator's sudo during a root install on a
// Mac that takes the installer's offer of Homebrew (offer_homebrew), so a
// commit that moved without its digest has to be a red pull request, not an
// installer that refuses every Mac it is offered on.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

import { readPin, writeHomebrewPin, shaLine, urlFor, REPOSITORY, MAX_FILE } from '../scripts/pin-homebrew-install.mjs';

const read = (/** @type {string} */ p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const SH = read('install/install.sh');
const config = JSON.parse(read('renovate.json'));

test('Renovate can see Homebrew’s installer’s commit, and it is the one the installer fetches', () => {
  // The one manager of install.sh's that reads Homebrew's commit: the Node
  // manager reads the file too, for NODE_VERSION (test/pin-node-pkg.test.js).
  const managers = config.customManagers.filter((/** @type {any} */ m) => m.managerFilePatterns.some((/** @type {string} */ p) => new RegExp(p.slice(1, -1)).test('install/install.sh'))
    && m.matchStrings.some((/** @type {string} */ r) => r.includes('HOMEBREW_INSTALL_COMMIT')));
  assert.equal(managers.length, 1, 'renovate.json does not read Homebrew’s commit in install/install.sh');
  const m = new RegExp(managers[0].matchStrings[0]).exec(SH);
  assert.ok(m?.groups, 'the custom manager matches nothing in install.sh');
  assert.deepEqual([m.groups.datasource, m.groups.packageName, m.groups.currentValue], ['github-digest', REPOSITORY, 'main']);
  // Renovate writes the name into its commit subject; commitlint stops at 80.
  const subject = `chore(deps): update ${m.groups.depName} digest to ${m.groups.currentDigest.slice(0, 7)}`;
  assert.ok(subject.length <= 80, `Renovate's subject for the installer would be ${subject.length} characters: ${subject}`);
  assert.equal(m.groups.currentDigest, readPin(SH).commit, 'Renovate would move a commit the installer does not fetch');
  assert.match(SH, /\/Homebrew\/install\/\$HOMEBREW_INSTALL_COMMIT\/install\.sh"/, 'the installer fetches something other than the pinned commit');
  // Held for its soak by Renovate itself, which test/renovate-pins.test.js
  // holds for every pin; the pull request says what pins it.
  const rule = config.packageRules.find((/** @type {any} */ r) => r.matchDepNames?.includes(m.groups?.depName));
  assert.deepEqual(rule?.matchDatasources, ['github-digest'], 'the rule for the installer\u2019s pull request does not reach it');
  assert.match(rule.prBodyNotes.join('\n'), /node scripts\/pin-homebrew-install\.mjs/);
  // What has to be read before a script that runs with an admin's sudo is
  // pinned: upstream's diff, linked, because no workflow reads it.
  assert.ok(rule.prBodyNotes.join('\n').includes(`https://github.com/${REPOSITORY}/compare/{{{currentDigest}}}...{{{newDigest}}}`), 'the pull request does not link what changed upstream');
  // And the pin workflow runs the script and commits what it writes there.
  const workflow = read('.github/workflows/renovate-pin.yml');
  assert.match(workflow, /for script in [^\n]*\bpin-homebrew-install\b/, 'the pin workflow does not run the script');
  assert.match(workflow, /git add -A [^\n]*\binstall\/install\.sh\b/, 'the pin workflow does not commit what the script wrote');
});

test('the pinned digest is the named commit’s', () => {
  // What a Renovate pull request fails on until the script has run.
  const { commit, sha256, pinnedAt } = readPin(SH);
  assert.equal(pinnedAt, commit, `install.sh names ${commit.slice(0, 7)} and its digest is ${pinnedAt.slice(0, 7)}'s: run \`node scripts/pin-homebrew-install.mjs\` and commit what it writes`);
  assert.match(sha256, /^[0-9a-f]{64}$/);
  // And the installer reads the digest alone: the commit it names rides in a
  // comment bash drops, so the comparison in offer_homebrew sees 64 digits.
  const lines = SH.split('\n').filter((l) => /^HOMEBREW_INSTALL_(?:COMMIT|SHA256)=/.test(l)).join('\n');
  const r = spawnSync('bash', ['-c', `${lines}\nprintf '%s %s' "$HOMEBREW_INSTALL_COMMIT" "$HOMEBREW_INSTALL_SHA256"`], { encoding: 'utf8' });
  assert.equal(r.stdout, `${commit} ${sha256}`);
  assert.equal(urlFor(commit), `https://raw.githubusercontent.com/Homebrew/install/${commit}/install.sh`, 'the script hashes another address than the installer fetches');
  assert.equal(MAX_FILE, 1024 * 1024);
});

test('the script writes the digest line and nothing else', () => {
  const commit = 'f'.repeat(40);
  const sha = '0'.repeat(64);
  const out = writeHomebrewPin(SH, commit, sha);
  const before = SH.split('\n');
  const changed = out.split('\n').filter((line, i) => line !== before[i]);
  assert.deepEqual(changed, [shaLine(commit, sha)]);
  assert.deepEqual(readPin(out), { commit: readPin(SH).commit, sha256: sha, pinnedAt: commit });
  assert.throws(() => writeHomebrewPin('NOTHING=1\n', commit, sha), /exactly one/, 'a source with no digest line was written');
  assert.throws(() => writeHomebrewPin(`${SH}\n${shaLine(commit, sha)}\n`, commit, sha), /exactly one/, 'a second digest line was left for the installer to read instead');
  assert.throws(() => writeHomebrewPin(SH, 'HEAD', sha), /40 hex/, 'a branch name was written as a commit');
});
