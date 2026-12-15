// A line that asks what a command does, or that the command does not take,
// runs nothing: on every command, at the hub's door and at the command line.
//
//   node --test test/command-refusal.test.js
//
// Every command used to ignore what it did not read. `fleetwright update ?`
// and `fleetwright update --help` were `/update`, and on a real box root
// asking what the command does installed a release. The update itself is
// proven end to end in test/update-not-running-yet.test.js; this holds the
// rule for the rest, through dispatch, with a context any command that ran
// would trip over.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { dispatch, COMMANDS } from '../src/adapters/commands.js';

const ROOT = new URL('..', import.meta.url).pathname;

/** A context where any command that runs throws, so the reply says it ran. */
const untouchable = () => /** @type {any} */ (new Proxy({ cfg: { loginEnabled: true, hostname: 'h' } }, {
  get(target, key) {
    if (key === 'cfg' || key === 'then') return target[/** @type {'cfg'} */ (key)];
    throw new Error(`ran: read ctx.${String(key)}`);
  },
}));

test('every command answers --help, -h and ? with its usage and runs nothing', async () => {
  for (const [name, def] of Object.entries(COMMANDS)) {
    // `-h` to /labels is the label `h` coming off: its words start with a
    // dash (parse's dashWords), and `--help` is its help.
    for (const ask of def.dashWords ? ['--help', '?'] : ['--help', '-h', '?']) {
      const r = await dispatch(untouchable(), `/${name} ${ask}`);
      assert.equal(r.ok, true, `/${name} ${ask}: ${r.text}`);
      assert.equal(r.text, `Usage: ${def.usage}\n${def.help}`, `/${name} ${ask}`);
    }
  }
});

test('every command refuses a flag it does not take, and runs nothing', async () => {
  for (const [name, def] of Object.entries(COMMANDS)) {
    const r = await dispatch(untouchable(), `/${name} --not-a-flag`);
    assert.equal(r.ok, false, `/${name}: ${r.text}`);
    const said = def.secretWords ? 'one of the words it was given' : '--not-a-flag';
    assert.equal(r.text, `${name} does not take ${said}, so nothing was done.\n\nUsage: ${def.usage}\n${def.help}`);
  }
  // A credential that starts with two dashes reads as a flag, and is not
  // repeated. One dash is a word to these commands (dashWords).
  const token = await dispatch(untouchable(), '/link github --gh0_secret');
  assert.equal(token.ok, false);
  assert.doesNotMatch(token.text, /gh0_secret/, token.text);
  // A word, to a command whose usage names none.
  const words = await dispatch(untouchable(), '/list everything');
  assert.match(words.text, /^list does not take “everything”, so nothing was done\.$/m, words.text);
});

test('what the sidecar and the buttons send is still taken', async () => {
  // Each of these reaches its command, which answers whatever it answers
  // on a context with nothing in it, and never with the refusal or the
  // usage. Taken from sidecar.js's command lines and the buttons
  // commands.js offers.
  for (const line of [
    '/new api --safe --profile=reviewer --secret=s --archive=o/r --box-secrets=yes',
    '/resume api --box-secrets=no',
    '/logs --session=api 40',
    '/update --restart', '/update --apply', '/update --check',
    '/updates --fresh',
    '/upgrade --apply', '/upgrade --held 0123456789abcdef',
    '/boxengines --engines= --providers=openrouter --spawn-engines=',
    '/egressallow --site=example.com --kind=https --scope=me --op=add',
    '/egresslan --to=on', '/egresslan --to=off',
    '/setuptoken --login 123 key', '/connect --host', '/link github tok --host', '/verify github --host', '/unlink github --host',
    '/provision macos 60 --image xcode-27',
  ]) {
    const r = await dispatch(untouchable(), line);
    const def = COMMANDS[/^\/(\w+)/.exec(line)?.[1] ?? ''];
    assert.doesNotMatch(r.text, / does not take .*, so nothing was done\./, `${line}: ${r.text}`);
    assert.notEqual(r.text, `Usage: ${def.usage}\n${def.help}`, line);
  }
});

test('the app takes a label off with /labels -gpu', async (t) => {
  // sidecar.js sends a remove as `/labels -gpu`. Read as a flag, it left the
  // command no word, and the label stayed while the app was shown the list.
  const stateDir = mkdtempSync(path.join(tmpdir(), 'labels-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const ctx = /** @type {any} */ ({ cfg: { stateDir, hostname: 'h', loginEnabled: true } });
  assert.deepEqual((await dispatch(ctx, '/labels +gpu')).setLabels, ['gpu']);
  const off = await dispatch(ctx, '/labels -gpu');
  assert.equal(off.ok, true, off.text);
  assert.deepEqual(off.setLabels, []);
});

test('fleetwright’s own commands print the usage for --help and refuse what they do not take', () => {
  const run = (/** @type {string[]} */ args) => spawnSync(process.execPath, ['bin/fleetwright', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 20_000,
    env: { ...process.env, FLEETWRIGHT_ENV_FILE: path.join(tmpdir(), 'no-such-fleetwright.env'), FLEETWRIGHT_PORT: '9' },
  });
  for (const args of [['doctor', '--help'], ['serve', '?'], ['hook', '-h'], ['grant', '--help'], ['join', '--help'], ['?']]) {
    const r = run(args);
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /^ {2}fleetwright doctor {13}check this box can run sessions$/m, args.join(' '));
  }
  const bad = run(['doctor', '--repiar']);
  assert.equal(bad.status, 2, bad.stdout + bad.stderr);
  assert.match(bad.stderr, /^doctor does not take --repiar, so nothing was done\.$/m, bad.stderr);
  assert.doesNotMatch(bad.stdout, /tmux installed/, 'the doctor ran');
  const serve = run(['serve', 'now']);
  assert.equal(serve.status, 2, serve.stdout + serve.stderr);
  assert.match(serve.stderr, /^serve does not take “now”, so nothing was done\.$/m);
});
