#!/usr/bin/env node
// Pins the Gradle wrapper's distributionSha256Sum to the distribution its
// distributionUrl names, which is the half Renovate does not write here.
//
//   node scripts/pin-gradle-wrapper.mjs
//
// Renovate's gradle-wrapper manager moves the version in distributionUrl.
// It writes the checksum beside it only when it may run the wrapper task,
// and whether it may is `allowedUnsafeExecutions`, an option of the Renovate
// host's own config that renovate.json cannot set. The hosted Mend app does
// not allow it, so #2087 arrived with 9.9.4's address and 9.9.3's checksum,
// and the wrapper refused the download ("Verification of Gradle distribution
// failed!"): the Android build and CodeQL's java-kotlin analysis were red
// until a person wrote the line.
//
// This reads the address, refuses anything that is not a Gradle distribution
// on services.gradle.org over https, fetches Gradle's own `<zip>.sha256` and
// rewrites the one checksum line when it differs. Nothing else in the file
// is touched. The jar and the two gradlew scripts are not regenerated: the
// wrapper task is what writes those, and on 9.9.3 to 9.9.4 it wrote them byte
// for byte as they were. A release that changes them is the Android build's
// to notice, as it noticed this.
//
// There is no soak check of its own here, unlike pin-images: Gradle's
// datasource dates every release, so Renovate has held the version for its
// three days before this branch exists. A .sha256 that cannot be fetched, or
// is not a SHA-256, is a failure with the address in it, never a file left
// as it was with nothing said.

import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const PROPERTIES = new URL('../apps/android/gradle/wrapper/gradle-wrapper.properties', import.meta.url);

/** How long Gradle's checksum file may take before this gives up and says so. */
const TIMEOUT_MS = 30_000;

/**
 * A Gradle distribution, as the wrapper task writes its address: https, on
 * services.gradle.org, under /distributions/, a bin or all zip. Anything else
 * is somebody else's file, and its checksum file is somebody else's word.
 */
export const DISTRIBUTION = /^https:\/\/services\.gradle\.org\/distributions\/gradle-\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.]+)*-(?:bin|all)\.zip$/;

/**
 * The address and checksum the properties hold. The address is unescaped as
 * a properties file escapes it (`https\://`). Refuses a file without exactly
 * one of each, or an address that is not Gradle's.
 *
 * @param {string} source
 */
export function readWrapper(source) {
  const urls = [...source.matchAll(/^distributionUrl=(.*)$/gm)];
  const sums = [...source.matchAll(/^distributionSha256Sum=(.*)$/gm)];
  if (urls.length !== 1 || sums.length !== 1) {
    throw new Error(`gradle-wrapper.properties has ${urls.length} distributionUrl and ${sums.length} distributionSha256Sum lines, and this script reads exactly one of each`);
  }
  const url = urls[0][1].trim().replace(/\\([:=])/g, '$1');
  if (!DISTRIBUTION.test(url)) throw new Error(`${url} is not a Gradle distribution on https://services.gradle.org/distributions/, so its checksum is not Gradle's to give`);
  return { url, sum: sums[0][1].trim() };
}

/**
 * The source with the checksum line rewritten, and nothing else changed.
 *
 * @param {string} source @param {string} sum
 */
export function writeWrapperSum(source, sum) {
  if (!/^[0-9a-f]{64}$/.test(sum)) throw new Error('a SHA-256 is 64 lowercase hex digits');
  return source.replace(/^distributionSha256Sum=.*$/m, `distributionSha256Sum=${sum}`);
}

/** Gradle's own checksum for the distribution at `url`. @param {string} url */
async function fetchSum(url) {
  const at = `${url}.sha256`;
  let res;
  try {
    res = await fetch(at, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw new Error(`${at} could not be fetched: ${/** @type {Error} */ (e).message}`);
  }
  if (!res.ok) throw new Error(`${at} answered ${res.status}`);
  // services.gradle.org redirects to downloads.gradle.org; one that ends
  // anywhere but https is not taken.
  if (res.url && new URL(res.url).protocol !== 'https:') throw new Error(`${at} was redirected to ${res.url}, which is not https`);
  const body = (await res.text()).trim();
  if (!/^[0-9a-f]{64}$/.test(body)) throw new Error(`${at} did not answer with a SHA-256: ${JSON.stringify(body.slice(0, 80))}`);
  return body;
}

/**
 * What the properties should say: the source with Gradle's checksum for its
 * distribution, `changed` when that differs from the one written there.
 *
 * @param {string} source
 */
export async function pinGradleWrapper(source) {
  const { url, sum: written } = readWrapper(source);
  const sum = await fetchSum(url);
  if (sum === written) return { source, url, sum, changed: false };
  return { source: writeWrapperSum(source, sum), url, sum, changed: true };
}

async function main() {
  const source = readFileSync(PROPERTIES, 'utf8');
  const pinned = await pinGradleWrapper(source);
  const name = pinned.url.slice(pinned.url.lastIndexOf('/') + 1);
  if (!pinned.changed) {
    console.log(`${name}: already pinned`);
    return;
  }
  writeFileSync(PROPERTIES, pinned.source);
  console.log(`${name}: distributionSha256Sum ${pinned.sum}, from ${pinned.url}.sha256`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((e) => {
    console.error(`pin-gradle-wrapper: ${e.message}`);
    process.exit(1);
  });
}
