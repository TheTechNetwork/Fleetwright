#!/usr/bin/env node
// A `gh` for test/rolling-publish.test.js: the few calls the rolling-channel
// publish step makes, answered from a state directory the test writes, with
// every write recorded in it rather than sent anywhere.
//
// It answers with the JSON GitHub returns and then applies the step's own
// `--jq` with the real jq, so the filtering the step does is tested as the
// step does it; nothing here decides what counts as superseded.
//
// The state directory ($FAKE_GH_STATE):
//   history.json  commits in order, oldest first. compare answers from it the
//                 way GitHub does for a linear main, and `diverged` for a
//                 commit not in it.
//   tag           where refs/tags/rolling points; absent, the tag does not exist
//   runs.json     the workflow-runs listing, and runs-after-refusal.json, if
//                 present, once a move has been refused: a merge landing
//                 between the step's first question and its write
//   refuse        present: the PATCH is refused with the 403 GitHub gave
//   writes        appended: one line per write the step made

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const state = /** @type {string} */ (process.env.FAKE_GH_STATE);
const at = (/** @type {string} */ f) => path.join(state, f);
const args = process.argv.slice(2);
const jqAt = args.indexOf('--jq');
const jq = jqAt >= 0 ? args[jqAt + 1] : null;
const flag = (/** @type {string} */ name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

/** @param {unknown} body */
function answer(body) {
  const json = JSON.stringify(body);
  if (!jq) return void process.stdout.write(json + '\n');
  const r = spawnSync('jq', ['-r', jq], { input: json, encoding: 'utf8', env: process.env });
  if (r.error) throw r.error;
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  process.exit(r.status ?? 1);
}
const refuse = (/** @type {string} */ msg) => {
  process.stderr.write(`gh: ${msg}\n`);
  process.exit(1);
};
const wrote = (/** @type {string} */ line) => appendFileSync(at('writes'), line + '\n');

const [cmd, sub] = args;
if (cmd === 'release') {
  if (sub === 'create') refuse('a release with the same tag name already exists: rolling');
  if (sub === 'upload') {
    wrote(`upload ${args.slice(3).filter((a) => !a.startsWith('--')).map((a) => path.basename(a)).join(' ')}`);
    process.exit(0);
  }
  if (sub === 'delete-asset') {
    wrote(`delete-asset ${args[3]}`);
    process.exit(0);
  }
  if (sub === 'view') answer({ assets: [] });
} else if (cmd === 'api') {
  const method = flag('-X') ?? 'GET';
  const url = /** @type {string} */ (args.slice(1).find((a, i) => !a.startsWith('-') && !['-X', '--jq', '-f', '-F'].includes(args[i])));
  const route = url.split('?')[0];
  const repo = /** @type {string} */ (process.env.GH_REPO);

  if (route === `repos/${repo}/git/refs/tags/rolling`) {
    if (method === 'PATCH') {
      const sha = /** @type {string} */ (flag('-f')).replace(/^sha=/, '');
      if (existsSync(at('refuse'))) {
        writeFileSync(at('refused'), '');
        refuse('Resource not accessible by integration (HTTP 403)');
      }
      wrote(`move rolling ${sha}`);
      writeFileSync(at('tag'), sha);
      answer({ ref: 'refs/tags/rolling', object: { sha, type: 'commit' } });
    }
    if (!existsSync(at('tag'))) refuse('Not Found (HTTP 404)');
    answer({ ref: 'refs/tags/rolling', object: { sha: readFileSync(at('tag'), 'utf8').trim(), type: 'commit' } });
  }

  const compare = route.match(new RegExp(`^repos/${repo}/compare/([0-9a-f]+)\\.\\.\\.([0-9a-f]+)$`));
  if (compare) {
    const history = JSON.parse(readFileSync(at('history.json'), 'utf8'));
    const [base, head] = [history.indexOf(compare[1]), history.indexOf(compare[2])];
    const status = base < 0 || head < 0 ? 'diverged' : head > base ? 'ahead' : head < base ? 'behind' : 'identical';
    answer({ status });
  }

  if (route === `repos/${repo}/actions/workflows/host-release.yml/runs`) {
    const after = existsSync(at('refused')) && existsSync(at('runs-after-refusal.json'));
    answer({ workflow_runs: JSON.parse(readFileSync(at(after ? 'runs-after-refusal.json' : 'runs.json'), 'utf8')) });
  }
}
refuse(`the fake does not know \`gh ${args.join(' ')}\` — teach it rather than letting the step guess`);
