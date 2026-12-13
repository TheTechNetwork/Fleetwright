// What the documents may still say about a shared coordinator and the admin
// token, now that there is one and the other is gone (CONTRACT-T §15.14).
//
// TWO SENTENCES THAT WERE TRUE AND ARE NOT. Until 9 December 2026 three
// documents said there was no shared coordinator and never would be; the
// owner reversed that, and a reader who finds the old sentence is told the
// opposite of what runs on fltwrt.com. Until 10 December 2026 a dozen told an
// operator to set FLEETWRIGHT_API_TOKEN, or to curl with it; the coordinator
// now ignores it, so a reader who follows one of them sets a secret that opens
// nothing, or keeps one they were told to delete. Both are prose a person
// acts on, which is why a stale copy costs more here than in a comment.
//
// SO THE RULE IS ABOUT WHAT A READER IS TOLD, as archived-surfaces is for
// Telegram's settings. The token's name may appear only in a paragraph that
// says the coordinator ignores it: the deprecation note, in
// coordinator-deploy.md and the changelog, which is the one place a
// self-hoster still needs the name, to delete it. And the note itself must be
// there, or deleting every mention would pass.
//
// AND ONE TABLE A SELF-HOSTER DECIDES BY. coordinator-deploy.md lists the
// Cloudflare bindings the container runs without, and what each absence costs
// there. Round B added DIRECTORY_RATE_LIMIT to the configs and not to that
// table, so a reader choosing the container was told sign-in was the only
// thing left unmetered. The list is read from the fork-safe config, which is
// the one a container mirrors, so a binding added there without a row fails.
//
// AND THE RUNBOOK FOR MOVING (tenancy Round C), which the owner follows a
// step at a time on production. Its sentences are quoted to say what a person
// will see, and its hand-edit line is pasted onto machines, so both are held
// to the code that produces them; its table of tests names files and test
// names that must still exist, or the table is a claim nothing backs.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { handEdit, mcpNotice, movedAwayText, reminderText } from '../src/fleet/coordinator/moving.js';
import { MOVING_WORDS } from './helpers/moving-words.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

/** Every Markdown file under docs/, at any depth, and the root documents a reader starts from. */
function documents() {
  /** @type {string[]} */
  const files = ['README.md', 'ROADMAP.md', 'CHANGELOG.md', 'CONTRIBUTING.md'];
  const walk = (/** @type {string} */ dir) => {
    for (const e of readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = path.join(dir, e.name);
      if (e.isDirectory()) walk(rel);
      else if (e.name.endsWith('.md')) files.push(rel);
    }
  };
  walk('docs');
  return files.map((file) => ({ file, body: readFileSync(path.join(ROOT, file), 'utf8') }));
}

/** Paragraphs as a reader meets them: split on blank lines, with each line break read as a space. */
const paragraphs = (/** @type {string} */ body) => body.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, ' '));

test('no document still says there is no shared coordinator', () => {
  const offenders = documents()
    .filter(({ body }) => paragraphs(body).some((p) => /there is no shared coordinator/i.test(p)))
    .map(({ file }) => file);
  assert.deepEqual(
    offenders,
    [],
    `these still say there is no shared coordinator, which stopped being true on 9 December 2026 (docs/tenancy.md):\n${offenders.join('\n')}`,
  );
});

test('the removed admin token is named only where a reader is told the coordinator ignores it', () => {
  /** @type {string[]} */
  const offenders = [];
  for (const { file, body } of documents()) {
    for (const p of paragraphs(body)) {
      if (!p.includes('FLEETWRIGHT_API_TOKEN')) continue;
      if (/ignores `FLEETWRIGHT_API_TOKEN`/.test(p)) continue;
      offenders.push(`${file}: ${p.slice(0, 120)}…`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `these name FLEETWRIGHT_API_TOKEN outside the deprecation note, so a reader may set or use a secret that opens nothing:\n${offenders.join('\n')}`,
  );
});

test('the deprecation note is where a self-hoster looks, and says what to do', () => {
  // The rule above passes on a tree that mentions the token nowhere, which is
  // also a tree where somebody updating their own coordinator is never told
  // to delete it, or that the update ignores it.
  const deploy = paragraphs(readFileSync(path.join(ROOT, 'docs/coordinator-deploy.md'), 'utf8'));
  const note = deploy.find((p) => /ignores `FLEETWRIGHT_API_TOKEN`/.test(p));
  assert.ok(note, 'docs/coordinator-deploy.md no longer carries the deprecation note');
  assert.match(note, /wrangler secret delete FLEETWRIGHT_API_TOKEN/, 'the note no longer says how to delete it');
  assert.match(note, /FLEETWRIGHT_FIRST_ADMIN/, 'the note no longer says how an admin is recovered');
});

test('every binding the container runs without has a row saying what that costs', () => {
  const config = readFileSync(path.join(ROOT, 'worker/wrangler.toml'), 'utf8');
  const absent = [...config.matchAll(/^\[\[(?:ratelimits|send_email)\]\]\s*\nname\s*=\s*"([A-Z_]+)"/gm)].map((m) => m[1]);
  // Named, so a config this regex stopped reading cannot pass with nothing to check.
  assert.ok(absent.includes('SIGNIN_RATE_LIMIT') && absent.includes('EMAIL'), `read no bindings from worker/wrangler.toml: ${absent.join(', ')}`);
  const deploy = readFileSync(path.join(ROOT, 'docs/coordinator-deploy.md'), 'utf8');
  const section = deploy.split(/^## /m).find((s) => s.startsWith('In a container'));
  assert.ok(section, 'docs/coordinator-deploy.md has no section on the container');
  const rows = new Set([...section.matchAll(/^\| `([A-Z_]+)` \|/gm)].map((m) => m[1]));
  const missing = absent.filter((name) => !rows.has(name));
  assert.deepEqual(missing, [], `the container runs without these, and its table in docs/coordinator-deploy.md does not say so:\n${missing.join('\n')}`);
});

/** The "Moving to fltwrt.com" section of docs/tenancy.md, as written. */
function movingSection() {
  const body = readFileSync(path.join(ROOT, 'docs/tenancy.md'), 'utf8');
  const section = body.split(/^## /m).find((s) => s.startsWith('Moving to fltwrt.com'));
  assert.ok(section, 'docs/tenancy.md has no "Moving to fltwrt.com" section');
  return section;
}

test('the moving runbook quotes what the fleet and the phones actually say, and the line a machine is moved by', () => {
  const section = movingSection().replace(/\s+/g, ' ');
  const move = { from: 'https://fleet.thetech.network', to: 'https://bbb.fltwrt.com', retiresAt: Date.UTC(2027, 3, 4) };
  for (const said of [
    mcpNotice(move),
    reminderText(move, 2, 3),
    movedAwayText(move.to),
    handEdit(move.to),
    MOVING_WORDS.cannotTell,
    MOVING_WORDS.notSeen,
  ]) {
    assert.ok(section.includes(said), `docs/tenancy.md no longer says what the code says:\n${said}`);
  }
});

test('the moving runbook has every step from 0 to 10, and the settings it names are the ones read', () => {
  const section = movingSection();
  const runbook = section.split(/^### /m).find((s) => s.startsWith('The runbook'));
  assert.ok(runbook, 'the section has no runbook');
  const steps = [...runbook.matchAll(/^\| (\d+) \|/gm)].map((m) => Number(m[1]));
  assert.deepEqual(steps, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  const tenants = readFileSync(path.join(ROOT, 'src/fleet/coordinator/tenants.js'), 'utf8');
  const deploy = readFileSync(path.join(ROOT, 'worker/deploy-hosts.sh'), 'utf8');
  for (const name of ['FLEETWRIGHT_LEGACY_MOVED', 'FLEETWRIGHT_LEGACY_RETIRES']) {
    assert.ok(section.includes(`\`${name}\``), `the runbook does not name ${name}`);
    assert.ok(tenants.includes(`env.${name}`), `${name} is no longer read by tenants.js`);
    assert.ok(deploy.includes(name), `${name} is no longer checked by the deploy`);
  }
});

test('every test the moving table names still exists under that name', () => {
  const section = movingSection();
  const table = section.split(/^### /m).find((s) => s.startsWith('What the tests hold'));
  assert.ok(table, 'the section has no table of tests');
  const rows = [...table.matchAll(/^\| (M\d) \|[^|]*\| ([^|]+) \|$/gm)];
  assert.deepEqual(rows.map((r) => r[1]), ['M1', 'M2', 'M3', 'M4', 'M5', 'M6', 'M7']);
  for (const [, id, where] of rows) {
    const files = [...where.matchAll(/`([^`]+\.test\.js)`/g)].map((m) => m[1]);
    assert.ok(files.length > 0, `${id} names no test file`);
    const named = files.some((f) => readFileSync(path.join(ROOT, f), 'utf8').includes(`test('${id}:`));
    assert.ok(named, `${id}: none of ${files.join(', ')} has a test named ${id}`);
  }
});
