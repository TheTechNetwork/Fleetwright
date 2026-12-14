// THE SPEC IS THE CONTRACT, AND THE APP AND THE MCP SERVER ARE ITS CLIENTS.
//
// openapi.json already had a test — openapi.test.js walks it and asserts that
// both coordinators serve the same routes. That catches a route implemented on
// one side and not the other, which is the bug it was written for.
//
// It does not catch a route implemented on BOTH sides and reachable by NOBODY,
// and two of those had been sitting there:
//
//   GET    /api/clients        which devices can reach this fleet
//   DELETE /api/clients/{id}   revoke one, leaving every other alone
//   GET    /api/events         what happened while you were asleep
//
// Sign-in mints one credential per device precisely so that revoking one leaves
// the others working — a property worth nothing while no app could see the
// list, so a lost phone could be revoked only by somebody with a terminal.
// And push shipped in halves: the notification wakes a phone, and nothing could
// tell it what the notification was about.
//
// Both were found by listing the routes against the two apps, in about a
// minute. This is that listing, as a test, so the next one is found the same
// way — by CI rather than by a person noticing.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const spec = JSON.parse(readFileSync(new URL('../openapi.json', import.meta.url), 'utf8'));

const readAll = (/** @type {string} */ dir, /** @type {string} */ ext) => {
  const d = new URL(dir, import.meta.url);
  return readdirSync(d)
    .filter((f) => f.endsWith(ext))
    .map((f) => readFileSync(new URL(`${dir}/${f}`, import.meta.url), 'utf8'))
    .join('\n');
};

const IOS = readAll('../apps/ios/Fleetwright', '.swift');
const ANDROID = readAll('../apps/android/app/src/main/java/network/thetech/fleetwright', '.kt');
const MCP = readAll('../src/mcp', '.js');

/**
 * Does this source actually call that route?
 *
 * NOT `includes`, WHICH IS WHAT THIS STARTED AS AND IS NOT GOOD ENOUGH: the
 * stem `/api/events` is a substring of `/api/eventsXX`, so a typo'd route
 * satisfied the test that exists to catch a route nobody calls. Checked by
 * mutation — changing the Android call to a nonsense path and watching this
 * still pass.
 *
 * A route ends where the string does, or continues into a path segment the
 * client appends. Anything else is a different route that happens to start the
 * same way.
 *
 * @param {string} src @param {string} stem
 */
const calls = (src, stem) =>
  // EVERY METACHARACTER, NOT THE TWO I HAPPENED TO THINK OF. This escaped `/`
  // and `.` — and `/` needs no escaping in a RegExp CONSTRUCTOR at all (only in
  // a literal, where it would end the pattern), so the one character it went
  // out of its way to handle was the one that did not need it, while `\` and
  // every other metacharacter went through untouched.
  //
  // CodeQL caught it. Nothing here is attacker-controlled — the stems come from
  // openapi.json, which is ours — but "the input happens to be safe today" is a
  // property of the CALLER, not of this function, and the caller is one
  // `route.split('{')[0]` away from handing it a brace. A sanitiser with an
  // arbitrary subset is the shape this repository keeps getting caught by:
  // true where it was written, quietly false one layer up.
  new RegExp(`${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=["'\`)/?]|\\s|$)`).test(src);

/**
 * Routes no client is expected to call, each with the reason.
 *
 * A LIST WITH REASONS, NOT A LIST. The value of this test is entirely in what
 * it refuses to let somebody add silently, so an entry here has to say why —
 * "not a client route" is the sentence that would have hidden /api/events.
 */
const NOT_A_CLIENT_ROUTE = {
  '/api/enroll/host': 'a HOST spends a pin here. The app mints them; it never redeems one.',
  '/api/host/challenge': 'host enrolment, key exchange. Between a box and the coordinator.',
  '/api/host/verify': 'the other half of that exchange.',
  '/apple/notifications': 'APNs calls this. Apple is the client.',
  '/healthz': 'infrastructure liveness. Read by a load balancer, not by a person.',
  '/oauth/github/callback': "a browser redirect target — GitHub sends somebody's browser here.",
  '/oauth/github/relayed': "the same redirect target by way of the OAuth relay — the relay sends somebody's browser here with the token sealed to this coordinator.",
  '/oauth/cloudflare/callback': "the same redirect target for the second provider — Cloudflare sends somebody's browser here.",
  '/api/oauth/finish':
    'the coordinator’s own callback page posts it, from the browser that came back from the provider, with the credential `/me` keeps on this origin. The apps post it too, from the screen that opened the provider’s page, and the page is the one client every fleet has whichever apps it runs.',
  '/api/enroll/actions':
    'a RUNNER spends its job\u2019s OIDC token here, through `fleetwright-sidecar enrol-actions` in the runner-central action. Neither phone is a GitHub Actions job.',
  '/api/enroll/vm':
    'a MACHINE FROM A HYPERVISOR spends the ticket it was booted with here, through `fleetwright-sidecar enrol-vm` run by its cloud-init. Neither phone is that machine.',
  '/api/xosetup/report':
    'a MACHINE IMAGE\u2019S BUILD VM reports each step of its install here, from the script its cloud-init runs, with the token the box running the build gave it. The phone sees the step as that box\u2019s progress, never by calling this.',
  '/api/holder/join':
    'a POOL\u2019S OWN MACHINE asks to join here, from its sidecar on first start, with the key it made and the proof its cloud-init drive let it make. The phone reads the request from /api/holders and answers it there.',
  // FOR THIS ROUND: a fleet's deletion and the GitHub organizations it mints
  // into (tenancy Round D). Both phones call them under You, in their own
  // layers, two branches on one base; the docs layer, which sits on both,
  // takes these entries out.
  '/api/tenant/deletion':
    'whether this fleet is to be deleted, and an admin confirming or cancelling it. Both phones show it under You, in the layers stacked on this one, and the docs layer takes this entry out.',
  '/api/tenant/delete-request':
    'an admin asking the operator to delete the fleet. Both phones offer it under You, in the layers stacked on this one, and the docs layer takes this entry out.',
  '/api/github/orgs':
    'the GitHub organizations a fleet of its own mints into, for its admins. Both phones show and add them under You, in the layers stacked on this one, and the docs layer takes this entry out.',
  '/api/github/orgs/{org}':
    'an admin removing one of those organizations. Both phones offer it under You, in the layers stacked on this one, and the docs layer takes this entry out.',
  '/api/operator':
    'whether the operator may look at or fix this fleet, and its admins turning that on and off. Both phones show it under You, in the layers stacked on this one, and the docs layer takes this entry out.',
  '/api/operator/audit':
    'what the operator did to this fleet, for its admins. Both phones list it under You, in the layers stacked on this one, and the docs layer takes this entry out.',
};

/**
 * Routes ONE phone calls and the other has no reason to, each with the
 * reason. Unlike the list above these still have to be reached by somebody:
 * only the parity test below lets them through, and only with the reason
 * written down, because "the other platform does not need it" is the
 * sentence that hides a feature shipped to one phone.
 */
const ONE_PHONE_ROUTE = {
  // FOR ONE COMMIT: iOS calls it (SessionTrees.swift, New session and You ›
  // Organization) and Android's layer is the next branch in the same stack,
  // which takes this entry out when it calls it too.
  '/api/spawning':
    'what sessions started by sessions run on. iOS reads it for New session and You › Organization; Android lands in the stacked branch after this one, which removes this entry.',
  // FOR THIS ROUND: a fleet's allowlist and name (CONTRACT-T §15.7, B4),
  // read and changed on People by both phones. Their layers (B10 iOS, B11
  // Android) are two branches on one base, so each is checked here with
  // only its own phone calling; once both have merged both call all three,
  // and these entries are what is left to take out.
  '/api/settings':
    'who may sign in and the fleet\u2019s name, for its admins, on People. Both phones read it; their layers are two branches on one base, each green with only its own phone calling.',
  '/api/settings/allow':
    'a fleet\u2019s own allowlist, changed by its admins on People where it keeps one. Both phones change it; their layers are two branches on one base, each green alone.',
  '/api/settings/name':
    'a fleet\u2019s own name, changed by its admins on People where it keeps one. Both phones change it; their layers are two branches on one base, each green alone.',
  '/api/xosetup/activity':
    'a Live Activity exists only on iOS, and this registers its push token. Android shows the same progress as an ' +
    'ongoing notification the coordinator already sends to every registered device, which needs no registration.',
};

test('every route in the spec is reachable by a primary client, or says why not', () => {
  const unreachable = [];
  for (const route of Object.keys(spec.paths)) {
    if (route in NOT_A_CLIENT_ROUTE) {
      assert.ok(NOT_A_CLIENT_ROUTE[route].length > 20, `${route}: the exemption needs a reason, not a label`);
      continue;
    }
    // The literal prefix, because a client builds `/api/clients/` + an id and
    // never contains the `{id}` the spec writes.
    const stem = route.split('{')[0].replace(/\/$/, '');
    const reached = calls(IOS, stem) || calls(ANDROID, stem) || calls(MCP, stem);
    if (!reached) unreachable.push(route);
  }
  assert.deepEqual(
    unreachable,
    [],
    'these routes are documented, served by both coordinators, and callable by no app and no MCP server. ' +
      'Either give a client a reason to call them, or add them to NOT_A_CLIENT_ROUTE with one.',
  );
});

test('the two apps reach the same routes, or the gap is deliberate', () => {
  // docs/app-parity.md exists because a feature shipped to iOS and not to
  // Android while being reported as done on both — a gap one commit wide is
  // invisible in a summary. This is that document as an assertion.
  const gaps = [];
  for (const route of Object.keys(spec.paths)) {
    if (route in NOT_A_CLIENT_ROUTE) continue;
    if (route in ONE_PHONE_ROUTE) {
      assert.ok(ONE_PHONE_ROUTE[route].length > 20, `${route}: the gap needs a reason, not a label`);
      continue;
    }
    const stem = route.split('{')[0].replace(/\/$/, '');
    const i = calls(IOS, stem);
    const a = calls(ANDROID, stem);
    // Only where at least one app has it. A route only the MCP server calls is
    // not an app gap.
    if (i !== a) gaps.push(`${route}: ${i ? 'iOS only' : 'Android only'}`);
  }
  assert.deepEqual(gaps, [], 'one app can reach these and the other cannot');
});

test('the devices a person can revoke are listed by both apps', () => {
  // The specific pair this test was written for. Revoking without listing is
  // not a feature: nobody can name a credential they cannot see.
  for (const [name, src] of [['iOS', IOS], ['Android', ANDROID]]) {
    assert.ok(calls(src, '/api/clients'), `${name} cannot list the devices holding a credential`);
    assert.match(src, /revokeClient/, `${name} cannot revoke one`);
  }
});

test('what a notification was about can be read after the fact, everywhere', () => {
  for (const [name, src] of [['iOS', IOS], ['Android', ANDROID], ['MCP', MCP]]) {
    assert.ok(calls(src, '/api/events'), `${name} cannot say what happened while it was away`);
  }
});


test('the route matcher treats its argument as a literal, not as a pattern', () => {
  // CodeQL flagged the escape as incomplete and it was: `/` and `.` were
  // handled, `\` and every other metacharacter were not.
  //
  // THE `.` CASE DOES NOT PROVE THE FIX — the old version escaped that one, so
  // a test using it would have passed against the bug. Backslash is the
  // discriminator, and it is here for that reason rather than for coverage.
  assert.equal(calls('/api/1"', '\\d'), false, 'a backslash escape is being interpreted as a pattern');
  // The rest of the class, so the next one added is not a subset again.
  assert.equal(calls('/apiZx"', '/api.x'), false, 'a dot is matching any character');
  assert.equal(calls('/api/xxx"', '/api/x+'), false, 'a quantifier is being applied');
  assert.equal(calls('/api/a"', '/api/(a|b)'), false, 'a group is being applied');

  // And it still matches what it is for: the literal route, ending at a quote,
  // a paren, or a path segment the client appends.
  assert.equal(calls('get("/api/events")', '/api/events'), true);
  assert.equal(calls('send("DELETE", "/api/clients/" + id)', '/api/clients'), true);
  // A LONGER ROUTE IS A DIFFERENT ROUTE. This is the whole reason it is not
  // `includes`: that version was satisfied by /api/eventsXX, so a typo'd route
  // passed the test whose entire job is finding routes nobody calls. Found by
  // mutation, not by reading.
  assert.equal(calls('get("/api/eventsXX")', '/api/events'), false);
});
