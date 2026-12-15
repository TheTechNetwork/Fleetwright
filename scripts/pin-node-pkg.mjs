#!/usr/bin/env node
// Pins the digest of Node's macOS package to the version install/install.sh
// names (NODE_VERSION), which is the half Renovate cannot write.
//
//   node scripts/pin-node-pkg.mjs
//
// Renovate moves NODE_VERSION in install/install.sh with install/deb/node.env
// and install/prereq.sh (renovate.json, the node-version manager); this reads
// node-v<version>.pkg's line from nodejs.org's SHASUMS256.txt for that version
// and rewrites the one line that holds it, naming the package it is the
// digest of, so a version moved without this run is a test that says so
// (test/pin-node-pkg.test.js).
//
// What this pins is installed as root on a Mac whose person says yes to it
// (offer_node_pkg in install.sh), which also checks Apple's signature on it.
// No soak of its own: Renovate holds a Node release three days unless it is a
// security release, which is the one kind that should not wait
// (renovate.json, vulnerabilityAlerts).

import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const SOURCE = new URL('../install/install.sh', import.meta.url);

/** The package's file name for a version. @param {string} version */
export const pkgName = (version) => `node-v${version}.pkg`;

/** Where its digest is published. @param {string} version */
export const shasumsUrl = (version) => `https://nodejs.org/dist/v${version}/SHASUMS256.txt`;

/** The line that holds the digest, naming the package it is the digest of. @param {string} version @param {string} sha */
export const shaLine = (version, sha) => `NODE_PKG_SHA256=${sha} # ${pkgName(version)}`;

/**
 * The version install.sh names, and the version its digest line was written for.
 *
 * @param {string} source
 */
export function readPin(source) {
  const version = /^NODE_VERSION=(\d+\.\d+\.\d+)$/m.exec(source)?.[1];
  const line = /^NODE_PKG_SHA256=([0-9a-f]{64}) # node-v(\d+\.\d+\.\d+)\.pkg$/m.exec(source);
  if (!version || !line) throw new Error('NODE_VERSION and NODE_PKG_SHA256 are not where this script expects them in install.sh');
  return { version, sha256: line[1], pinnedAt: line[2] };
}

/**
 * The digest of one file in a SHASUMS256.txt, or null.
 *
 * @param {string} shasums @param {string} file
 */
export function digestIn(shasums, file) {
  for (const line of String(shasums).split('\n')) {
    const m = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line.trim());
    if (m && m[2] === file) return m[1];
  }
  return null;
}

/**
 * The source with the digest line rewritten for this version, and nothing
 * else changed. Refuses a source that does not hold exactly one such line.
 *
 * @param {string} source @param {string} version @param {string} sha
 */
export function writeNodePkgPin(source, version, sha) {
  if (!/^\d+\.\d+\.\d+$/.test(version) || !/^[0-9a-f]{64}$/.test(sha)) throw new Error('a version is three numbers and a SHA-256 is 64 hex digits');
  const lines = [...source.matchAll(/^NODE_PKG_SHA256=.*$/gm)];
  if (lines.length !== 1) throw new Error(`install.sh has ${lines.length} NODE_PKG_SHA256 lines, and this script writes exactly one`);
  return source.replace(/^NODE_PKG_SHA256=.*$/m, shaLine(version, sha));
}

async function main() {
  const source = readFileSync(SOURCE, 'utf8');
  const { version, pinnedAt } = readPin(source);
  if (pinnedAt === version) {
    console.log(`${pkgName(version)}: already pinned`);
    return;
  }
  const res = await fetch(shasumsUrl(version));
  if (!res.ok) throw new Error(`${shasumsUrl(version)} answered ${res.status}`);
  const sha = digestIn(await res.text(), pkgName(version));
  if (!sha) throw new Error(`${shasumsUrl(version)} lists no ${pkgName(version)}`);
  writeFileSync(SOURCE, writeNodePkgPin(source, version, sha));
  console.log(`${pkgName(version)}: ${sha}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((e) => {
    console.error(`pin-node-pkg: ${e.message}`);
    process.exit(1);
  });
}
