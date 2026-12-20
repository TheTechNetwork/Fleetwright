// The size comment on a pull request (scripts/image-size.mjs). What is held
// here is what a reader of the comment relies on: that it names the images
// the change touched, that a size it could not measure is never written as a
// size, and that one pull request has one comment however often it is pushed.
// The builds themselves need Docker and run in .github/workflows/image-size.yml.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IMAGES, MARKER, imagesTouched, render, upsertComment } from '../scripts/image-size.mjs';

test('a change is measured on the images it goes into, and only those', () => {
  const all = Object.keys(IMAGES);
  for (const [files, want] of /** @type {Array<[string[], string[]]>} */ ([
    [['sandbox/hook.mjs'], ['session', 'session-web', 'session-engines', 'session-web-engines']],
    [['sandbox/machine/Containerfile'], ['machine']],
    [['sandbox/egress/Containerfile'], ['egress']],
    [['src/fleet/coordinator/core.js'], ['coordinator']],
    // The MCP plumbing is in the session image and the Worker's bundle both.
    [['sandbox/mcp-wire.mjs'], ['session', 'session-web', 'session-engines', 'session-web-engines', 'coordinator']],
    [['package-lock.json'], ['coordinator', 'machine']],
    // What the session smoke runs is not in the session image.
    [['scripts/opencode-safe-check.mjs', 'docs/ci.md', 'sandbox/README.md'], []],
    [['.github/workflows/image-size.yml'], all],
  ])) {
    assert.deepEqual(imagesTouched(files), want, files.join(', '));
  }
});

test('the table says each change, signed, and in words where there is no number', () => {
  const body = render([
    { image: 'session', before: { bytes: 800_000_000 }, after: { bytes: 812_500_000 } },
    { image: 'egress', before: { bytes: 9_000_000 }, after: { bytes: 8_990_000 } },
    { image: 'coordinator', before: { bytes: 120_000_000 }, after: { bytes: 120_000_000 } },
    { image: 'machine', before: { absent: true }, after: { bytes: 1_500_000_000 } },
  ], { head: 'abcdef0123456789', base: '0123456789abcdef' });
  assert.ok(body.startsWith(MARKER));
  assert.match(body, /\| Session \(`fleetwright-session:latest`\) \| 800\.0 MB \| 812\.5 MB \| \*\*\+12\.5 MB\*\* \(\+1\.6%\) \|/);
  assert.match(body, /\| Egress proxy \| 9\.0 MB \| 9\.0 MB \| \*\*-10\.0 kB\*\* \(-0\.1%\) \|/);
  assert.match(body, /\| Coordinator container \| 120\.0 MB \| 120\.0 MB \| no change \|/);
  assert.match(body, /\| Machine \| not there \| 1\.50 GB \| new image \|/);
  assert.match(body, /merge base \(0123456\) and at abcdef0/);
});

test('a build that failed, or a job that never reported, is "cannot tell" and never a size', () => {
  const body = render([
    { image: 'session', before: { bytes: 800_000_000 }, after: { error: 'docker build exited 1; its log is in this job' } },
  ], { expected: ['session', 'egress'] });
  assert.match(body, /\| Session \(`fleetwright-session:latest`\) \| 800\.0 MB \| did not build \| cannot tell \|/);
  assert.match(body, /\| Egress proxy \| cannot tell \| cannot tell \| cannot tell \|/);
  assert.match(body, /Session \(`fleetwright-session:latest`\), after: docker build exited 1/);
  assert.match(body, /Egress proxy: its job did not report/);
  assert.doesNotMatch(body, /no change|0 B/);
});

test('a pull request that no longer changes an image says so', () => {
  assert.match(render([], { expected: [] }), /no longer changes a container image/);
});

/**
 * GitHub's comments endpoints, as far as the upsert uses them.
 * @param {Array<Array<{ id: number, body: string, user: { login: string } }>>} pages
 */
function github(pages) {
  /** @type {Array<{ method: string, url: string, body?: any }>} */
  const calls = [];
  /** @type {typeof globalThis.fetch} */
  const fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.push({ method, url: String(url), body: init.body ? JSON.parse(String(init.body)) : undefined });
    const page = Number(new URL(String(url)).searchParams.get('page') || 0);
    const json = method === 'GET' ? pages[page - 1] ?? [] : {};
    return /** @type {Response} */ (/** @type {unknown} */ ({ ok: true, status: 200, json: async () => json }));
  };
  return { calls, fetch };
}

const bot = { login: 'github-actions[bot]' };
const base = { repo: 'o/r', pr: 7, token: 't', api: 'https://api.test' };

test('a later run edits the comment it wrote, on whatever page it is, and not a person\'s quote of it', async () => {
  const filler = Array.from({ length: 100 }, (_, i) => ({ id: i, body: 'hello', user: { login: 'someone' } }));
  const gh = github([
    filler,
    [{ id: 500, body: `${MARKER}\nquoted by a person`, user: { login: 'someone' } }, { id: 501, body: `${MARKER}\nold`, user: bot }],
  ]);
  const did = await upsertComment({ ...base, body: `${MARKER}\nnew`, hadImages: true, fetch: gh.fetch });
  assert.equal(did, 'edited');
  const writes = gh.calls.filter((c) => c.method !== 'GET');
  assert.deepEqual(writes, [{ method: 'PATCH', url: 'https://api.test/repos/o/r/issues/comments/501', body: { body: `${MARKER}\nnew` } }]);
});

test('the first run adds one comment, and a pull request that never changed an image gets none', async () => {
  const first = github([[]]);
  assert.equal(await upsertComment({ ...base, body: `${MARKER}\nsizes`, hadImages: true, fetch: first.fetch }), 'added');
  assert.deepEqual(first.calls.at(-1), { method: 'POST', url: 'https://api.test/repos/o/r/issues/7/comments', body: { body: `${MARKER}\nsizes` } });

  const never = github([[]]);
  assert.equal(await upsertComment({ ...base, body: render([]), hadImages: false, fetch: never.fetch }), 'nothing');
  assert.deepEqual(never.calls.map((c) => c.method), ['GET']);
});
