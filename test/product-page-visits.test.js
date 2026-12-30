// The product page counts its visits only where a deploy says so.
//
//   node --test test/product-page-visits.test.js
//
// The repository is public, so the default matters most: a copy must never
// report its visitors to anybody. And the privacy page says no analytics,
// so it has to say otherwise exactly where the product page counts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../worker/src/demo-worker.js';
import { DOCS, PRIVACY } from '../worker/src/pages.js';

const KEY = 'pub_01MB25J2ASCQYENXJTEFDXRFZW';
const LINE = `<script defer src="https://app.eyeballed.dev/script.js" data-key="${KEY}"></script>`;

/** @param {string} path @param {Record<string, string>} [env] */
const get = async (path, env = {}) => (await worker.fetch(new Request(`https://fleetdemo.thetech.network${path}`), env)).text();

test('with no key, both pages are what the repository says, and load nothing', async () => {
  for (const env of [{}, { FLEETWRIGHT_EYEBALLED_KEY: '' }]) {
    for (const path of ['/', '/docs']) assert.equal(await get(path, env), DOCS);
    assert.equal(await get('/privacy', env), PRIVACY);
  }
  for (const page of [DOCS, PRIVACY]) assert.doesNotMatch(page, /<script|eyeballed/i);
});

test('no committed configuration sets a key', () => {
  for (const file of ['wrangler.toml', 'wrangler.production.toml', 'wrangler.demo.toml']) {
    const text = readFileSync(new URL(`../worker/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(text.replace(/^\s*#.*$/gm, ''), /EYEBALLED|pub_/);
  }
});

test('with a key, the product page carries the one line, in its head', async () => {
  for (const path of ['/', '/docs']) {
    const html = await get(path, { FLEETWRIGHT_EYEBALLED_KEY: KEY });
    assert.equal(html.split(LINE).length, 2);
    assert.equal(html.replace(LINE, ''), DOCS);
    assert.ok(html.indexOf(LINE) < html.indexOf('</head>'));
  }
});

test('with a key, the privacy page says what is counted, and is not counted itself', async () => {
  const html = await get('/privacy', { FLEETWRIGHT_EYEBALLED_KEY: KEY });
  assert.doesNotMatch(html, /<script/);
  assert.match(html, /<h2>Our product page<\/h2>/);
  assert.match(html, /Eyeballed/);
});

test('an address that carries anything but campaign tags is not counted', async () => {
  // The script sends the page's address with its query.
  const env = { FLEETWRIGHT_EYEBALLED_KEY: KEY };
  assert.ok((await get('/?utm_source=newsletter', env)).includes(LINE));
  for (const query of ['?token=abc', '?utm_source=a&session=b', '?abc']) assert.equal(await get(`/${query}`, env), DOCS);
});

test('a key that is not one puts nothing on the page', async () => {
  for (const key of ['pub_short', `${KEY}"><script>alert(1)</script>`, `sk_${KEY}`]) {
    assert.equal(await get('/', { FLEETWRIGHT_EYEBALLED_KEY: key }), DOCS);
    assert.equal(await get('/privacy', { FLEETWRIGHT_EYEBALLED_KEY: key }), PRIVACY);
  }
});

test('the demo fleet answers as before', async () => {
  const answer = await get('/api/nothing-here', { FLEETWRIGHT_EYEBALLED_KEY: KEY });
  assert.doesNotMatch(answer, /eyeballed/i);
});
