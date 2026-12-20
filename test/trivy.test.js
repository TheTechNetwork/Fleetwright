// Trivy beside Renovate (scripts/trivy.mjs, scripts/pin-trivy.mjs,
// .github/workflows/trivy.yml). Asked for in so many words: "We should use
// trivy side by side with renovate".
//
//   node --test test/trivy.test.js
//
// What is held here is what a scanner that reads every file in the
// repository has to be trusted for, and what a pull request is failed for:
//
//   * the release CI downloads is the one whose digest is pinned, and a
//     download that is anything else is refused before it is unpacked. In
//     March 2026 the tags of Aqua's actions were moved to commits that stole
//     secrets and a malicious v0.69.4 was a real release for three hours
//     (GHSA-69fq-xp46-6x23), so "the version moved and the digest did not"
//     and "a tag crept into the workflow" are the two regressions that count;
//   * no job that runs it can write anything or is handed a token;
//   * a pull request fails for a critical or high finding with a fix that it
//     brings, and for nothing that was there before it.
//
// The scans themselves need the binary and its database, and run in the
// workflow; what a real scan found is in the pull request that added this.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { load } from 'js-yaml';

import { TRIVY_VERSION, TRIVY_SHA256, IGNORE_FILE, IMAGE_TARGETS, assetName, assetUrl, blocks, findings, install, introduced, summarise, targetsTouched } from '../scripts/trivy.mjs';
import { REPOSITORY, checksumsName, checksumsUrl, pin, readPin, releaseUrl, shaLine, writeTrivyPin } from '../scripts/pin-trivy.mjs';

const read = (/** @type {string} */ p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const SCRIPT = read('scripts/trivy.mjs');
const WORKFLOW_TEXT = read('.github/workflows/trivy.yml');
const WORKFLOW = /** @type {any} */ (load(WORKFLOW_TEXT));
/** @type {Array<[string, any]>} */
const JOBS = Object.entries(WORKFLOW.jobs);
/** Every step of every job, with the job it is in. */
const STEPS = JOBS.flatMap(([job, j]) => (j.steps ?? []).map((/** @type {any} */ step) => ({ job, step })));
/** The jobs that have the binary: the ones that install it. */
const RUNS_TRIVY = JOBS.filter(([, j]) => (j.steps ?? []).some((/** @type {any} */ s) => /scripts\/trivy\.mjs install\b/.test(s.run ?? ''))).map(([name]) => name);

test('the pinned digest is the named version’s, and the download is that release’s file', () => {
  // What a Renovate pull request fails on until scripts/pin-trivy.mjs has run.
  const { version, sha256, pinnedAt } = readPin(SCRIPT);
  assert.equal(pinnedAt, version, `scripts/trivy.mjs names Trivy ${version} and its digest is ${pinnedAt}'s: run \`node scripts/pin-trivy.mjs\` and commit what it writes`);
  assert.deepEqual([TRIVY_VERSION, TRIVY_SHA256], [version, sha256], 'the pin script reads another pin than the one the installer checks');
  // One release, named by version: the archive and the checksum file the
  // digest is read from are both under it, and neither address has a name
  // in it that can come to mean another release.
  const release = `https://github.com/${REPOSITORY}/releases/download/v${version}/`;
  assert.equal(assetUrl(version), `${release}trivy_${version}_Linux-64bit.tar.gz`);
  assert.equal(checksumsUrl(version), `${release}trivy_${version}_checksums.txt`);
});

test('a download that is not the pinned archive is refused, and nothing is unpacked', async () => {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), 'fw-trivy-')), 'bin');
  try {
    /** @type {string[]} */
    const asked = [];
    const serve = (/** @type {Response} */ res) => /** @type {any} */ (async (/** @type {string} */ url) => { asked.push(url); return res; });
    // Some other archive, which is what a moved tag or a swapped file is.
    await assert.rejects(install(dir, { fetch: serve(new Response(Buffer.from('not the release'))) }), (/** @type {Error} */ e) => {
      assert.match(e.message, /is not the file this repository pinned/);
      assert.ok(e.message.includes(TRIVY_SHA256), 'the refusal does not say which digest it wanted');
      return true;
    });
    assert.equal(existsSync(dir), false, 'something was written before the digest was checked');
    await assert.rejects(install(dir, { fetch: serve(new Response('gone', { status: 404 })) }), /answered 404/);
    assert.deepEqual(asked, [assetUrl(TRIVY_VERSION), assetUrl(TRIVY_VERSION)], 'it asked for something other than the pinned release');
  } finally {
    rmSync(path.dirname(dir), { recursive: true, force: true });
  }
});

test('the pin script writes the digest line alone, once the release is three days old and GitHub agrees', async () => {
  const next = '9.9.9';
  const sha = 'b'.repeat(64);
  // Renovate's commit: the version moved, the digest line still the old one's.
  const start = readPin(SCRIPT);
  const moved = SCRIPT.replace(/^export const TRIVY_VERSION = .*$/m, `export const TRIVY_VERSION = '${next}';`);
  assert.deepEqual(readPin(moved), { version: next, sha256: start.sha256, pinnedAt: start.pinnedAt });
  const NOW = Date.parse('2026-12-19T12:00:00Z');
  const OLD = '2026-12-01T10:54:41Z';
  /**
   * A stand-in GitHub: the release as its API describes it, and its
   * checksum file.
   * @param {{ published?: string, archive?: string, sums?: string, digest?: string|null }} [o]
   */
  const github = ({ published = OLD, archive = OLD, sums = OLD, digest = `sha256:${sha}` } = {}) => {
    /** @type {string[]} */
    const asked = [];
    const fetch = /** @type {any} */ (async (/** @type {string} */ url) => {
      asked.push(url);
      if (url === releaseUrl(next)) {
        return Response.json({ tag_name: `v${next}`, published_at: published, assets: [
          { name: assetName(next), updated_at: archive, ...(digest ? { digest } : {}) },
          { name: checksumsName(next), updated_at: sums },
        ] });
      }
      if (url === checksumsUrl(next)) return new Response(`${'a'.repeat(64)}  trivy_${next}_Linux-ARM64.tar.gz\n${sha}  ${assetName(next)}\n`);
      return new Response('Not Found', { status: 404 });
    });
    return { fetch, asked };
  };

  const ok = await pin(moved, { ...github(), now: NOW, token: '' });
  const before = moved.split('\n');
  assert.deepEqual(ok.source.split('\n').filter((line, i) => line !== before[i]), [shaLine(next, sha)], 'more than the digest line was written');
  assert.deepEqual(readPin(ok.source), { version: next, sha256: sha, pinnedAt: next });

  // A release published this morning, which is what v0.69.4 was for the
  // three hours it existed.
  await assert.rejects(pin(moved, { ...github({ published: '2026-12-19T09:00:00Z' }), now: NOW, token: '' }), /held for three days.*run this again after Tue, 22 Dec 2026 09:00:00 GMT/);
  // An old release with a file uploaded again yesterday: the release's date
  // is the one Renovate reads, and it says nothing about that.
  await assert.rejects(pin(moved, { ...github({ archive: '2026-12-18T12:00:00Z' }), now: NOW, token: '' }), /held for three days/);
  await assert.rejects(pin(moved, { ...github({ sums: '2026-12-18T12:00:00Z' }), now: NOW, token: '' }), /held for three days/);
  // The vendor's checksum file and GitHub's own digest of the archive name
  // different files.
  await assert.rejects(pin(moved, { ...github({ digest: `sha256:${'c'.repeat(64)}` }), now: NOW, token: '' }), /GitHub's own digest of the file is c{64}\. Nothing was written/);
  // Already pinned asks nobody anything.
  const idle = github();
  assert.equal((await pin(ok.source, { fetch: idle.fetch, now: NOW, token: '' })).source, ok.source);
  assert.deepEqual(idle.asked, []);

  assert.throws(() => writeTrivyPin('NOTHING = 1\n', next, sha), /exactly one/);
  assert.throws(() => writeTrivyPin(SCRIPT, 'latest', sha), /three numbers/, 'a name that moves was written as a version');
});

test('Renovate’s pull request for Trivy says what pins it, and the pin workflow does', () => {
  // That Renovate reads the version at all is in test/renovate-pins.test.js,
  // with every other pin a custom manager moves.
  const config = JSON.parse(read('renovate.json'));
  const rule = config.packageRules.find((/** @type {any} */ r) => r.matchDepNames?.includes(REPOSITORY));
  assert.deepEqual(rule?.matchDatasources, ['github-releases'], 'no rule reaches Trivy’s pull request');
  assert.match(rule.prBodyNotes.join('\n'), /node scripts\/pin-trivy\.mjs/);
  assert.equal(rule.automerge, undefined, 'the tool that reads every file here is merged by a person');
  const workflow = read('.github/workflows/renovate-pin.yml');
  assert.match(workflow, /for script in [^\n]*\bpin-trivy\b/, 'the pin workflow does not run the script');
  assert.match(workflow, /git add -A [^\n]*\bscripts\/trivy\.mjs\b/, 'the pin workflow does not commit what the script wrote');
});

test('nothing the workflow runs is named by something that can move', () => {
  const uses = STEPS.filter(({ step }) => step.uses).map(({ job, step }) => `${job}: ${step.uses}`);
  assert.ok(uses.length >= 8, 'the workflow was not read');
  // A full commit, of one of GitHub's own actions. Not a tag and not a
  // branch, both of which are names somebody can point elsewhere; and no
  // action of Aqua's, whose every tag but one was pointed elsewhere.
  for (const u of uses) assert.match(u, /^[\w-]+: (actions|github)\/[\w./-]+@[0-9a-f]{40}$/, u);
  // With the version beside it, which is what Renovate moves the commit by
  // and what a reader checks the commit against.
  const lines = WORKFLOW_TEXT.split('\n').filter((l) => /^\s*(- )?uses:/.test(l));
  assert.equal(lines.length, uses.length);
  for (const l of lines) assert.match(l, /@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, l.trim());
  for (const [name, job] of JOBS) {
    assert.match(String(job['runs-on']), /^ubuntu-\d+\.\d+$/, `${name} runs on a label that is not a numbered Linux image`);
    assert.equal(job.container, undefined, `${name} runs in an image this file would have to name`);
    assert.equal(job.services, undefined, name);
  }
  // Trivy arrives one way: the script that checks its digest. Nothing here
  // fetches or installs anything else by hand.
  const scripts = STEPS.filter(({ step }) => step.run).map(({ job, step }) => `${job}: ${step.run}`);
  for (const s of scripts) assert.doesNotMatch(s, /\b(curl|wget|npx|npm (i|install|exec)|pip|docker (pull|run)|brew|apt(-get)?)\b|@latest|aquasecurity/, s);
  assert.deepEqual(RUNS_TRIVY, ['repository', 'image']);
});

test('no job that runs Trivy can write or is handed a token, and the upload never has the binary', () => {
  assert.deepEqual(WORKFLOW.permissions, { contents: 'read' });
  for (const name of RUNS_TRIVY) {
    const job = WORKFLOW.jobs[name];
    assert.equal(job.permissions, undefined, `${name} runs Trivy with more than the workflow's \`contents: read\``);
    for (const step of job.steps) {
      assert.doesNotMatch(JSON.stringify(step.env ?? {}) + JSON.stringify(step.with ?? {}), /github\.token|secrets\.|GITHUB_TOKEN|GH_TOKEN/, `${name} hands a step a token`);
      if (/^actions\/checkout@/.test(step.uses ?? '')) assert.equal(step.with?.['persist-credentials'], false, `${name}'s checkout leaves its token in .git/config`);
    }
  }
  // Whoever can write: the upload to code scanning, and the cache's
  // housekeeping. Neither installs Trivy; the upload runs no script at all.
  const writers = JOBS.filter(([, j]) => Object.values(j.permissions ?? {}).includes('write')).map(([name, j]) => [name, j.permissions]);
  assert.deepEqual(writers, [
    ['report', { contents: 'read', 'security-events': 'write' }],
    ['prune', { actions: 'write' }],
  ]);
  assert.deepEqual(WORKFLOW.jobs.report.steps.filter((/** @type {any} */ s) => s.run), []);
  // A fork's pull request runs this as it is: the event that carries no
  // secrets, none asked for anywhere, and no upload with a token that
  // cannot make one.
  assert.deepEqual(Object.keys(WORKFLOW.on).sort(), ['merge_group', 'pull_request', 'push', 'schedule', 'workflow_dispatch']);
  assert.doesNotMatch(WORKFLOW_TEXT.replace(/^\s*#.*$/gm, ''), /secrets\.|pull_request_target/);
  assert.match(WORKFLOW.jobs.report.if, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  // And the pull request trigger is unfiltered, so the one stable check can
  // be required: it answers for every job here, on every pull request.
  assert.equal(WORKFLOW.on.pull_request, null);
  assert.equal(WORKFLOW.jobs.gate.name, 'Trivy passed');
  assert.equal(WORKFLOW.jobs.gate.if, 'always()');
  assert.deepEqual([...WORKFLOW.jobs.gate.needs].sort(), JOBS.map(([name]) => name).filter((n) => n !== 'gate').sort());
});

// A report as Trivy 0.77.0 writes one, cut down to the fields read.
const vuln = (/** @type {string} */ id, /** @type {string} */ pkg, /** @type {string} */ installed, /** @type {string} */ severity, /** @type {string} */ fixed = '') => ({
  VulnerabilityID: id, PkgName: pkg, InstalledVersion: installed, Severity: severity, Status: fixed ? 'fixed' : 'affected', ...(fixed ? { FixedVersion: fixed } : {}),
});
const lockfile = (/** @type {any[]} */ ...v) => ({ Target: 'package-lock.json', Class: 'lang-pkgs', Type: 'npm', Vulnerabilities: v });
const containerfile = (/** @type {any[]} */ ...m) => ({ Target: 'worker/Containerfile', Class: 'config', Type: 'dockerfile', Misconfigurations: m });
const env = (/** @type {string} */ name, status = 'FAIL') => ({
  ID: 'DS-0031', Severity: 'CRITICAL', Status: status, Title: 'Secrets passed via `build-args` or envs or copied secret files',
  Message: `Possible exposure of secret env "${name}" in ENV`, Resolution: 'Use secret mount', CauseMetadata: { StartLine: 105, EndLine: 137 },
});
const LODASH = vuln('CVE-2021-23337', 'lodash', '4.17.20', 'HIGH', '4.17.21');

test('a pull request fails for a critical or high finding with a fix that it brings, and for nothing else', () => {
  /** @param {any[]} before @param {any[]} after */
  const failing = (before, after) => introduced(findings({ Results: before }), findings({ Results: after })).filter(blocks).map((f) => f.id);
  for (const [why, before, after, want] of /** @type {Array<[string, any[], any[], string[]]>} */ ([
    ['what main already has blocks nobody, whatever its severity', [lockfile(LODASH), containerfile(env('A_SECRET'))], [lockfile(LODASH), containerfile(env('A_SECRET'))], []],
    ['a lockfile the change adds a vulnerable package to', [lockfile()], [lockfile(LODASH)], ['CVE-2021-23337']],
    ['no fix published: reported, and not the pull request’s to solve', [], [lockfile(vuln('CVE-2026-1', 'left-pad', '1.0.0', 'CRITICAL'))], []],
    ['medium, with a fix: reported', [], [lockfile(vuln('CVE-2020-28500', 'lodash', '4.17.20', 'MEDIUM', '4.17.21'))], []],
    ['moved to a version that is still vulnerable: the change is touching it', [lockfile(LODASH)], [lockfile(vuln('CVE-2021-23337', 'lodash', '4.17.19', 'HIGH', '4.17.21'))], ['CVE-2021-23337']],
    ['the same package in a second lockfile is a second finding', [lockfile(LODASH)], [lockfile(LODASH), { ...lockfile(LODASH), Target: 'worker/package-lock.json' }], ['CVE-2021-23337']],
    // The six ENV lines Trivy reads as secrets on main today share a rule
    // and a line range; a seventh is new, and the six stay as they were.
    ['one more of a misconfiguration main has six of', [containerfile(env('A_SECRET'))], [containerfile(env('A_SECRET'), env('B_SECRET'))], ['DS-0031']],
    ['the same finding twice where it was once', [containerfile(env('A_SECRET'))], [containerfile(env('A_SECRET'), env('A_SECRET'))], ['DS-0031']],
    ['a check that passed is not a finding', [], [containerfile(env('A_SECRET', 'PASS'))], []],
    ['a committed secret', [], [{ Target: 'docs/setup.md', Class: 'secret', Secrets: [{ RuleID: 'github-pat', Severity: 'CRITICAL', Title: 'GitHub Personal Access Token', Match: 'token: ********' }] }], ['github-pat']],
    ['a fix that takes a finding away fails nothing', [lockfile(LODASH)], [lockfile()], []],
  ])) {
    assert.deepEqual(failing(before, after), want, why);
  }
  // Lines move when anything above them does, and a finding that only moved
  // down its file is not one the change brought.
  const moved = { ...env('A_SECRET'), CauseMetadata: { StartLine: 205, EndLine: 237 } };
  assert.deepEqual(failing([containerfile(env('A_SECRET'))], [containerfile(moved)]), []);
});

test('the summary says what fails, what has no fix yet, and how much it left out', () => {
  const chromium = Array.from({ length: 50 }, (_, i) => vuln(`CVE-2026-${1000 + i}`, 'chromium-common', '156.0.1', 'HIGH', '156.0.2'));
  const image = { Target: 'session (debian 13.8)', Class: 'os-pkgs', Type: 'debian', Packages: [{ Name: 'chromium-common', SrcName: 'chromium' }], Vulnerabilities: [...chromium, vuln('CVE-2026-9', 'libxml2', '2.9.14', 'CRITICAL')] };
  const text = summarise('Trivy: an image', findings({ Results: [image] }));
  assert.match(text, /\| `session \(debian 13\.8\)` \| vulnerability \| 1 \| 50 \| 0 \| 0 \| 0 \| 50 \|/);
  // Fifty CVEs in one package are one row, under the name of its source.
  assert.match(text, /\| chromium 156\.0\.1 \| 50 \| 156\.0\.2 \|/);
  // "No fix" is said in words, never left as an empty cell that reads as "nothing to do".
  assert.match(text, /\| libxml2 2\.9\.14 \| CVE-2026-9 \| none published yet \|/);
  assert.match(summarise('Trivy: the repository', []), /Nothing found\./);
  const many = Array.from({ length: 45 }, (_, i) => vuln('CVE-2026-1', `pkg-${i}`, '1.0.0', 'HIGH', '1.0.1'));
  assert.match(summarise('t', findings({ Results: [lockfile(...many)] })), /And 5 more rows/);
  const fresh = findings({ Results: [lockfile(LODASH, vuln('CVE-2026-1', 'left-pad', '1.0.0', 'HIGH'))] });
  const verdict = summarise('t', fresh, { fresh });
  assert.match(verdict, /This change brings 2 findings, 1 of which fails it/);
  assert.match(verdict, /- \*\*fails:\*\* HIGH CVE-2021-23337 in `package-lock\.json`: lodash 4\.17\.20\. Fix: 4\.17\.21/);
  assert.match(verdict, /\n- HIGH CVE-2026-1 in `package-lock\.json`: left-pad 1\.0\.0\n/);
});

test('a change is scanned in the images it goes into, the four session variants as one', () => {
  const all = Object.keys(IMAGE_TARGETS);
  for (const [files, want] of /** @type {Array<[string[], string[]]>} */ ([
    [['sandbox/Containerfile'], ['session']],
    [['sandbox/egress/Containerfile'], ['egress']],
    [['package-lock.json'], ['coordinator', 'machine']],
    [['docs/ci.md', 'test/trivy.test.js', 'renovate.json'], []],
    // A change to how they are scanned scans them all.
    [['scripts/trivy.mjs'], all],
    [['.github/workflows/trivy.yml'], all],
  ])) {
    assert.deepEqual(targetsTouched(files), want, files.join(', '));
  }
});

test('an accepted finding has a reason, a date it lapses and the file or package it is for', () => {
  /**
   * What is wrong with an ignore file, one sentence to an entry.
   * @param {any} doc
   */
  const problems = (doc) => Object.entries(doc ?? {}).flatMap(([kind, entries]) => {
    if (!['vulnerabilities', 'misconfigurations', 'secrets'].includes(kind)) return [`${kind}: this repository scans for vulnerabilities, misconfigurations and secrets, and accepts nothing else`];
    return (/** @type {any[]} */ (entries) ?? []).flatMap((e) => {
      const said = [];
      if (!e?.id) return [`${kind}: an entry names no finding`];
      if (typeof e.statement !== 'string' || e.statement.trim().length < 20) said.push('no reason anybody could disagree with (statement)');
      // A day Trivy can read: yyyy-mm-dd, and one the calendar has.
      const day = e.expired_at instanceof Date ? e.expired_at.toISOString().slice(0, 10) : String(e.expired_at ?? '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`))) said.push('no date it lapses on (expired_at, yyyy-mm-dd)');
      const scoped = (kind === 'vulnerabilities' ? [e.paths, e.purls] : [e.paths]).some((l) => Array.isArray(l) && l.length > 0);
      if (!scoped) said.push(`no ${kind === 'vulnerabilities' ? 'file or package' : 'file'} it is accepted in, so it is accepted everywhere`);
      return said.map((s) => `${kind}: ${e.id}: ${s}`);
    });
  });
  assert.deepEqual(problems(load(read(IGNORE_FILE))), [], `${IGNORE_FILE} accepts a finding without saying why, until when, or where`);
  // And the check sees what it is for: the blanket ignore, which is an id
  // and nothing else, and the one with no end.
  assert.deepEqual(problems(load('vulnerabilities:\n  - id: CVE-2026-1\nmisconfigurations:\n  - id: DS-0031\n    paths: [worker/Containerfile]\n    statement: Every one of these ENV lines is an empty string.\n')), [
    'vulnerabilities: CVE-2026-1: no reason anybody could disagree with (statement)',
    'vulnerabilities: CVE-2026-1: no date it lapses on (expired_at, yyyy-mm-dd)',
    'vulnerabilities: CVE-2026-1: no file or package it is accepted in, so it is accepted everywhere',
    'misconfigurations: DS-0031: no date it lapses on (expired_at, yyyy-mm-dd)',
  ]);
  assert.deepEqual(problems(load('secrets:\n  - id: github-pat\n    paths: [test/fixtures/token.txt]\n    expired_at: 2027-06-01\n    statement: A made-up token the parser test reads, never a real one.\n')), []);
});
