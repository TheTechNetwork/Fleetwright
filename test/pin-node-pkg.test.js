// Node's macOS package's pin, kept current by Renovate in two halves:
// Renovate moves NODE_VERSION in install/install.sh with the deb's and
// prereq.sh's (one custom manager, one pull request), and
// scripts/pin-node-pkg.mjs writes the package's SHA-256 from nodejs.org's
// SHASUMS256.txt, on a line naming the package it is the digest of.
//
//   node --test test/pin-node-pkg.test.js
//
// What it pins is installed as root on a Mac whose person says yes to it
// (offer_node_pkg), so a version that moved without its digest has to be a
// red pull request, not an installer that refuses the package on every Mac.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

import { readPin, writeNodePkgPin, shaLine, shasumsUrl, pkgName, digestIn } from '../scripts/pin-node-pkg.mjs';

const read = (/** @type {string} */ p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const SH = read('install/install.sh');
const config = JSON.parse(read('renovate.json'));

test('Renovate moves the version the installer fetches, with the Node the deb and prereq.sh carry', () => {
  const manager = config.customManagers.find((/** @type {any} */ m) => m.managerFilePatterns.some((/** @type {string} */ p) => new RegExp(p.slice(1, -1)).test('install/prereq.sh')));
  assert.ok(manager.managerFilePatterns.some((/** @type {string} */ p) => new RegExp(p.slice(1, -1)).test('install/install.sh')), 'the node-version manager does not read install.sh');
  const found = [...SH.matchAll(new RegExp(manager.matchStrings[0], 'g'))];
  assert.equal(found.length, 1, 'the manager finds no NODE_VERSION in install.sh, or more than one');
  assert.deepEqual([found[0].groups?.datasource, found[0].groups?.depName, found[0].groups?.versioning], ['node-version', 'node', 'node']);
  const { version } = readPin(SH);
  assert.equal(found[0].groups?.currentValue, version, 'Renovate would move a version the installer does not fetch');
  assert.equal(version, /^NODE_VERSION=(\S+)$/m.exec(read('install/deb/node.env'))?.[1], 'the Mac is offered a different Node from the one the deb ships');
  assert.match(SH, /"https:\/\/nodejs\.org\/dist\/v\$NODE_VERSION\/node-v\$NODE_VERSION\.pkg"/, 'the installer fetches something other than the pinned package');
  const workflow = read('.github/workflows/renovate-pin.yml');
  assert.match(workflow, /for script in [^\n]*\bpin-node-pkg\b/, 'the pin workflow does not run the script');
  assert.match(workflow, /git add -A [^\n]*\binstall\/install\.sh\b/, 'the pin workflow does not commit what the script wrote');
});

test('the pinned digest is the named version’s, and the installer reads it alone', () => {
  // What a Renovate pull request fails on until the script has run.
  const { version, sha256, pinnedAt } = readPin(SH);
  assert.equal(pinnedAt, version, `install.sh names Node ${version} and its digest is ${pinnedAt}'s: run \`node scripts/pin-node-pkg.mjs\` and commit what it writes`);
  const lines = SH.split('\n').filter((l) => /^NODE_(?:VERSION|PKG_SHA256|PKG_SIGNER)=/.test(l)).join('\n');
  const r = spawnSync('bash', ['-c', `${lines}\nprintf '%s|%s|%s' "$NODE_VERSION" "$NODE_PKG_SHA256" "$NODE_PKG_SIGNER"`], { encoding: 'utf8' });
  assert.equal(r.stdout, `${version}|${sha256}|Developer ID Installer: Node.js Foundation (HX7739G8FX)`);
  assert.equal(shasumsUrl(version), `https://nodejs.org/dist/v${version}/SHASUMS256.txt`);
});

test('the script reads one file’s line from SHASUMS256.txt, and writes the digest line and nothing else', () => {
  const sums = `${'a'.repeat(64)}  node-v9.9.9-darwin-arm64.tar.gz\n${'b'.repeat(64)}  node-v9.9.9.pkg\n${'c'.repeat(64)}  node-v9.9.9.pkg.sig\n`;
  assert.equal(digestIn(sums, pkgName('9.9.9')), 'b'.repeat(64));
  assert.equal(digestIn(sums, 'node-v1.0.0.pkg'), null);
  const out = writeNodePkgPin(SH, '9.9.9', 'b'.repeat(64));
  const before = SH.split('\n');
  assert.deepEqual(out.split('\n').filter((line, i) => line !== before[i]), [shaLine('9.9.9', 'b'.repeat(64))]);
  assert.throws(() => writeNodePkgPin('NOTHING=1\n', '9.9.9', 'b'.repeat(64)), /exactly one/);
  assert.throws(() => writeNodePkgPin(SH, 'latest', 'b'.repeat(64)), /three numbers/);
});
