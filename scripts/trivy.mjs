#!/usr/bin/env node
// TRIVY, BESIDE RENOVATE. Asked for in so many words: "We should use trivy
// side by side with renovate". Renovate moves a version forward; nothing here
// said which of the versions that are here NOW has a known vulnerability, a
// Containerfile written the risky way, or a secret somebody committed. A CVE
// is published without any commit to this repository, so that question has
// to be asked on a schedule as well as on a pull request.
//
// .github/workflows/trivy.yml drives this in four steps:
//
//   node scripts/trivy.mjs install <dir>
//       the pinned release, checked against the pinned digest before a byte
//       of it is unpacked, with `trivy` left in <dir>
//   node scripts/trivy.mjs which <base> <head>   |   which --all
//       which container images a change goes into, as a JSON list
//   node scripts/trivy.mjs repository <out dir>
//       scans this checkout: the npm lockfiles, every Containerfile, and
//       every file for a committed secret. With BASE_TREE set to another
//       checkout it scans that too and fails for what the change brings.
//   node scripts/trivy.mjs image <name> <out dir>
//       builds that image from this checkout (or, with PUBLISHED=true, pulls
//       the one a box pulls) and scans what is installed in it
//
// WHAT FAILS, AND WHAT ONLY SAYS. A pull request fails for a finding that is
// CRITICAL or HIGH, has a fix, and was not there before the change: the
// repository is scanned at the commit the change is compared with and again
// with the change, both against one copy of the database, and a finding is
// new when the second scan has it and the first does not. Trivy itself cannot
// say "introduced by this pull request"; two scans and a subtraction can, and
// the repository scans in about a second. A vulnerable package the change
// moves to another version that is still vulnerable counts as new, because
// the change is touching it and the fix is one version further.
//
// Everything else is said and blocks nothing: what was already on main, what
// has no fix yet, MEDIUM and below, and every finding in an image. An image's
// packages are what Debian served on the day it was built, not what the pull
// request wrote, so a red check there would be a pull request failing for the
// calendar. Nothing here fails a scheduled run for a finding either; its
// findings go to code scanning and the job's summary.
//
// That makes "new since the base" the baseline, worked out again on every
// run, and it is why turning this on blocks nobody on its first day. The
// price: a finding already on main never fails anything. It is an alert
// under Security, and a person or Renovate closes it.
//
// AN ACCEPTED FINDING goes in .trivyignore.yaml, with a reason, the date the
// acceptance lapses and the file or package it is for (test/trivy.test.js
// refuses an entry without all three). Trivy stops honouring an entry on its
// date, and the finding is reported again.
//
// THE PIN. In March 2026 the tags of aquasecurity/trivy-action and
// setup-trivy were moved to commits that stole credentials, and a malicious
// v0.69.4 was published as a real release for about three hours
// (GHSA-69fq-xp46-6x23, CVE-2026-33634). So no action of Aqua's is used here
// and nothing is fetched by a name that can move: this downloads one file,
// named by version, and refuses it unless its SHA-256 is the one below.
// Renovate moves the version only once the release is three days old, and
// scripts/pin-trivy.mjs then writes the digest from that release's checksum
// file, having checked the dates again. A release that is pulled within
// hours, as that one was, is never proposed. The digest and the wait are
// what this leans on, and not a signature: that release was published by
// Trivy's own release automation, which is what a signature vouches for.
//
// WHERE THE DATABASE COMES FROM is written out rather than left to a default
// that a new Trivy could change: Google's mirror first, which answers without
// the rate limit that made ghcr.io refuse runners in 2024, then GitHub's
// registry. It cannot be pinned by digest and should not be, since the point
// of it is this morning's CVEs; it is data, which the scanner reads and does
// not run. The misconfiguration checks ARE code (Rego), so those are the
// ones compiled into the pinned binary and none is downloaded at run time.
//
// TRIVY IS GIVEN NO TOKEN. With GITHUB_TOKEN in its environment it sends it
// to ghcr.io; the workflow sets none on these steps and this strips both
// names before it starts Trivy. No job that runs Trivy may write anything.
//
// Node's own modules only, so every step runs on a checkout nobody has
// installed anything in.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { IMAGES, buildArgs, imagesTouched } from './image-size.mjs';

// renovate: datasource=github-releases depName=aquasecurity/trivy
export const TRIVY_VERSION = '0.77.0';
export const TRIVY_SHA256 = 'c9504e6ff8184b91e8e7266c84ad8538f76347f1e5488e07cb083855883cd9a6'; // trivy_0.77.0_Linux-64bit.tar.gz

/** The one file this downloads. Linux on x86-64, which is what CI's runners are. @param {string} version */
export const assetName = (version) => `trivy_${version}_Linux-64bit.tar.gz`;

/** @param {string} version */
export const assetUrl = (version) => `https://github.com/aquasecurity/trivy/releases/download/v${version}/${assetName(version)}`;

/** The accepted findings, each with a reason, a date and a scope. */
export const IGNORE_FILE = '.trivyignore.yaml';

/** Where the vulnerability database is pulled from, in order. */
export const DB_REPOSITORIES = ['mirror.gcr.io/aquasec/trivy-db:2', 'ghcr.io/aquasecurity/trivy-db:2'];

/** And the index of Java archives, which Trivy asks for only when an image holds a JAR. */
export const JAVA_DB_REPOSITORIES = ['mirror.gcr.io/aquasec/trivy-java-db:1', 'ghcr.io/aquasecurity/trivy-java-db:1'];

/**
 * The images scanned, by the name image-size.mjs builds each under.
 *
 * ONE SESSION IMAGE, THE LARGEST. The four variants are one Containerfile
 * with two switches, and the one with both on holds every package the other
 * three do; scanning all four would report each finding up to four times.
 * `published` is the name a box pulls, which the scheduled run scans in place
 * of a fresh build: a build made today has today's Debian packages, and the
 * question on a schedule is what the image already out there has.
 *
 * @type {Record<string, { builds: string, label: string, published?: string }>}
 */
export const IMAGE_TARGETS = {
  session: { builds: 'session-web-engines', label: 'Session image, with a browser and both engines', published: 'fleetwright-session:web-engines' },
  egress: { builds: 'egress', label: 'Egress proxy image' },
  coordinator: { builds: 'coordinator', label: 'Coordinator container' },
  machine: { builds: 'machine', label: 'Machine image' },
};

/** A change to how the images are scanned scans every one of them. */
const SCANS_ALL = /^(scripts\/trivy\.mjs|\.github\/workflows\/trivy\.yml)$/;

/**
 * Which image targets a list of changed files goes into.
 * @param {string[]} files
 * @returns {string[]}
 */
export function targetsTouched(files) {
  const all = Object.keys(IMAGE_TARGETS);
  if (files.some((f) => SCANS_ALL.test(f))) return all;
  const built = imagesTouched(files);
  return all.filter((t) => built.includes(IMAGE_TARGETS[t].builds));
}

/**
 * The bytes, if they are the pinned release's; an error naming both digests
 * if they are not. Called before anything is written or unpacked.
 * @param {Buffer} bytes
 * @returns {Buffer}
 */
export function checked(bytes) {
  const got = createHash('sha256').update(bytes).digest('hex');
  if (got !== TRIVY_SHA256) {
    throw new Error(`${assetName(TRIVY_VERSION)} is not the file this repository pinned: its SHA-256 is ${got}, and the pin is ${TRIVY_SHA256}. Nothing was unpacked.`);
  }
  return bytes;
}

/** Trivy's environment: ours, less any GitHub token. */
function quietEnv() {
  const env = { ...process.env };
  delete env.GITHUB_TOKEN;
  delete env.GH_TOKEN;
  return env;
}

/**
 * @param {string} cmd @param {string[]} args @param {import('node:child_process').SpawnSyncOptions} [o]
 */
function run(cmd, args, o = {}) {
  const r = spawnSync(cmd, args, { stdio: ['ignore', 'inherit', 'inherit'], ...o });
  if (r.error) throw new Error(`${cmd} could not be started: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} ${args[0]} exited ${r.status ?? r.signal}`);
}

/**
 * Downloads the pinned release, checks it, and leaves `trivy` in a directory.
 * @param {string} dir
 * @param {{ fetch?: typeof globalThis.fetch }} [o]
 */
export async function install(dir, { fetch = globalThis.fetch } = {}) {
  const url = assetUrl(TRIVY_VERSION);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  const bytes = checked(Buffer.from(await res.arrayBuffer()));
  mkdirSync(dir, { recursive: true });
  const archive = path.join(dir, assetName(TRIVY_VERSION));
  writeFileSync(archive, bytes);
  // The one member this needs, by name, so nothing else in the archive lands.
  run('tar', ['-xzf', archive, '-C', dir, 'trivy']);
  rmSync(archive);
  const said = spawnSync(path.join(dir, 'trivy'), ['--version'], { encoding: 'utf8', env: quietEnv() });
  if (said.status !== 0 || !said.stdout.split('\n').includes(`Version: ${TRIVY_VERSION}`)) {
    throw new Error(`the binary in ${assetName(TRIVY_VERSION)} does not say it is ${TRIVY_VERSION}: ${(said.stdout || said.stderr || '').trim()}`);
  }
  return `trivy ${TRIVY_VERSION}, sha256 ${TRIVY_SHA256}, in ${dir}`;
}

/** @param {string[]} args @param {string} [cwd] */
function trivy(args, cwd) {
  run(process.env.TRIVY || 'trivy', args, { cwd, env: quietEnv() });
}

/**
 * What every scan is started with. `--config ''` so a trivy.yaml that a
 * change adds cannot turn a scanner off; the two switches after it are the
 * ones that would otherwise have Trivy ask its vendor whether it is current
 * and send usage data.
 */
const SCAN = ['--config', '', '--no-progress', '--skip-version-check', '--disable-telemetry', ...DB_REPOSITORIES.flatMap((r) => ['--db-repository', r])];

/**
 * @typedef {{ kind: 'vulnerability'|'misconfiguration'|'secret', target: string, id: string, severity: string, fixable: boolean, what: string, fix: string, key: string }} Finding
 */

/**
 * A Trivy JSON report as one flat list.
 *
 * `key` is what makes a finding the same finding in two scans: the file, the
 * rule, and the package at its version (or the sentence, or the matched
 * line). Not a line number, which moves when anything above it does.
 *
 * `fixable` is Trivy's fixed version for a package. A misconfiguration and a
 * secret are always fixable, in the file the change is already editing.
 *
 * @param {any} report
 * @returns {Finding[]}
 */
export function findings(report) {
  /** @type {Finding[]} */
  const out = [];
  for (const r of report?.Results ?? []) {
    // A distribution's packages by the source they are built from, so that
    // chromium and chromium-common are one row of a summary and not two.
    const source = new Map((r.Packages ?? []).map((/** @type {any} */ p) => [p.Name, p.SrcName]));
    for (const v of r.Vulnerabilities ?? []) {
      out.push({
        kind: 'vulnerability', target: r.Target, id: v.VulnerabilityID, severity: v.Severity, fixable: Boolean(v.FixedVersion),
        what: `${source.get(v.PkgName) || v.PkgName} ${v.InstalledVersion}`, fix: v.FixedVersion ?? '',
        key: JSON.stringify([r.Target, v.VulnerabilityID, v.PkgName, v.InstalledVersion]),
      });
    }
    for (const m of r.Misconfigurations ?? []) {
      if (m.Status !== 'FAIL') continue;
      out.push({
        kind: 'misconfiguration', target: r.Target, id: m.ID, severity: m.Severity, fixable: true,
        what: m.Message || m.Title, fix: m.Resolution || '', key: JSON.stringify([r.Target, m.ID, m.Message]),
      });
    }
    for (const s of r.Secrets ?? []) {
      out.push({
        kind: 'secret', target: r.Target, id: s.RuleID, severity: s.Severity, fixable: true,
        what: s.Title, fix: 'take it out of the file, and revoke it', key: JSON.stringify([r.Target, s.RuleID, s.Match]),
      });
    }
  }
  return out;
}

/**
 * What the second list has that the first does not, counting: two of a
 * finding after and one before is one new finding.
 * @param {Finding[]} before @param {Finding[]} after
 * @returns {Finding[]}
 */
export function introduced(before, after) {
  /** @type {Map<string, number>} */
  const had = new Map();
  for (const f of before) had.set(f.key, (had.get(f.key) ?? 0) + 1);
  return after.filter((f) => {
    const n = had.get(f.key) ?? 0;
    if (n > 0) had.set(f.key, n - 1);
    return n === 0;
  });
}

/** The findings a pull request fails for, once they are known to be new. @param {Finding} f */
export const blocks = (f) => (f.severity === 'CRITICAL' || f.severity === 'HIGH') && f.fixable;

const SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'UNKNOWN'];

/** The most rows of detail a summary lists before it says how many it left out. */
const MOST_ROWS = 40;

/** One cell of a table: on one line, and with no bar of its own to end the cell early. @param {string} s */
const cell = (s) => String(s).replace(/\|/g, '&#124;').replace(/\s+/g, ' ').slice(0, 160);

/**
 * The summary, as Markdown: a count for every file or image and kind of
 * finding, then every CRITICAL and HIGH with what fixes it, grouped so that
 * forty CVEs in one package are one row.
 *
 * @param {string} title @param {Finding[]} list
 * @param {{ fresh?: Finding[], note?: string }} [o] `fresh` is what a change brought, where that was asked
 * @returns {string}
 */
export function summarise(title, list, { fresh, note } = {}) {
  const lines = [`### ${title}`, ''];
  if (note) lines.push(note, '');
  if (!list.length) lines.push('Nothing found.', '');
  else {
    /** @type {Map<string, Finding[]>} */
    const groups = new Map();
    for (const f of list) {
      const k = `${f.target}\u0000${f.kind}`;
      groups.set(k, [...(groups.get(k) ?? []), f]);
    }
    lines.push('| Where | Kind | Critical | High | Medium | Low | Unknown | Of these, with a fix |', '|---|---|---:|---:|---:|---:|---:|---:|');
    for (const [k, fs] of groups) {
      const [target, kind] = k.split('\u0000');
      const n = SEVERITIES.map((s) => fs.filter((f) => f.severity === s).length);
      lines.push(`| \`${cell(target)}\` | ${kind} | ${n.join(' | ')} | ${fs.filter((f) => f.fixable).length} |`);
    }
    lines.push('');
    /** @type {Map<string, { f: Finding, ids: Set<string>, critical: number }>} */
    const rows = new Map();
    for (const f of list.filter((x) => x.severity === 'CRITICAL' || x.severity === 'HIGH')) {
      const k = JSON.stringify([f.target, f.kind, f.what, f.fix]);
      const row = rows.get(k) ?? { f, ids: new Set(), critical: 0 };
      if (!row.ids.has(f.id) && f.severity === 'CRITICAL') row.critical++;
      row.ids.add(f.id);
      rows.set(k, row);
    }
    const sorted = [...rows.values()].sort((a, b) => b.critical - a.critical || b.ids.size - a.ids.size);
    if (sorted.length) {
      lines.push('Critical and high, and what fixes each:', '', '| Where | What | Findings | Fix |', '|---|---|---|---|');
      for (const { f, ids, critical } of sorted.slice(0, MOST_ROWS)) {
        const named = ids.size <= 3 ? [...ids].join(', ') : `${ids.size}${critical ? `, ${critical} of them critical` : ''}`;
        lines.push(`| \`${cell(f.target)}\` | ${cell(f.what)} | ${named} | ${f.fix ? cell(f.fix) : 'none published yet'} |`);
      }
      if (sorted.length > MOST_ROWS) lines.push('', `And ${sorted.length - MOST_ROWS} more rows, in the report this job uploads and under Security, Code scanning.`);
      lines.push('');
    }
  }
  if (fresh) {
    const blocking = fresh.filter(blocks);
    lines.push(fresh.length
      ? `**This change brings ${fresh.length} finding${fresh.length === 1 ? '' : 's'}, ${blocking.length} of which ${blocking.length === 1 ? 'fails' : 'fail'} it** (critical or high, with a fix).`
      : '**This change brings no finding that was not there before it.**', '');
    for (const f of fresh) {
      lines.push(`- ${blocks(f) ? '**fails:** ' : ''}${f.severity} ${f.id} in \`${cell(f.target)}\`: ${cell(f.what)}${f.fix ? `. Fix: ${cell(f.fix)}` : ''}`);
    }
    if (fresh.length) lines.push('');
  }
  return lines.join('\n');
}

/** @param {string} markdown */
function say(markdown) {
  console.log(markdown);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
}

/** Trivy's own table, folded in the job's log. @param {string} report */
function table(report) {
  console.log('::group::Every finding, as Trivy prints it');
  trivy(['convert', '--config', '', '--format', 'table', report]);
  console.log('::endgroup::');
}

/**
 * The report as SARIF, for code scanning. An image's findings are placed on
 * the Containerfile that builds it: that file is in the repository, where
 * `usr/bin/gh` and the image's name are not, and it is where the fix is made.
 *
 * @param {string} report @param {string} out @param {string} [containerfile]
 */
function sarif(report, out, containerfile) {
  trivy(['convert', '--config', '', '--format', 'sarif', '--output', out, report]);
  if (!containerfile) return;
  const doc = JSON.parse(readFileSync(out, 'utf8'));
  for (const r of doc.runs ?? []) {
    for (const result of r.results ?? []) {
      for (const l of result.locations ?? []) {
        if (l.physicalLocation?.artifactLocation) l.physicalLocation.artifactLocation.uri = containerfile;
      }
    }
  }
  writeFileSync(out, JSON.stringify(doc));
}

/**
 * What .gitignore calls generated, and no checkout in CI has: installed
 * packages and build output. Skipped so that a scan on somebody's own
 * machine reads what CI's reads, and not a copy of a Containerfile that a
 * test run left under dist/.
 */
const GENERATED = ['**/node_modules', 'node_modules', 'dist', 'build', '.wrangler', 'worker/.wrangler', 'worker/dist'];

/**
 * Scans one checkout and answers Trivy's report.
 * @param {string} tree @param {string} out @param {string} ignore
 */
function scanTree(tree, out, ignore) {
  // --skip-check-update is the "none is downloaded at run time" of the
  // header, and Trivy logs it as an ERROR every time. Said first, so the
  // one line in the log that looks like a failure is known not to be one.
  console.log('Trivy logs "Falling back to embedded checks" as an error below. It is the intent: the checks are the ones in the pinned binary.');
  trivy(['fs', ...SCAN, '--scanners', 'vuln,misconfig,secret', '--include-dev-deps', '--skip-check-update',
    ...GENERATED.flatMap((d) => ['--skip-dirs', d]), '--ignorefile', ignore, '--format', 'json', '--output', out, '.'], tree);
  return JSON.parse(readFileSync(out, 'utf8'));
}

/**
 * The repository's scan, and the verdict where there is something to compare
 * with. Answers whether the change may merge.
 * @param {string} out @param {string} [base]
 */
function repository(out, base) {
  mkdirSync(out, { recursive: true });
  // The change's own ignore file judges both sides, so accepting a finding
  // that was already there takes it out of both and changes no verdict.
  const ignore = path.resolve(IGNORE_FILE);
  const report = path.join(out, 'repository.json');
  const now = findings(scanTree('.', report, ignore));
  sarif(report, path.join(out, 'repository.sarif'));
  const fresh = base ? introduced(findings(scanTree(base, path.join(out, 'base.json'), ignore)), now) : undefined;
  say(summarise('Trivy: the repository', now, { fresh }));
  table(report);
  const failing = (fresh ?? []).filter(blocks);
  for (const f of failing) console.log(`::error file=${f.target},title=Trivy: ${f.severity} ${f.id}::${f.what}. Fix: ${f.fix}. Not on the commit this is compared with, so this change brings it; docs/ci.md, "Trivy", says how a finding is accepted.`);
  return failing.length === 0;
}

/**
 * One image's scan. Reports, and fails for nothing it finds.
 * @param {string} name @param {string} out
 */
async function image(name, out) {
  const target = IMAGE_TARGETS[name];
  if (!target) throw new Error(`no image called ${name}; there are ${Object.keys(IMAGE_TARGETS).join(', ')}`);
  mkdirSync(out, { recursive: true });
  const file = IMAGES[target.builds].file;
  const saved = path.join(out, `${name}.tar`);
  /** @type {string[]} */
  let from;
  let source;
  if (process.env.PUBLISHED === 'true' && target.published) {
    const owner = (process.env.GITHUB_REPOSITORY_OWNER || 'thetechnetwork').toLowerCase();
    source = `\`ghcr.io/${owner}/${target.published}\`, as published`;
    from = ['--image-src', 'remote', `ghcr.io/${owner}/${target.published}`];
  } else {
    const tag = `fleetwright-trivy:${name}`;
    const { args, context } = await buildArgs(target.builds, process.cwd());
    run('docker', [...args, '-t', tag, context]);
    run('docker', ['save', '-o', saved, tag]);
    source = `Built from this checkout (\`${file}\`)`;
    from = ['--input', saved];
  }
  const full = path.join(out, `${name}.json`);
  trivy(['image', ...SCAN, ...JAVA_DB_REPOSITORIES.flatMap((r) => ['--java-db-repository', r]), '--scanners', 'vuln', '--timeout', '20m',
    '--ignorefile', path.resolve(IGNORE_FILE), '--format', 'json', '--output', full, ...from]);
  rmSync(saved, { force: true });
  const report = JSON.parse(readFileSync(full, 'utf8'));
  // Trivy names an image's own packages after the file or the address it
  // read. The summary names the image.
  for (const r of report.Results ?? []) {
    for (const read of [saved, report.ArtifactName]) {
      if (read && typeof r.Target === 'string' && r.Target.startsWith(read)) r.Target = `${name}${r.Target.slice(read.length)}`;
    }
  }
  say(summarise(`Trivy: ${target.label}`, findings(report), { note: `${source}. Reported, and fails nothing: an image holds what its distribution served the day it was built.` }));
  // CODE SCANNING GETS WHAT SOMEBODY CAN ACT ON: critical and high, with a
  // fix, which a rebuild or a version one further clears. The session image
  // alone has some fourteen hundred findings at every severity, most of them
  // with no fix in Debian; as alerts those would bury the rest. They are all
  // in the report this job uploads.
  const actionable = { ...report, Results: (report.Results ?? []).map((/** @type {any} */ r) => ({ ...r, Vulnerabilities: (r.Vulnerabilities ?? []).filter((/** @type {any} */ v) => v.FixedVersion && (v.Severity === 'CRITICAL' || v.Severity === 'HIGH')) })) };
  const filtered = path.join(out, `${name}.actionable.json`);
  writeFileSync(filtered, JSON.stringify(actionable));
  sarif(filtered, path.join(out, `${name}.sarif`), file);
  rmSync(filtered);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'install' && rest[0]) {
    console.log(await install(rest[0]));
    return;
  }
  if (cmd === 'which' && rest[0] === '--all') {
    console.log(JSON.stringify(Object.keys(IMAGE_TARGETS)));
    return;
  }
  if (cmd === 'which' && rest.length === 2) {
    const r = spawnSync('git', ['diff', '--name-only', rest[0], rest[1]], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git diff ${rest[0]} ${rest[1]}: ${r.stderr}`);
    console.log(JSON.stringify(targetsTouched(r.stdout.split('\n').filter(Boolean))));
    return;
  }
  if (cmd === 'repository' && rest[0]) {
    const base = process.env.BASE_TREE;
    if (base && !existsSync(base)) throw new Error(`BASE_TREE is ${base}, and there is no such directory to compare with`);
    if (!repository(rest[0], base)) {
      console.error('\nThis change brings a critical or high finding that has a fix. It is named above.');
      process.exit(1);
    }
    return;
  }
  if (cmd === 'image' && rest.length === 2) {
    await image(rest[0], rest[1]);
    return;
  }
  console.error('usage: trivy.mjs install <dir> | which <base> <head> | which --all | repository <out dir> | image <name> <out dir>');
  process.exit(2);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`trivy: ${err.message}`);
    process.exit(1);
  });
}
