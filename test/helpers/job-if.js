// Whether a workflow job runs, by its `if:`, evaluated as GitHub would for
// one run. Shared by the tests that hold a `changes` job's answer to the jobs
// it decides for (test/ios-changes.test.js, test/mac-host-changes.test.js,
// test/codeql-changes.test.js):
// the guard is a line of YAML nothing else executes, and removing it is a
// change every other check reads as fine.
//
// The expression is translated to JavaScript and run, which holds for the
// operators these use (`!`, `&&`, `||`, `==`, `!=`, parentheses, string
// literals). Anything else it names fails here rather than being guessed at.
// With no status function in it, GitHub puts `success()` in front, and so
// does this. `${{ }}` around it is taken off, as GitHub does.

import assert from 'node:assert/strict';

/**
 * @param {any} job  the job, as js-yaml read it from the workflow
 * @param {object} run
 * @param {Record<string, any>} run.github  e.g. { event_name: 'push', ref: 'refs/heads/main' }, or
 *   { event_name: 'release', event: { release: { prerelease: false } } }
 * @param {Record<string, { result?: string, outputs?: Record<string, string> }>} [run.needs]
 *   each need's result (default success) and outputs (default none)
 * @param {boolean} [run.cancelled]
 * @returns {boolean}
 */
export function jobRuns(job, { github, needs = {}, cancelled = false }) {
  const names = [job.needs ?? []].flat().map(String);
  for (const n of Object.keys(needs)) assert.ok(names.includes(n), `the job does not need ${n}, so its result cannot reach its if:`);
  const ctx = Object.fromEntries(names.map((n) => [n, { result: needs[n]?.result ?? 'success', outputs: needs[n]?.outputs ?? {} }]));
  const success = () => !cancelled && names.every((n) => ctx[n].result === 'success');
  let expr = String(job.if ?? 'success()').trim().replace(/^\$\{\{([\s\S]*)\}\}$/, '$1');
  const idents = expr.replace(/'[^']*'/g, '').match(/needs\.[\w-]+\.[\w.]+|[A-Za-z_][\w.]*/g) || [];
  for (const name of idents) {
    assert.match(name, /^(github\.(event_name|ref|event\.release\.prerelease)|needs\.[\w-]+\.(result|outputs\.\w+)|cancelled|success|always|failure)$/,
      `the if: names ${name}, which this evaluator does not know — extend it rather than guess`);
  }
  if (!/\b(success|always|failure|cancelled)\(\)/.test(expr)) expr = `success() && (${expr})`;
  const js = expr
    .replace(/needs\.([\w-]+)\./g, (_, n) => `needs[${JSON.stringify(n)}].`)
    // A property the event does not carry is null to GitHub, not an error.
    .replace(/\bgithub\.event\./g, 'github.event?.').replace(/\.release\./g, '.release?.')
    .replace(/([!=])=/g, '$1==');
  return new Function('github', 'needs', 'success', 'always', 'failure', 'cancelled', `return (${js});`)(
    github, ctx, success, () => true, () => !success() && !cancelled, () => cancelled,
  );
}
