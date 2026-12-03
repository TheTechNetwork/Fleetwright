// The images are ordered for the layer cache: what changes least first.
//
// A change rebuilds its own layer and every layer after it, and an ARG is in
// the environment of every RUN after it, so a new value rebuilds every RUN
// below it whether that RUN reads it or not. The session image declared
// CLAUDE_VERSION above the browser and the engines, so each Claude Code bump,
// which Renovate makes most weeks, downloaded Chromium and reinstalled Codex
// and OpenCode; and its scripts sat above both, so an edit to hook.mjs did the
// same. Read as text because no container engine runs here: what is pinned is
// the order, which is the contract, and a rename of a layer's contents that
// keeps its place passes.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (/** @type {string} */ p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

/** The line an instruction starting with `start` is on. @param {string} file @param {string} start */
function lineOf(file, start) {
  const i = file.split('\n').findIndex((l) => l.startsWith(start));
  assert.ok(i >= 0, `no line starts with ${start}`);
  return i;
}

test('the session image installs the browser and the engines above every pin Renovate moves and every script of its own', () => {
  const f = read('sandbox/Containerfile');
  const chromium = lineOf(f, 'RUN if [ "$WITH_CHROMIUM" = "1" ]');
  const bubblewrap = f.split('\n').findIndex((l, i) => i > chromium && l.startsWith('RUN if [ "$WITH_ENGINES" = "1" ]') && f.split('\n')[i + 1].includes('bubblewrap'));
  assert.ok(bubblewrap > chromium, 'bubblewrap follows the browser');
  const engines = lineOf(f, 'ARG CODEX_VERSION');
  const claude = lineOf(f, 'ARG CLAUDE_VERSION');
  const firstCopy = lineOf(f, 'COPY ');
  assert.ok(chromium < engines && bubblewrap < engines, 'a Codex or OpenCode bump rebuilds neither the browser nor bubblewrap');
  assert.ok(engines < claude, 'a Claude Code bump does not reinstall the engines');
  assert.ok(claude < firstCopy, 'an edit to a script does not reinstall Claude Code');
  assert.ok(lineOf(f, 'ARG WITH_ENGINES') < bubblewrap, 'declared before the first layer that reads it');
});

test('the machine image copies the release last and reads NODE_MAJOR only after the packages', () => {
  const f = read('sandbox/machine/Containerfile');
  assert.ok(lineOf(f, 'RUN apt-get update') < lineOf(f, 'ARG NODE_MAJOR'), 'a new Node major does not rebuild the packages');
  const release = lineOf(f, 'COPY release');
  for (const later of ['RUN install -d', 'COPY --chmod=0755 entrypoint']) {
    assert.ok(lineOf(f, later) < release, `${later} is above the release, which is new on every build`);
  }
  assert.equal(f.split('\n').slice(release + 1).filter((l) => /^(RUN|COPY|ADD) /.test(l)).length, 0, 'nothing is built after the release');
});

test('the coordinator image copies its bundle last, after the account it runs as', () => {
  const f = read('worker/Containerfile');
  const bundle = lineOf(f, 'COPY --from=build /src/worker/dist/worker.mjs');
  assert.ok(lineOf(f, 'RUN useradd') < bundle);
  assert.ok(lineOf(f, 'COPY --from=build /src/worker/node_modules/workerd/bin/workerd') < bundle);
  assert.ok(lineOf(f, 'COPY package.json package-lock.json') < lineOf(f, 'COPY src '), 'dependencies are installed before the source is copied');
});

test('each session image variant keeps its own build cache in CI, per architecture', () => {
  // Shared, each export replaced the last, so only the final variant's layers
  // survived to the next run. The same holds between the two architectures,
  // which build on separate machines into the same cache.
  const wf = read('.github/workflows/sandbox.yml');
  const to = [...wf.matchAll(/cache-to: type=gha,mode=max,scope=(.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(to.sort(), ['engines', 'minimal', 'web', 'web-engines'].map((v) => `session-${v}-\${{ matrix.arch }}`));
  assert.ok(!/cache-(from|to): type=gha(,mode=max)?\n/.test(wf), 'no build reads or writes the shared default scope');
});
