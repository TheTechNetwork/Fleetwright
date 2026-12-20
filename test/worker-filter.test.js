// The matcher behind the Worker's deploy-filter check.
//
// scripts/check-worker-filter.mjs runs esbuild before it can answer anything,
// so the deciding half lives in scripts/worker-filter.mjs and is driven here.
// The check exists because a hand-maintained list fell out of step with an
// import graph twice; a checker for that with no test of its own would be the
// same bet one level up.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { matchesPattern, uncovered, prefixes, buildStageCopies, notCopied } from '../scripts/worker-filter.mjs';

test('dir/** covers everything beneath it, and nothing beside it', () => {
  assert.equal(matchesPattern('src/mcp/**', 'src/mcp/http.js'), true);
  assert.equal(matchesPattern('src/mcp/**', 'src/mcp/deep/er/file.js'), true);
  assert.equal(matchesPattern('src/mcp/**', 'src/mcpx/http.js'), false, 'a prefix is not a directory');
  assert.equal(matchesPattern('src/mcp/**', 'src/core/text.js'), false);
});

test('worker/** and src/** are told apart, which is the whole point of normalising', () => {
  // esbuild writes its inputs relative to worker/, so `src/worker.js` and
  // `../src/mcp/http.js` are two different trees that both start `src/`. Get
  // this wrong and the check certifies a filter that names neither.
  assert.equal(matchesPattern('worker/**', 'worker/src/worker.js'), true);
  assert.equal(matchesPattern('src/mcp/**', 'worker/src/worker.js'), false);
  assert.equal(matchesPattern('worker/**', 'src/mcp/http.js'), false);
});

test('a bare filename is an exact match, not a prefix', () => {
  assert.equal(matchesPattern('package.json', 'package.json'), true);
  assert.equal(matchesPattern('package.json', 'worker/package.json'), false);
  assert.equal(matchesPattern('package.json', 'package.json.bak'), false);
});

test('a pattern shape it cannot reason about throws instead of guessing', () => {
  // A matcher that quietly disagrees with GitHub lets a deploy through and
  // says nothing, which is the exact failure this whole check is about.
  assert.throws(() => matchesPattern('src/*.js', 'src/a.js'), /cannot reason about/);
  assert.throws(() => matchesPattern('!**/*.md', 'a.md'), /negations/);
});

test('the real bug: src/mcp in the bundle and not in the filter', () => {
  // The filter exactly as main carries it, and the six files that are compiled
  // into the deployed Worker regardless.
  const asMainHasIt = [
    'worker/**',
    'src/fleet/**',
    'src/core/**',
    'package.json',
    'package-lock.json',
    '.github/workflows/worker.yml',
    '!**/*.md',
  ];
  const bundled = ['worker/src/worker.js', 'src/core/text.js', 'src/mcp/http.js', 'src/mcp/oauth.js'];
  assert.deepEqual(uncovered(asMainHasIt, bundled), ['src/mcp/http.js', 'src/mcp/oauth.js']);

  // And with the fix, nothing is uncovered.
  assert.deepEqual(uncovered([...asMainHasIt, 'src/mcp/**'], bundled), []);
});

test('the markdown negation is honoured rather than assumed away', () => {
  // `!**/*.md` is real: a markdown file inside a named directory is excluded,
  // so counting it as uncovered would fail a correct filter forever.
  const patterns = ['worker/**', '!**/*.md'];
  assert.deepEqual(uncovered(patterns, ['worker/README.md']), []);
  assert.deepEqual(uncovered(patterns, ['worker/src/worker.js']), []);
  assert.deepEqual(uncovered(patterns, ['src/mcp/http.js']), ['src/mcp/http.js']);
});

test('a negation it does not understand throws rather than being ignored', () => {
  // Ignoring an unknown negation would over-report; treating it as a match
  // would under-report. Neither is an answer, so it refuses.
  assert.throws(() => uncovered(['worker/**', '!worker/vendor/**'], ['worker/a.js']), /does not understand/);
});

test('prefixes are what the changes job is searched for, with no trailing slash', () => {
  assert.deepEqual(prefixes(['worker/**', 'src/mcp/**', 'package.json', '!**/*.md']), [
    'worker',
    'src/mcp',
  ]);
});

test('the workflow on disk passes its own rules', () => {
  // A cheap tripwire on the thing the whole check is about, without paying for
  // an esbuild run in the suite: every directory the trigger names has to
  // appear in the changes job, and src/mcp has to be named at all.
  const wf = readFileSync('.github/workflows/worker.yml', 'utf8');
  assert.match(wf, /- 'src\/mcp\/\*\*'/, 'the deploy filter must name src/mcp — six of its files are in the bundle');
  assert.match(wf, /src\/mcp\/\*/, 'the changes job must gate on it too');
});

/**
 * A build stage in #2221's layout: the context copied into /src, then the
 * bundle made in /src/worker.
 *
 * @param {...string} copies
 */
const stage = (...copies) => ['FROM n AS build', 'WORKDIR /src', ...copies, 'WORKDIR /src/worker', 'RUN ./node_modules/.bin/esbuild src/worker.js --bundle'].join('\n');

test('the container build stage is read for what it copies, and only from the context', () => {
  const copies = buildStageCopies([
    'FROM node AS build',
    'WORKDIR /src',
    'COPY package.json package-lock.json ./',
    'COPY src ./src',
    '# a comment \\',
    'COPY worker/src ./worker/src',
    'WORKDIR worker',
    'RUN ./node_modules/.bin/esbuild src/worker.js --bundle \\',
    '      --outfile=dist/worker.mjs',
    'FROM debian',
    'COPY --from=build /src/worker/dist/worker.mjs /opt/x/',
  ].join('\n'));
  assert.deepEqual(copies, [
    { source: 'package.json', dir: false },
    { source: 'package-lock.json', dir: false },
    { source: 'src', dir: true },
    { source: 'worker/src', dir: true },
  ]);
});

test('the real bug: sandbox/mcp-wire.mjs in the bundle and not copied into the image', () => {
  // worker/Containerfile as #2223 first had it, and what src/mcp imports.
  const before = buildStageCopies(stage('COPY src ./src', 'COPY openapi.json ./', 'COPY worker/src ./worker/src'));
  const bundled = ['worker/src/worker.js', 'src/mcp/server.js', 'sandbox/mcp-wire.mjs', 'openapi.json'];
  assert.deepEqual(notCopied(before, bundled), ['sandbox/mcp-wire.mjs']);
  // The fix copies that one file, and the directory it is in stays out.
  const after = buildStageCopies(stage('COPY src ./src', 'COPY sandbox/mcp-wire.mjs ./sandbox/', 'COPY openapi.json ./', 'COPY worker/src ./worker/src'));
  assert.deepEqual(notCopied(after, bundled), []);
  assert.deepEqual(notCopied(after, ['sandbox/hook.mjs']), ['sandbox/hook.mjs']);
});

test('where a COPY lands follows WORKDIR, and the bundle is made from the repository’s worker/', () => {
  // #2221 moved the esbuild step into `WORKDIR /src/worker`, and this read
  // any WORKDIR but /src as a layout it could not follow, which failed every
  // deploy. Both layouts are the same tree.
  const files = ['COPY src ./src', 'COPY sandbox/mcp-wire.mjs ./sandbox/', 'COPY worker/src ./worker/src'];
  const before2221 = buildStageCopies(['FROM n', 'WORKDIR /src', ...files, 'RUN cd worker && ./node_modules/.bin/esbuild src/worker.js --bundle'].join('\n'));
  assert.deepEqual(buildStageCopies(stage(...files)), before2221);
  // The repository can be anywhere, so long as everything lands under it.
  assert.deepEqual(buildStageCopies(['FROM n', 'WORKDIR /app', ...files, 'WORKDIR worker', 'RUN esbuild src/worker.js'].join('\n')), before2221);
  // A destination is resolved against the WORKDIR in force AT ITS LINE: the
  // same COPY after the move lands in /src/worker/sandbox, where
  // `../../sandbox/mcp-wire.mjs` from /src/src/mcp does not look.
  assert.throws(
    () => buildStageCopies(['FROM n', 'WORKDIR /src', 'COPY src ./src', 'WORKDIR /src/worker', 'COPY sandbox/mcp-wire.mjs ./sandbox/', 'RUN esbuild src/worker.js'].join('\n')),
    /puts sandbox\/mcp-wire\.mjs at \/src\/worker\/sandbox\/mcp-wire\.mjs, and the repository is at \/src/,
  );
  // An absolute destination is followed too, and a directory's contents land
  // in the destination itself.
  assert.deepEqual(buildStageCopies(stage('COPY src /src/src', 'COPY worker/src /src/worker/src')), [{ source: 'src', dir: true }, { source: 'worker/src', dir: true }]);
  assert.throws(() => buildStageCopies(stage('COPY src ./')), /puts src at \/src, and the repository is at \/src/);
  // Bundled anywhere but worker/, whose files the check's list is of.
  assert.throws(() => buildStageCopies(['FROM n', 'WORKDIR /src', ...files, 'RUN esbuild src/worker.js'].join('\n')), /bundles in \/src, and the repository's worker\/ is at \/src\/worker/);
  assert.throws(() => buildStageCopies(['FROM n', 'WORKDIR /src', ...files].join('\n')), /no esbuild of src\/worker\.js/);
});

test('a COPY it cannot reason about throws instead of guessing', () => {
  assert.throws(() => buildStageCopies(stage('COPY src/*.js ./src/')), /cannot reason about/);
  assert.throws(() => buildStageCopies(stage('COPY sandbox/mcp-wire.mjs ./lib/')), /relative imports look for it at \/src\/sandbox\/mcp-wire\.mjs/);
  assert.throws(() => buildStageCopies(stage('COPY ../x ./x')), /cannot reason about/);
  assert.throws(() => buildStageCopies('FROM n\nWORKDIR $HOME\nCOPY src ./src\n'), /a WORKDIR this check cannot reason about/);
  assert.throws(() => buildStageCopies(stage()), /no COPY/);
});

test('worker/Containerfile on disk copies sandbox/mcp-wire.mjs and nothing else of sandbox/', () => {
  const copies = buildStageCopies(readFileSync('worker/Containerfile', 'utf8'));
  assert.deepEqual(copies.filter((c) => c.source.startsWith('sandbox')), [{ source: 'sandbox/mcp-wire.mjs', dir: false }]);
});
