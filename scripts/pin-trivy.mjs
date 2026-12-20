#!/usr/bin/env node
// Pins the digest of Trivy's release to the version scripts/trivy.mjs names
// (TRIVY_VERSION), which is the half Renovate cannot write.
//
//   node scripts/pin-trivy.mjs
//
// Renovate moves TRIVY_VERSION to a release of aquasecurity/trivy
// (renovate.json, github-releases); this reads that release's own checksum
// file, takes the line for the one archive CI downloads, and rewrites the one
// line that holds its SHA-256, naming the archive it is the digest of, so a
// version moved without this run is a test that says so (test/trivy.test.js).
//
// IT CHECKS THE DATES AGAIN, AND THIS IS THE TOOL TO DO IT FOR. In March 2026
// a malicious v0.69.4 was published as a real release and taken down about
// three hours later (GHSA-69fq-xp46-6x23). Renovate holds every update three
// days, dating the release through github-releases, so its pull request
// should never meet this refusal; it is the second line, as
// pin-homebrew-install's is, and it reads three dates where Renovate reads
// one: when the release was published, and when the archive and the
// checksum file were each last uploaded. A file swapped under an old
// release is young however old its release is. Set GITHUB_TOKEN to ask
// GitHub past the anonymous rate limit.
//
// AND IT ASKS TWO PARTIES FOR ONE DIGEST. The checksum file is the vendor's
// word, published with the release by the same pipeline. GitHub hashes every
// release asset itself as it is uploaded and says so in its API. Where it
// does, the two have to agree, or nothing is written.
//
// What this pins runs in CI with nothing it could write with and no token
// (.github/workflows/trivy.yml), and reads every file in the repository.

import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { SOAK_MS, soakLeft } from './pin-images.mjs';
import { digestIn } from './pin-node-pkg.mjs';
import { assetName } from './trivy.mjs';

const SOURCE = new URL('./trivy.mjs', import.meta.url);

/** The repository the release is fetched from, as trivy.mjs's address names it. */
export const REPOSITORY = 'aquasecurity/trivy';

/** The release's checksum file. @param {string} version */
export const checksumsName = (version) => `trivy_${version}_checksums.txt`;

/** @param {string} version */
export const checksumsUrl = (version) => `https://github.com/${REPOSITORY}/releases/download/v${version}/${checksumsName(version)}`;

/** @param {string} version */
export const releaseUrl = (version) => `https://api.github.com/repos/${REPOSITORY}/releases/tags/v${version}`;

/** The line that holds the digest, naming the archive it is the digest of. @param {string} version @param {string} sha */
export const shaLine = (version, sha) => `export const TRIVY_SHA256 = '${sha}'; // ${assetName(version)}`;

/**
 * The version trivy.mjs names, and the version its digest line was written
 * for. They differ between Renovate's commit and this script's run.
 *
 * @param {string} source
 */
export function readPin(source) {
  const version = /^export const TRIVY_VERSION = '(\d+\.\d+\.\d+)';$/m.exec(source)?.[1];
  const line = /^export const TRIVY_SHA256 = '([0-9a-f]{64})'; \/\/ trivy_(\d+\.\d+\.\d+)_Linux-64bit\.tar\.gz$/m.exec(source);
  if (!version || !line) throw new Error('TRIVY_VERSION and TRIVY_SHA256 are not where this script expects them in scripts/trivy.mjs');
  return { version, sha256: line[1], pinnedAt: line[2] };
}

/**
 * The source with the digest line rewritten for this version, and nothing
 * else changed. Refuses a source that does not hold exactly one such line.
 *
 * @param {string} source @param {string} version @param {string} sha
 */
export function writeTrivyPin(source, version, sha) {
  if (!/^\d+\.\d+\.\d+$/.test(version) || !/^[0-9a-f]{64}$/.test(sha)) throw new Error('a version is three numbers and a SHA-256 is 64 hex digits');
  const lines = [...source.matchAll(/^export const TRIVY_SHA256 = .*$/gm)];
  if (lines.length !== 1) throw new Error(`scripts/trivy.mjs has ${lines.length} TRIVY_SHA256 lines, and this script writes exactly one`);
  return source.replace(/^export const TRIVY_SHA256 = .*$/m, shaLine(version, sha));
}

/**
 * The youngest of a release's three dates: its publication, and the last
 * upload of the archive and of the checksum file. With GitHub's own digest
 * of the archive, where it gives one.
 *
 * @param {any} release GitHub's answer for the release @param {string} version
 * @returns {{ at: Date, digest: string|null }}
 */
export function newestOf(release, version) {
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const archive = assets.find((/** @type {any} */ a) => a?.name === assetName(version));
  const sums = assets.find((/** @type {any} */ a) => a?.name === checksumsName(version));
  if (!archive || !sums) throw new Error(`release v${version} of ${REPOSITORY} does not hold both ${assetName(version)} and ${checksumsName(version)}`);
  const dates = [release.published_at, archive.updated_at, sums.updated_at].map((d) => new Date(d || ''));
  if (dates.some((d) => Number.isNaN(d.getTime()))) throw new Error(`GitHub gave no date for release v${version} or for one of its two files, so its soak cannot be told`);
  const at = new Date(Math.max(...dates.map((d) => d.getTime())));
  const said = typeof archive.digest === 'string' ? /^sha256:([0-9a-f]{64})$/.exec(archive.digest)?.[1] ?? null : null;
  return { at, digest: said };
}

/**
 * The source pinned to the version it names, or the reason it cannot be yet.
 *
 * @param {string} source
 * @param {{ fetch?: typeof globalThis.fetch, now?: number, token?: string }} [o]
 * @returns {Promise<{ source: string, said: string }>}
 */
export async function pin(source, { fetch = globalThis.fetch, now = Date.now(), token = process.env.GITHUB_TOKEN } = {}) {
  const { version, pinnedAt } = readPin(source);
  if (pinnedAt === version) return { source, said: `${assetName(version)}: already pinned` };
  const get = async (/** @type {string} */ url) => {
    let res = await fetch(url, { headers: token && url.startsWith('https://api.github.com/') ? { authorization: `Bearer ${token}` } : {} });
    // A token GitHub does not take is asked again without one: the release
    // is public, and anonymous is only slower to run out.
    if (res.status === 401 && token) res = await fetch(url);
    if (!res.ok) throw new Error(`${url} answered ${res.status}`);
    return res;
  };
  const { at, digest } = newestOf(await (await get(releaseUrl(version))).json(), version);
  if (soakLeft(at, now) > 0) {
    throw new Error(`v${version}, or one of its two files, is from ${at.toUTCString()}, and is held for three days like everything else: run this again after ${new Date(at.getTime() + SOAK_MS).toUTCString()}`);
  }
  const sha = digestIn(await (await get(checksumsUrl(version))).text(), assetName(version));
  if (!sha) throw new Error(`${checksumsUrl(version)} lists no ${assetName(version)}`);
  if (digest && digest !== sha) {
    throw new Error(`${assetName(version)}: the release's checksum file says ${sha} and GitHub's own digest of the file is ${digest}. Nothing was written; this one is a person's to read.`);
  }
  return { source: writeTrivyPin(source, version, sha), said: `${assetName(version)}, last touched ${at.toUTCString()}: ${sha}${digest ? ', which GitHub\u2019s own digest agrees with' : ''}` };
}

async function main() {
  const source = readFileSync(SOURCE, 'utf8');
  const out = await pin(source);
  if (out.source !== source) writeFileSync(SOURCE, out.source);
  console.log(out.said);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((e) => {
    console.error(`pin-trivy: ${e.message}`);
    process.exit(1);
  });
}
