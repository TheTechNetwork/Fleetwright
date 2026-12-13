// The operator's page on `ops.<domain>/` (src/fleet/coordinator/ops-page.js).
//
// Two halves. As text: its colours and its scale are the design system's
// (test/fixtures/parity/design-tokens.json, and the console's own ring), it is
// served on the operator's host alone and never framed. In a browser, at a
// phone's width, against the Worker's own front door: an operator whose
// session cookie is set sees the fleets, makes one, suspends one, and sees
// inside a fleet only while its admins allow it, with Stop offered at Look
// and fix and not at Look (C-2). Nothing scrolls sideways, and everything
// pressed or typed into is at least 44px tall.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';

import worker from '../worker/src/worker.js';
import minterWorker, { ClaudeLogins } from '../worker/src/minter.js';
import { OPS_STYLE } from '../src/fleet/coordinator/ops-page.js';
import { generateKeyPair, sign } from '../src/fleet/crypto.js';
import { grantInput } from '../src/fleet/protocol/operator-grant.js';
import { keyId } from '../src/fleet/protocol/intent-signature.js';
import { startIssuer } from './helpers/stub-issuer.js';
import { deployment, OPS, DOMAIN, LEGACY } from './helpers/tenant-deployment.js';

/** A value as a regular expression matches it literally, every special character escaped. */
const re = (/** @type {string} */ s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** @type {Awaited<ReturnType<typeof startIssuer>>} */
let issuer;
before(async () => { issuer = await startIssuer(); });
after(() => issuer.close());

const TOKENS = JSON.parse(readFileSync(new URL('./fixtures/parity/design-tokens.json', import.meta.url), 'utf8'));
const CONSOLE = readFileSync(new URL('../src/web/console/console.css', import.meta.url), 'utf8');

test('its colours are the palette\'s and its sizes the scale\'s, and nothing else', () => {
  const palette = new Set(Object.entries(TOKENS.colours).filter(([k]) => k !== '$comment').flatMap(([, v]) => [v.dark, v.light].map((x) => x.toLowerCase())));
  const hexes = [...OPS_STYLE.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => m[0].toLowerCase());
  assert.ok(hexes.length > 10);
  assert.deepEqual(hexes.filter((h) => !palette.has(h)), [], 'a colour off the palette');
  // The ring is the one value not in the shared table (design-system.md
  // says why); it is the console's own.
  for (const ring of OPS_STYLE.match(/rgba\([^)]*\)/g) ?? []) assert.ok(CONSOLE.includes(ring), `${ring} is not the console's ring`);
  /** @param {string} prefix @param {Record<string, number>} scale @param {(v: string) => number} read */
  const held = (prefix, scale, read) => {
    for (const m of OPS_STYLE.matchAll(new RegExp(`--${prefix}-([a-z-]+):\\s*([^;]+);`, 'g'))) {
      const name = m[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      assert.equal(read(m[2]), scale[name], `--${prefix}-${m[1]}`);
    }
  };
  held('t', TOKENS.scales.type.tokens, (v) => Number.parseFloat(v) * 16);
  held('s', TOKENS.scales.space.tokens, (v) => Number.parseFloat(v));
  held('r', TOKENS.scales.radius.tokens, (v) => Number.parseFloat(v));
  assert.match(OPS_STYLE, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(OPS_STYLE, /@media \(forced-colors: active\)/);
  assert.match(OPS_STYLE, /--m-standard: 250ms/);
});

test('the page is the operator\'s host\'s alone, never framed and never kept', async () => {
  const d = await deployment(issuer);
  const res = await worker.fetch(new Request(`https://${OPS}/`), d.env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  // NOTHING RUNS BUT ITS OWN: a script or style needs this response's nonce.
  const policy = String(res.headers.get('content-security-policy'));
  const nonce = /script-src 'nonce-([A-Za-z0-9_-]+)'/.exec(policy)?.[1];
  assert.ok(nonce, policy);
  for (const part of ["default-src 'none'", "frame-ancestors 'none'", "base-uri 'none'", "connect-src 'self'"]) assert.ok(policy.includes(part), `${part} missing from ${policy}`);
  assert.ok(!policy.includes('unsafe-inline') && !policy.includes('unsafe-eval'), policy);
  const html = await res.text();
  // EVERY SCRIPT AND STYLE ELEMENT, found as a browser would, whatever case
  // its tag is written in: each opening tag, to its closing angle bracket,
  // carries this response's nonce. No pattern over the markup, which is
  // what lets an upper-case <SCRIPT> through.
  const lower = html.toLowerCase();
  /** @type {string[]} */
  const opened = [];
  for (const name of ['<script', '<style']) {
    for (let at = lower.indexOf(name); at >= 0; at = lower.indexOf(name, at + name.length)) {
      const after = lower.charAt(at + name.length);
      if (after !== '>' && after !== '/' && after.trim() !== '') continue; // <scripts is another element
      opened.push(html.slice(at, html.indexOf('>', at) + 1));
    }
  }
  assert.ok(opened.length >= 2, 'the page has no script or style to hold');
  for (const tag of opened) assert.ok(tag.includes(` nonce="${nonce}"`), tag);
  const second = await worker.fetch(new Request(`https://${OPS}/`), d.env);
  assert.notEqual(/'nonce-([^']+)'/.exec(String(second.headers.get('content-security-policy')))?.[1], nonce, 'the same nonce twice');
  assert.ok(html.includes('<title>Fleets on this coordinator</title>'), 'the page is not titled');
  assert.ok(!html.includes('—'), 'an em dash on the page');
  // On a fleet's address, `/` is not this page.
  for (const host of [LEGACY, d.YUMI]) {
    const there = await (await worker.fetch(new Request(`https://${host}/`), d.env)).text();
    assert.ok(!there.includes('Fleets on this coordinator'), host);
  }
});

/** A browser, if this machine has one: Playwright's own, or one of the copies it keeps. */
async function browser() {
  const { chromium } = await import('playwright');
  /** @type {any[]} */
  const tries = [{}, { channel: 'chrome' }];
  const root = '/opt/pw-browsers';
  if (existsSync(root)) {
    for (const dir of readdirSync(root).filter((d) => /^chromium-\d+$/.test(d))) {
      for (const sub of ['chrome-linux', 'chrome-linux64']) tries.push({ executablePath: `${root}/${dir}/${sub}/chrome` });
    }
  }
  for (const options of tries) {
    if (options.executablePath && !existsSync(options.executablePath)) continue;
    try {
      return await chromium.launch(options);
    } catch {}
  }
  return null;
}

test('at a phone\'s width the operator sees the fleets, makes one, suspends one, and sees inside one only while it allows, with Stop only at Look and fix', async (t) => {
  const b = await browser();
  if (!b) return t.skip('no browser to run the page in');
  t.after(() => b.close());
  // THE MINTER, keeping the key yumi listed from her phone, which is what a
  // grant is checked against (vault.js answerKeyHeld).
  /** @type {Map<string, any>} */
  const rows = new Map();
  const storage = { get: async (/** @type {string} */ k) => structuredClone(rows.get(k)), put: async (/** @type {string} */ k, /** @type {any} */ v) => void rows.set(k, structuredClone(v)) };
  /** @type {Record<string, any>} */
  const menv = {};
  const logins = new ClaudeLogins(/** @type {any} */ ({ storage }), menv);
  menv.LOGINS = { idFromName: () => 'logins', get: () => ({ fetch: (/** @type {string} */ u, /** @type {any} */ i) => logins.fetch(new Request(u, i)) }) };
  const d = await deployment(issuer, { MINTER: { fetch: (/** @type {string} */ u, /** @type {any} */ i) => minterWorker.fetch(new Request(u, i), menv) } });
  // Yumi's admin, a phone key, and a session on a machine of hers.
  const yumi = await d.signIn(d.YUMI, 'yumi@b.test');
  const pair = await generateKeyPair();
  const key = { kty: 'EC', crv: 'P-256', x: pair.publicJwk.x, y: pair.publicJwk.y };
  rows.set('dk:yumi@b.test', { keys: [{ kid: await keyId(key), key, label: 'a phone', at: Date.now() }] });
  /** @param {'look'|'fix'} level */
  const allow = async (level) => {
    // ONE READING OF THE CLOCK: read twice, a millisecond between them made
    // the grant an hour and a millisecond long, which is no length a grant
    // may have (operator-grant.js GRANT_DURATIONS_MS), and it was refused.
    const now = Date.now();
    const g = { v: 1, fleet: d.yumi.id, level, from: now, until: now + 3_600_000, by: 'yumi@b.test', nonce: crypto.randomUUID().replace(/-/g, '') };
    const r = await d.call(d.YUMI, '/api/operator', { method: 'POST', token: yumi.token, body: { grant: g, sig: await sign(pair.privateJwk, grantInput(/** @type {any} */ (g))), kid: await keyId(key), key } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  };
  const { f } = await d.object(d.yumi.doName);
  f.core.registry.connect('pi', () => {});
  f.core.registry.recordHealth('pi', { protocol: 29, sessions: [{ name: 'night-build', status: 'running', createdBy: 'fleet:yumi@b.test', title: 'A title nobody may read' }] });
  /** @type {string[]} */
  const stopped = [];
  f.core.send = async (/** @type {any} */ host, /** @type {any} */ spec) => (stopped.push(`${host.hostId} ${spec.verb} ${spec.params.name}`), { ok: true, text: 'Stopped night-build.' });

  const context = await b.newContext({ viewport: { width: 390, height: 844 } });
  const cookie = (await d.asOperator()).cookie.split('=');
  await context.addCookies([{ name: cookie[0], value: cookie.slice(1).join('='), url: `https://${OPS}`, httpOnly: true, secure: true, sameSite: 'Strict' }]);
  await context.route(`https://${OPS}/**`, async (route) => {
    const req = route.request();
    const res = await worker.fetch(new Request(req.url(), { method: req.method(), headers: await req.allHeaders(), body: req.postData() ?? undefined }), d.env);
    await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
  });
  const page = await context.newPage();
  page.on('dialog', (dialog) => dialog.accept());
  /** @type {string[]} */
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`https://${OPS}/`);
  await page.waitForSelector('#list details');
  assert.deepEqual(await page.$$eval('#list details', (ds) => ds.map((x) => x.getAttribute('data-slug'))), ['bbb', 'yumi']);
  assert.equal(await page.textContent('#who-email'), 'op@ops.test');

  /** Nothing scrolls sideways, and nothing pressed or typed into is under 44px. */
  const fits = () => page.evaluate(() => ({
    sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    short: [...document.querySelectorAll('button, input, summary')].filter((e) => e instanceof HTMLElement && e.offsetParent !== null)
      .filter((e) => e.getBoundingClientRect().height < 44).map((e) => e.textContent || e.id),
  }));
  assert.deepEqual(await fits(), { sideways: 0, short: [] });

  // MAKING ONE.
  await page.fill('#make-slug', 'koji');
  await page.fill('#make-admin', 'koji@c.test');
  await page.click('#make-go');
  await page.waitForSelector('[data-slug="koji"]');
  assert.match(String(await page.textContent('#make-say')), new RegExp(`koji is at https://koji\\.${re(DOMAIN)}\\. Its first admin has been sent an invitation\\.`));

  // SUSPENDING ONE, which then asks for a look, and lifting it.
  await page.click('[data-slug="koji"] summary');
  await page.click('[data-slug="koji"] button:text-is("Suspend")');
  await page.waitForSelector('[data-slug="koji"].card.asking');
  assert.match(String(await page.textContent('[data-slug="koji"] summary')), /Suspended/);
  await page.click('[data-slug="koji"] button:text-is("Lift the suspension")');
  await page.waitForSelector('[data-slug="koji"]:not(.asking)');

  // THE LEGACY FLEET IS OFFERED NO DELETION, which is refused for it; a
  // fleet of its own is.
  await page.click('[data-slug="bbb"] summary');
  assert.equal(await page.$('[data-slug="bbb"] button:text-is("Schedule deletion")'), null);
  assert.ok(await page.$('[data-slug="koji"] button:text-is("Schedule deletion")'));

  // INSIDE YUMI: not offered while off, which it has said.
  await page.click('[data-slug="yumi"] summary');
  assert.equal(await page.$('[data-slug="yumi"] button:text-is("Show its machines and sessions")'), null);
  assert.match(String(await page.textContent('[data-slug="yumi"] dl')), /Operator accessOff/);
  // At Look: shown, without what the session says, and no Stop (C-2).
  await allow('look');
  await page.reload();
  await page.waitForSelector('[data-slug="yumi"]');
  await page.click('[data-slug="yumi"] summary');
  await page.click('[data-slug="yumi"] button:text-is("Show its machines and sessions")');
  await page.waitForSelector('[data-slug="yumi"] td:text-is("night-build")');
  assert.equal(await page.$('[data-slug="yumi"] button:text-is("Stop")'), null);
  assert.ok(!(await page.content()).includes('A title nobody may read'));
  // At Look and fix: Stop, which reaches the machine as the operator.
  await allow('fix');
  await page.reload();
  await page.waitForSelector('[data-slug="yumi"]');
  await page.click('[data-slug="yumi"] summary');
  await page.click('[data-slug="yumi"] button:text-is("Show its machines and sessions")');
  await page.click('[data-slug="yumi"] button:text-is("Stop")');
  await page.waitForFunction(() => /Stopped night-build/.test(document.querySelector('[data-slug="yumi"]')?.textContent || ''));
  assert.deepEqual(stopped, ['pi stop night-build']);
  assert.deepEqual(await fits(), { sideways: 0, short: [] });

  // A DELETED FLEET whose GitHub access the minter still holds asks for a
  // look, says how often it was refused, and offers nothing to press; one
  // the minter forgot is quiet.
  await d.directory.setStatus('koji', 'deleted');
  await d.directory.seen('koji', { tomb: true, hosts: 0, devices: 0, minterOwed: { tries: 3, since: Date.now(), next: Date.now() + 240_000 } });
  await page.reload();
  await page.waitForSelector('[data-slug="koji"].card.asking');
  assert.match(String(await page.textContent('[data-slug="koji"] summary')), /^koji Deleted, GitHub access not yet removed/);
  await page.click('[data-slug="koji"] summary');
  assert.match(String(await page.textContent('[data-slug="koji"] dl')), /refused to forget it 3 times since .+\. Asked again /);
  assert.equal(await page.$('[data-slug="koji"] button'), null, 'a deleted fleet offers an action');
  // NOTHING SAID is not removed (C-5): only the tombstone's false is.
  await d.directory.seen('koji', { tomb: true, hosts: 0, devices: 0, minterOwed: null });
  await page.reload();
  await page.waitForSelector('[data-slug="koji"]:not(.asking)');
  assert.match(String(await page.textContent('[data-slug="koji"] summary')), /^koji Deleted/);
  await page.click('[data-slug="koji"] summary');
  assert.match(String(await page.textContent('[data-slug="koji"] dl')), /GitHub accessNot confirmed yet/);
  await d.directory.seen('koji', { tomb: true, hosts: 0, devices: 0, minterOwed: false });
  await page.reload();
  await page.waitForSelector('[data-slug="koji"]');
  await page.click('[data-slug="koji"] summary');
  assert.match(String(await page.textContent('[data-slug="koji"] dl')), /GitHub accessRemoved/);
  assert.deepEqual(await fits(), { sideways: 0, short: [] });

  // SIGNED OUT: the page asks for a sign-in, and the list is gone.
  await page.click('#out');
  await page.waitForSelector('#signin:not([hidden])');
  assert.equal(await page.isVisible('#fleets'), false);
  assert.deepEqual(errors, []);
});
