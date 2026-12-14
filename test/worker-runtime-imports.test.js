// The node: modules the Worker's bundle imports, against the ones its runtime
// provides.
//
//   node --test test/worker-runtime-imports.test.js
//
// verify.sh bundles the Worker with `--external:node:*`, because a node:
// built-in is the runtime's to provide and not a file esbuild could find. So
// that check passes whatever node: module the bundle names, and whether the
// runtime has it is decided by the compatibility flags: `nodejs_als` gives
// node:async_hooks and nothing else. A bundle that named
// node:diagnostics_channel bundled cleanly here and then failed to load in
// workerd, with "No such module", and the coordinator did not start: a call
// had handed the Sentry SDK's whole namespace to a helper, which kept every
// export of it, Node integrations and all (worker/src/sentry.js, tagFleet).
//
// It asks esbuild for the graph, with the flags verify.sh bundles with, for
// the reason scripts/check-worker-filter.mjs gives: the bundler resolves
// what is reached, after pruning, which is what the runtime loads.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** What each compatibility flag the Worker could name provides; `nodejs_compat` is every node: module. */
const PROVIDES = { nodejs_als: ['node:async_hooks'] };

/** The flags each config the coordinator runs under names. */
function flags() {
  const toml = (/** @type {string} */ file) => {
    const m = /^compatibility_flags\s*=\s*\[([^\]]*)\]/m.exec(readFileSync(file, 'utf8'));
    return m ? [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]) : [];
  };
  const capnp = /compatibilityFlags\s*=\s*\[([^\]]*)\]/.exec(readFileSync('worker/workerd.capnp', 'utf8'));
  return {
    'worker/wrangler.toml': toml('worker/wrangler.toml'),
    'worker/wrangler.production.toml': toml('worker/wrangler.production.toml'),
    'worker/workerd.capnp': capnp ? [...capnp[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]) : [],
  };
}

test('the Worker bundle imports no node: module that a runtime it ships under does not provide', () => {
  const work = mkdtempSync(path.join(tmpdir(), 'worker-imports-'));
  const meta = path.join(work, 'meta.json');
  const run = spawnSync(
    path.resolve('worker/node_modules/.bin/esbuild'),
    [
      'src/worker.js',
      '--bundle',
      '--format=esm',
      '--platform=neutral',
      '--conditions=workerd,worker,browser',
      '--outfile=/dev/null',
      '--external:node:*',
      '--external:cloudflare:*',
      `--metafile=${meta}`,
    ],
    { cwd: 'worker', stdio: 'pipe', encoding: 'utf8' },
  );
  assert.equal(run.status, 0, run.stderr || run.stdout);
  // THE OUTPUT'S IMPORTS, NOT THE INPUTS'. Every file esbuild parsed is an
  // input, pruned or not, and the SDK's Node integrations are parsed on every
  // build; what the output still imports is what workerd will be asked for.
  /** @type {{ outputs: Record<string, { imports: Array<{ path: string }> }> }} */
  const graph = JSON.parse(readFileSync(meta, 'utf8'));
  rmSync(work, { recursive: true, force: true });
  const outputs = Object.values(graph.outputs);
  assert.equal(outputs.length, 1, 'esbuild reported no bundle, so there is nothing to check');
  const named = [...new Set(outputs[0].imports.map((i) => i.path).filter((p) => p.startsWith('node:')))];
  for (const [config, list] of Object.entries(flags())) {
    assert.ok(list.length, `${config} names no compatibility flags, which is not how the coordinator runs`);
    if (list.includes('nodejs_compat')) continue;
    const provided = new Set(list.flatMap((f) => PROVIDES[/** @type {keyof typeof PROVIDES} */ (f)] ?? []));
    assert.deepEqual(named.filter((m) => !provided.has(m)), [], `${config} runs the Worker with ${list.join(', ')}, which does not provide these`);
  }
});
