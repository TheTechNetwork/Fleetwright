#!/usr/bin/env node
// Pins the digest of Homebrew's installer to the commit install/install.sh
// names (HOMEBREW_INSTALL_COMMIT), which is the half Renovate cannot write.
//
//   node scripts/pin-homebrew-install.mjs
//
// Renovate moves the commit to the head of Homebrew/install's main
// (renovate.json, github-digest); this fetches install.sh at that commit and
// rewrites the one line that holds its SHA-256, naming the commit it hashed,
// so a commit moved without this run is a test that says so
// (test/pin-homebrew-install.test.js). A file bigger than an installer has
// any reason to be is refused, and so is a commit younger than three days.
// Renovate already holds the update that long, dating the commit through
// github-digest, so its pull request should never meet this refusal; it is
// the second line, from the commit's own date, as pin-xo-installer's is. Set
// GITHUB_TOKEN to ask GitHub for it past the anonymous rate limit.
//
// What this pins runs with an administrator's sudo during a root install on
// a Mac (offer_homebrew in install.sh). The pull request that moves it says
// to read upstream's diff first; this script does not read it for you.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { SOAK_MS, soakLeft } from './pin-images.mjs';

const SOURCE = new URL('../install/install.sh', import.meta.url);

/** The repository the installer is fetched from, as install.sh's URL names it. */
export const REPOSITORY = 'Homebrew/install';

/** Homebrew's install.sh is tens of kilobytes; a megabyte is something else. */
export const MAX_FILE = 1024 * 1024;

/** @param {string} commit */
export const urlFor = (commit) => `https://raw.githubusercontent.com/${REPOSITORY}/${commit}/install.sh`;

/** The line that holds the digest, naming the commit it is the digest of. @param {string} commit @param {string} sha */
export const shaLine = (commit, sha) => `HOMEBREW_INSTALL_SHA256=${sha} # install.sh at ${commit}`;

/**
 * The commit install.sh names, and the commit its digest line was written
 * for. They differ between Renovate's commit and this script's run.
 *
 * @param {string} source
 */
export function readPin(source) {
  const commit = /^HOMEBREW_INSTALL_COMMIT=([0-9a-f]{40})$/m.exec(source)?.[1];
  const line = /^HOMEBREW_INSTALL_SHA256=([0-9a-f]{64}) # install\.sh at ([0-9a-f]{40})$/m.exec(source);
  if (!commit || !line) throw new Error('HOMEBREW_INSTALL_COMMIT and HOMEBREW_INSTALL_SHA256 are not where this script expects them in install.sh');
  return { commit, sha256: line[1], pinnedAt: line[2] };
}

/**
 * The source with the digest line rewritten for this commit, and nothing else
 * changed. Refuses a source that does not hold exactly one such line, rather
 * than write elsewhere or twice.
 *
 * @param {string} source @param {string} commit @param {string} sha
 */
export function writeHomebrewPin(source, commit, sha) {
  if (!/^[0-9a-f]{40}$/.test(commit) || !/^[0-9a-f]{64}$/.test(sha)) throw new Error('a commit is 40 hex digits and a SHA-256 is 64');
  const lines = [...source.matchAll(/^HOMEBREW_INSTALL_SHA256=.*$/gm)];
  if (lines.length !== 1) throw new Error(`install.sh has ${lines.length} HOMEBREW_INSTALL_SHA256 lines, and this script writes exactly one`);
  return source.replace(/^HOMEBREW_INSTALL_SHA256=.*$/m, shaLine(commit, sha));
}

/** @param {string} url */
async function get(url) {
  const token = process.env.GITHUB_TOKEN;
  let res = await fetch(url, { headers: token && url.startsWith('https://api.github.com/') ? { authorization: `Bearer ${token}` } : {} });
  // A token GitHub does not take is asked again without one: the commit is
  // public, and anonymous is only slower to run out.
  if (res.status === 401 && token) res = await fetch(url);
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res;
}

async function main() {
  const source = readFileSync(SOURCE, 'utf8');
  const { commit, pinnedAt } = readPin(source);
  if (pinnedAt === commit) {
    console.log(`${REPOSITORY} ${commit.slice(0, 7)}: already pinned`);
    return;
  }
  const info = await (await get(`https://api.github.com/repos/${REPOSITORY}/commits/${commit}`)).json();
  const at = new Date(info?.commit?.committer?.date || '');
  if (Number.isNaN(at.getTime())) throw new Error(`GitHub gave no date for ${commit}, so its soak cannot be told`);
  if (soakLeft(at, Date.now()) > 0) {
    throw new Error(`${commit.slice(0, 7)} was committed ${at.toUTCString()}, and is held for three days like everything else: run this again after ${new Date(at.getTime() + SOAK_MS).toUTCString()}`);
  }
  const bytes = Buffer.from(await (await get(urlFor(commit))).arrayBuffer());
  if (bytes.length > MAX_FILE) throw new Error(`install.sh is ${bytes.length} bytes at ${commit.slice(0, 7)}, more than an installer has any reason to be`);
  const sha = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(SOURCE, writeHomebrewPin(source, commit, sha));
  console.log(`${REPOSITORY} ${commit.slice(0, 7)}, committed ${at.toUTCString()}: install.sh ${bytes.length} bytes, ${sha}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((e) => {
    console.error(`pin-homebrew-install: ${e.message}`);
    process.exit(1);
  });
}
