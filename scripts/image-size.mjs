#!/usr/bin/env node
// WHAT A PULL REQUEST DOES TO THE SIZE OF EACH CONTAINER IMAGE, said on the
// pull request itself. Asked for in so many words: "any changes to the
// container images should show their size dif between before and after the
// PR as a comment". A box pulls these images, and a machine is a copy of one,
// so a change that adds 300 MB to one is a change every box pays for. It was
// invisible: the workflows that build them say whether they build and run,
// and nothing said how big.
//
// .github/workflows/image-size.yml drives this in three steps:
//
//   node scripts/image-size.mjs which <base> <head>
//       which images the change between two commits touches, as a JSON list
//   node scripts/image-size.mjs measure <image> <before tree> <after tree>
//       builds that image from each tree and prints both sizes as JSON
//   node scripts/image-size.mjs comment <results dir>
//       writes the table to the job's summary and to one comment on the pull
//       request, which every later run edits rather than adding another
//
// BEFORE IS THE MERGE BASE, not the tip of main: what the pull request
// changes, and not what landed on main since it branched.
//
// THE SIZE IS THE IMAGE'S FILE SYSTEM, UNPACKED: the bytes of a tar of the
// final image (`docker build --output type=tar`), for linux/amd64. That is
// what one takes on a box's disk once pulled. It is not the download, which
// is compressed and smaller, and it is not `docker images`' SIZE, whose
// meaning changes with the store Docker keeps images in. One number, said
// once in the comment, built the same way on both sides.
//
// A SIDE THAT DID NOT BUILD IS "cannot tell", never 0 and never "no change"
// (C-5 in CLAUDE.md). An image that did not exist at the merge base is new,
// and one that the pull request deletes is removed; both are said in words.
//
// Node's own modules only, so `which` and `comment` run on a checkout nobody
// has installed anything in.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, appendFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** The marker the one comment is found by, so a later run edits it. */
export const MARKER = '<!-- fleetwright:image-sizes -->';

const NODE_MAJOR = process.versions.node.split('.')[0];

/**
 * Every container image this repository builds, how, and which files change
 * it. `touches` is the list of what goes INTO the image, narrower than the
 * workflow that builds it: a change to the session image's smoke script is
 * no change to the session image.
 *
 * @typedef {{ label: string, file: string, context: string, args?: string[], touches: RegExp, staged?: boolean }} Image
 * @type {Record<string, Image>}
 */
export const IMAGES = {
  // sandbox/Containerfile copies five files from sandbox/ and nothing from a
  // directory under it; sandbox/machine and sandbox/egress are images of
  // their own.
  session: {
    label: 'Session (`fleetwright-session:latest`)',
    file: 'sandbox/Containerfile',
    context: 'sandbox',
    touches: /^sandbox\/[^/]+$/,
  },
  'session-web': {
    label: 'Session with a browser (`:web`)',
    file: 'sandbox/Containerfile',
    context: 'sandbox',
    args: ['WITH_CHROMIUM=1'],
    touches: /^sandbox\/[^/]+$/,
  },
  'session-engines': {
    label: 'Session with Codex and OpenCode (`:engines`)',
    file: 'sandbox/Containerfile',
    context: 'sandbox',
    args: ['WITH_ENGINES=1'],
    touches: /^sandbox\/[^/]+$/,
  },
  'session-web-engines': {
    label: 'Session with a browser, Codex and OpenCode (`:web-engines`)',
    file: 'sandbox/Containerfile',
    context: 'sandbox',
    args: ['WITH_CHROMIUM=1', 'WITH_ENGINES=1'],
    touches: /^sandbox\/[^/]+$/,
  },
  egress: {
    label: 'Egress proxy',
    file: 'sandbox/egress/Containerfile',
    context: 'sandbox/egress',
    touches: /^sandbox\/egress\//,
  },
  // The Worker's bundle, which is what worker.yml's `changes` filter names:
  // worker/, the three directories of src/ the bundle imports from, and the
  // one file of sandbox/ it imports, which the Containerfile copies alone.
  coordinator: {
    label: 'Coordinator container',
    file: 'worker/Containerfile',
    context: '.',
    touches: /^(worker\/|src\/(fleet|core|mcp)\/|sandbox\/mcp-wire\.mjs$|openapi\.json$|package(-lock)?\.json$)/,
  },
  // A MACHINE IS BUILT FROM A RELEASE, which is what a packaged box builds it
  // from: the tarball tools/build-host-package.mjs makes, laid out by the
  // tree's own stageMachineContext. Its Containerfile, its entrypoint, the
  // packager and the dependencies are what move its size; an edit to a
  // source file moves it by that file's few kilobytes, and building two
  // releases for every such edit would be minutes spent saying so.
  machine: {
    label: 'Machine',
    file: 'sandbox/machine/Containerfile',
    context: '',
    args: [`NODE_MAJOR=${NODE_MAJOR}`],
    touches: /^(sandbox\/machine\/|bin\/|tools\/build-host-package\.mjs$|package(-lock)?\.json$)/,
    staged: true,
  },
};

/** A change to how the sizes are measured measures every image. */
const MEASURES_ALL = /^(scripts\/image-size\.mjs|\.github\/workflows\/image-size\.yml)$/;

/**
 * Which images a list of changed files touches, in the order of IMAGES.
 * @param {string[]} files
 * @returns {string[]}
 */
export function imagesTouched(files) {
  const changed = files.filter((f) => f && !f.endsWith('.md'));
  if (changed.some((f) => MEASURES_ALL.test(f))) return Object.keys(IMAGES);
  return Object.keys(IMAGES).filter((name) => changed.some((f) => IMAGES[name].touches.test(f)));
}

/**
 * @typedef {{ bytes: number } | { absent: true } | { error: string }} Side
 * @typedef {{ image: string, before?: Side, after?: Side }} Result
 */

/** @param {number} n */
function size(n) {
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (abs >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (abs >= 1e3) return `${(n / 1e3).toFixed(1)} kB`;
  return `${n} B`;
}

/** @param {Side|undefined} side */
function cell(side) {
  if (!side) return 'cannot tell';
  if ('bytes' in side) return size(side.bytes);
  if ('absent' in side) return 'not there';
  return 'did not build';
}

/** @param {Side|undefined} before @param {Side|undefined} after */
function change(before, after) {
  if (before && after && 'bytes' in before && 'bytes' in after) {
    const d = after.bytes - before.bytes;
    if (d === 0) return 'no change';
    const pct = before.bytes ? ` (${d > 0 ? '+' : ''}${((d / before.bytes) * 100).toFixed(1)}%)` : '';
    return `**${d > 0 ? '+' : '-'}${size(Math.abs(d))}**${pct}`;
  }
  if (before && after && 'absent' in before && 'bytes' in after) return 'new image';
  if (before && after && 'bytes' in before && 'absent' in after) return 'removed';
  return 'cannot tell';
}

/**
 * The comment, from what was measured. `expected` is every image the change
 * touches, so an image whose job never reported is said, not dropped.
 *
 * @param {Result[]} results
 * @param {{ expected?: string[], head?: string, base?: string }} [at]
 * @returns {string}
 */
export function render(results, { expected = [], head = '', base = '' } = {}) {
  const byImage = new Map(results.map((r) => [r.image, r]));
  const names = [...new Set([...expected, ...results.map((r) => r.image)])].filter((n) => n in IMAGES);
  if (!names.length) {
    return `${MARKER}\n### Container image sizes\n\nThis pull request no longer changes a container image.\n`;
  }
  const rows = names.map((name) => {
    const r = byImage.get(name);
    return `| ${IMAGES[name].label} | ${cell(r?.before)} | ${cell(r?.after)} | ${change(r?.before, r?.after)} |`;
  });
  const failed = names.flatMap((name) => {
    const r = byImage.get(name);
    if (!r) return [`- ${IMAGES[name].label}: its job did not report, so neither side is known.`];
    return /** @type {const} */ (['before', 'after']).flatMap((when) => {
      const side = r[when];
      if (side && 'error' in side) return [`- ${IMAGES[name].label}, ${when}: ${side.error}`];
      return [];
    });
  });
  const at = head ? ` and at ${head.slice(0, 7)}` : '';
  const from = base ? ` (${base.slice(0, 7)})` : '';
  return [
    MARKER,
    '### Container image sizes',
    '',
    `Each image this pull request changes, built for linux/amd64 at the merge base${from}${at}. The size is the image's file system unpacked, which is what it takes on a box's disk; the download is compressed and smaller.`,
    '',
    '| Image | Before | After | Change |',
    '|---|---:|---:|---:|',
    ...rows,
    ...(failed.length ? ['', 'What could not be measured:', '', ...failed] : []),
    '',
  ].join('\n');
}

/**
 * Edits the one comment that carries MARKER, or adds it. Nothing to say and
 * no comment already there is nothing to do: a pull request that never
 * changed an image gets no comment saying so.
 *
 * @param {{ repo: string, pr: number, token: string, body: string, hadImages: boolean, fetch?: typeof globalThis.fetch, api?: string }} o
 * @returns {Promise<'added'|'edited'|'nothing'>}
 */
export async function upsertComment({ repo, pr, token, body, hadImages, fetch = globalThis.fetch, api = 'https://api.github.com' }) {
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'content-type': 'application/json',
  };
  const ask = async (/** @type {string} */ url, /** @type {RequestInit} */ init = {}) => {
    const res = await fetch(url, { ...init, headers });
    if (!res.ok) throw new Error(`${init.method || 'GET'} ${url.replace(api, '')} answered ${res.status}`);
    return res.json();
  };
  /** @type {{ id: number, body?: string, user?: { login?: string } }|undefined} */
  let mine;
  for (let page = 1; !mine; page++) {
    /** @type {Array<{ id: number, body?: string, user?: { login?: string } }>} */
    const comments = await ask(`${api}/repos/${repo}/issues/${pr}/comments?per_page=100&page=${page}`);
    // Only the workflow's own comment: a person quoting the marker in a reply
    // is not a comment for this to rewrite.
    mine = comments.find((c) => c.user?.login === 'github-actions[bot]' && c.body?.startsWith(MARKER));
    if (comments.length < 100) break;
  }
  if (mine) {
    if (mine.body === body) return 'nothing';
    await ask(`${api}/repos/${repo}/issues/comments/${mine.id}`, { method: 'PATCH', body: JSON.stringify({ body }) });
    return 'edited';
  }
  if (!hadImages) return 'nothing';
  await ask(`${api}/repos/${repo}/issues/${pr}/comments`, { method: 'POST', body: JSON.stringify({ body }) });
  return 'added';
}

/**
 * A step of staging, its output sent to stderr: `measure`'s stdout is the
 * JSON the workflow keeps, and npm's chatter in it would be a result nobody
 * can read.
 * @param {string} cmd @param {string[]} args @param {import('node:child_process').SpawnSyncOptions} [o]
 */
function run(cmd, args, o = {}) {
  const r = spawnSync(cmd, args, { stdio: ['ignore', 2, 2], ...o });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} exited ${r.status ?? r.signal}`);
}

/**
 * A machine's build context from one tree: its release, packaged and laid
 * out the way that tree's own hub lays it out.
 * @param {string} tree
 */
async function stageMachine(tree) {
  run('npm', ['ci', '--no-audit', '--no-fund'], { cwd: tree });
  const out = mkdtempSync(path.join(os.tmpdir(), 'fw-size-dist-'));
  run('node', ['tools/build-host-package.mjs'], { cwd: tree, env: { ...process.env, RELEASE_OUT_DIR: out } });
  const tarball = readdirSync(out).find((f) => /^fleetwright-host-.*\.tar\.gz$/.test(f));
  if (!tarball) throw new Error('the packager made no fleetwright-host tarball');
  const release = mkdtempSync(path.join(os.tmpdir(), 'fw-size-release-'));
  run('tar', ['-xzf', path.join(out, tarball), '-C', release, '--strip-components=1']);
  const { stageMachineContext } = await import(pathToFileURL(path.join(tree, 'src', 'core', 'machines.js')).href);
  const context = mkdtempSync(path.join(os.tmpdir(), 'fw-size-machine-'));
  const staged = stageMachineContext({ installDir: release }, context);
  if (!staged.ok) throw new Error(staged.text);
  return context;
}

/**
 * How `docker build` is asked for one image from one tree, less where the
 * result goes: the arguments, and the context that follows them. Here so
 * that scripts/trivy.mjs scans the image this measures, built the same way,
 * and not one built by a second copy of these lines.
 * @param {string} name
 * @param {string} tree
 * @returns {Promise<{ args: string[], context: string }>}
 */
export async function buildArgs(name, tree) {
  const image = IMAGES[name];
  const context = image.staged ? await stageMachine(tree) : path.join(tree, image.context);
  const args = ['build', '--platform', 'linux/amd64', '-f', path.join(tree, image.file)];
  for (const a of image.args ?? []) args.push('--build-arg', a);
  return { args, context };
}

/**
 * Builds one image from one tree and counts the bytes of its file system.
 * @param {string} name
 * @param {string} tree
 * @returns {Promise<Side>}
 */
export async function measure(name, tree) {
  const image = IMAGES[name];
  const file = path.join(tree, image.file);
  if (!existsSync(file)) return { absent: true };
  try {
    const built = await buildArgs(name, tree);
    const args = [...built.args, '--output', 'type=tar,dest=-', built.context];
    const bytes = await new Promise((resolve, reject) => {
      const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'inherit'] });
      let n = 0;
      child.stdout.on('data', (/** @type {Buffer} */ chunk) => { n += chunk.length; });
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve(n) : reject(new Error(`docker build exited ${code}; its log is in this job`))));
    });
    return { bytes: /** @type {number} */ (bytes) };
  } catch (err) {
    return { error: /** @type {Error} */ (err).message };
  }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'which') {
    const [base, head] = rest;
    const r = spawnSync('git', ['diff', '--name-only', base, head], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git diff ${base} ${head}: ${r.stderr}`);
    console.log(JSON.stringify(imagesTouched(r.stdout.split('\n'))));
    return;
  }
  if (cmd === 'measure') {
    const [name, before, after] = rest;
    if (!(name in IMAGES)) throw new Error(`no image called ${name}; there are ${Object.keys(IMAGES).join(', ')}`);
    // Before first: both build in the same Docker, so the after build reuses
    // every layer up to the first one the pull request changed.
    const result = { image: name, before: await measure(name, before), after: await measure(name, after) };
    console.log(JSON.stringify(result));
    return;
  }
  if (cmd === 'comment') {
    const [dir] = rest;
    const expected = JSON.parse(process.env.IMAGES || '[]');
    /** @type {Result[]} */
    const results = dir && existsSync(dir)
      ? readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8')))
      : [];
    const body = render(results, { expected, head: process.env.HEAD_SHA, base: process.env.BASE_SHA });
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${body}\n`);
    console.log(body);
    const { GITHUB_REPOSITORY: repo, PR: pr, GITHUB_TOKEN: token } = process.env;
    if (!repo || !pr || !token) {
      console.log('no repository, pull request or token: the table is above and in the summary, and no comment was written');
      return;
    }
    try {
      const did = await upsertComment({ repo, pr: Number(pr), token, body, hadImages: expected.length > 0 });
      console.log(`comment: ${did}`);
    } catch (err) {
      // A pull request from a fork gets a token that cannot comment. The
      // table is in the job's summary either way, which is said here rather
      // than failing a check over a comment.
      console.log(`::warning title=Image sizes::The comment could not be written (${/** @type {Error} */ (err).message}). The table is in this job's summary.`);
    }
    return;
  }
  console.error('usage: image-size.mjs which <base> <head> | measure <image> <before> <after> | comment <dir>');
  process.exit(2);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
