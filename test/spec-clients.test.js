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
 * Does this source actually call that route, with that method?
 *
 * NOT `includes`, WHICH IS WHAT THIS STARTED AS AND IS NOT GOOD ENOUGH: the
 * stem `/api/events` is a substring of `/api/eventsXX`, so a typo'd route
 * satisfied the test that exists to catch a route nobody calls. Checked by
 * mutation — changing the Android call to a nonsense path and watching this
 * still pass.
 *
 * NOR THE LITERAL PREFIX, WHICH IS WHAT IT WAS NEXT. A parameterised route was
 * cut at its first brace, so /api/join-tokens/{id} became /api/join-tokens and
 * was satisfied by the list and the make: with the cancel taken out of both
 * phones the walk stayed green (#2153, by mutation), and DELETE
 * /api/enroll/{id} had sat behind GET /api/enroll the same way with no phone
 * calling it at all. So a `{param}` is satisfied only by a call that puts
 * something in that segment — a Swift `\(…)`, a Kotlin `$id` or `${…}`, a JS
 * `${…}`, or a string that ends at the slash and is concatenated onto — and a
 * route without one is satisfied only where the path ends, so the cancel does
 * not stand in for the list either.
 *
 * The method is read from the call when the call says it: `get(` and `post(`
 * helpers, or a `"DELETE",` handed to `send`/`exchange`/`#org` just before the
 * path. A path built into a variable first (`let path = …`) says no method on
 * its line, and counts for every method rather than for none: this test exists
 * to find a route nobody calls, and a call it cannot read the verb of is still
 * a call.
 *
 * @param {string} src @param {string} route as openapi.json writes it
 * @param {string} [method] upper case; any when absent
 */
const calls = (src, route, method) => {
  // EVERY METACHARACTER, NOT THE TWO I HAPPENED TO THINK OF. This escaped `/`
  // and `.` — and `/` needs no escaping in a RegExp CONSTRUCTOR at all (only in
  // a literal, where it would end the pattern), so the one character it went
  // out of its way to handle was the one that did not need it, while `\` and
  // every other metacharacter went through untouched.
  //
  // CodeQL caught it. Nothing here is attacker-controlled — the routes come
  // from openapi.json, which is ours — but "the input happens to be safe
  // today" is a property of the CALLER, not of this function. A sanitiser with
  // an arbitrary subset is the shape this repository keeps getting caught by:
  // true where it was written, quietly false one layer up.
  const literal = (/** @type {string} */ s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // A route ends where the string does, or where its query starts. Not at a
  // `/`: a longer route is a different route.
  const END = String.raw`(?=["'\`)?]|\s|$)`;
  const parts = route.split(/\{[^}]*\}/);
  let pattern = literal(parts[0]);
  for (let i = 1; i < parts.length; i++) {
    const last = i === parts.length - 1 && parts[i] === '';
    const filled = [
      String.raw`\\\((?:[^()\n]|\([^()\n]*\))*\)`, // Swift \(id), \(id.encoded(…) ?? id)
      String.raw`\$\{[^{}\n]*\}`, // Kotlin and JS ${…}
      String.raw`\$[A-Za-z_]\w*`, // Kotlin $id
    ].map((f) => (last ? f + END : f));
    // "…/" + id, and when the route goes on, + "/approve" after it. A route
    // that ends here is not satisfied by a line that concatenates another
    // segment after the id.
    filled.push(last ? String.raw`["'\`]\s*\+(?![^\n]*?\+\s*["'\`]/)` : String.raw`["'\`]\s*\+[^\n]*?["'\`]`);
    pattern += `(?:${filled.join('|')})${literal(parts[i])}`;
  }
  if (!route.endsWith('}')) pattern += END;
  const re = new RegExp(pattern, 'g');
  for (const m of src.matchAll(re)) {
    if (!method) return true;
    const before = src.slice(src.lastIndexOf('\n', m.index) + 1, m.index).replace(/["'`]$/, '');
    const said = /(?:\b(get|post|put|delete|patch)\s*\(|["'](GET|POST|PUT|DELETE|PATCH)["']\s*,)\s*$/i.exec(before);
    if (!said || (said[1] ?? said[2]).toUpperCase() === method) return true;
  }
  return false;
};

/**
 * Routes no client is expected to call, each with the reason.
 *
 * A LIST WITH REASONS, NOT A LIST. The value of this test is entirely in what
 * it refuses to let somebody add silently, so an entry here has to say why —
 * "not a client route" is the sentence that would have hidden /api/events.
 *
 * An entry names a route, which exempts every method it has, or one operation
 * on it as `METHOD /route`, which exempts that one and leaves the rest walked.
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
  '/api/enroll/join':
    'a NEW MACHINE spends a join token here, from its install command, a deb preseed or cloud-init at first boot (`fleetwright-sidecar enrol`, src/fleet/host/vm-join.js). The phones make join tokens; neither ever spends one.',
  '/api/enroll/vm':
    'a MACHINE FROM A HYPERVISOR spends the ticket it was booted with here, through `fleetwright-sidecar enrol-vm` run by its cloud-init. Neither phone is that machine.',
  '/api/xosetup/report':
    'a MACHINE IMAGE\u2019S BUILD VM reports each step of its install here, from the script its cloud-init runs, with the token the box running the build gave it. The phone sees the step as that box\u2019s progress, never by calling this.',
  '/api/holder/join':
    'a POOL\u2019S OWN MACHINE asks to join here, from its sidecar on first start, with the key it made and the proof its cloud-init drive let it make. The phone reads the request from /api/holders and answers it there.',
  'DELETE /api/invites/{email}':
    'the address in the path, which both phones sent through release v0.4.16, until #1684 moved it into the body of DELETE /api/invites so it is in no URL anything logs. Marked deprecated in the spec and still answered for those phones; nothing current should call it.',
};

/**
 * Routes a client SHOULD call and none does yet, each naming the work that
 * adds the client.
 *
 * Not "not a client route": these are, and the screen is missing. They are
 * listed apart so the list above keeps meaning what it says, and each entry
 * comes out in the change that gives a phone the call. The walk refuses an
 * entry here that something already calls, so one cannot outlive its gap and
 * hide the next time the call is taken away.
 */
const NO_CLIENT_YET = {
  'GET /api/enroll':
    'the pins a person minted and has not spent, masked. FOLLOW-UP: a list of waiting pins on both phones beside Add a machine, the way join tokens have one, so a pin given to the wrong box can be taken back inside its ten minutes. Until then only the operator reaches it, at Look and fix (operator.js OPERATOR_ROUTES), and no page of theirs calls it either.',
  'DELETE /api/enroll/{id}':
    'cancel one of those pins by the `id` the list gives. FOLLOW-UP: the same list, with Cancel on each row, on both phones, as a waiting join token has (DELETE /api/join-tokens/{id}).',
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

/**
 * Every operation the spec declares, as `METHOD /route`, with the exemption
 * that covers it, if any. An exemption names a route, for every method it
 * has, or one operation on it.
 *
 * @param {Record<string, string>} exempt
 */
const operations = (exempt) =>
  Object.entries(spec.paths).flatMap(([route, item]) =>
    Object.keys(item)
      .filter((m) => /^(get|put|post|delete|patch)$/.test(m))
      .map((m) => {
        const method = m.toUpperCase();
        const op = `${method} ${route}`;
        return { route, method, op, why: exempt[op] ?? exempt[route], key: op in exempt ? op : route };
      }),
  );

test('every route in the spec is reachable by a primary client, or says why not', () => {
  const unreachable = [];
  const stale = [];
  for (const { route, method, op, why, key } of operations({ ...NOT_A_CLIENT_ROUTE, ...NO_CLIENT_YET })) {
    const reached = calls(IOS, route, method) || calls(ANDROID, route, method) || calls(MCP, route, method);
    if (why !== undefined) {
      assert.ok(why.length > 20, `${key}: the exemption needs a reason, not a label`);
      if (key in NO_CLIENT_YET && reached) stale.push(key);
      continue;
    }
    if (!reached) unreachable.push(op);
  }
  assert.deepEqual(
    unreachable,
    [],
    'these routes are documented, served by both coordinators, and callable by no app and no MCP server. ' +
      'Either give a client a reason to call them, or add them to NOT_A_CLIENT_ROUTE with one.',
  );
  assert.deepEqual(stale, [], 'a client calls these now: take them out of NO_CLIENT_YET, so the walk holds the call');
});

test('the two apps reach the same routes, or the gap is deliberate', () => {
  // docs/app-parity.md exists because a feature shipped to iOS and not to
  // Android while being reported as done on both — a gap one commit wide is
  // invisible in a summary. This is that document as an assertion.
  const gaps = [];
  for (const { route, method, op, key } of operations({ ...NOT_A_CLIENT_ROUTE, ...NO_CLIENT_YET })) {
    if (key in NOT_A_CLIENT_ROUTE || key in NO_CLIENT_YET) continue;
    const why = ONE_PHONE_ROUTE[op] ?? ONE_PHONE_ROUTE[route];
    if (why !== undefined) {
      assert.ok(why.length > 20, `${op}: the gap needs a reason, not a label`);
      continue;
    }
    const i = calls(IOS, route, method);
    const a = calls(ANDROID, route, method);
    // Only where at least one app has it. A route only the MCP server calls is
    // not an app gap.
    if (i !== a) gaps.push(`${op}: ${i ? 'iOS only' : 'Android only'}`);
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
  // a paren, or where a query starts.
  assert.equal(calls('get("/api/events")', '/api/events'), true);
  assert.equal(calls('get("/api/tasks?state=open")', '/api/tasks'), true);
  // A LONGER ROUTE IS A DIFFERENT ROUTE. This is the whole reason it is not
  // `includes`: that version was satisfied by /api/eventsXX, so a typo'd route
  // passed the test whose entire job is finding routes nobody calls. Found by
  // mutation, not by reading.
  assert.equal(calls('get("/api/eventsXX")', '/api/events'), false);
});

test('the route matcher wants a parameter filled where the spec has one', () => {
  // THE HOLE #2153 FOUND: /api/join-tokens/{id} was cut to /api/join-tokens,
  // and the list satisfied the cancel. A sibling without the segment is not
  // the route, in either direction.
  assert.equal(calls('get("/api/join-tokens")', '/api/join-tokens/{id}'), false, 'the list is standing in for the cancel');
  assert.equal(calls('send("DELETE", "/api/clients/" + id)', '/api/clients'), false, 'the revoke is standing in for the list');
  // Each way a client fills a segment: Swift, Kotlin both ways, a JS template,
  // and a concatenation, on a route that goes on after the parameter.
  for (const src of [
    'post("/api/holders/\\(hostId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? hostId)/approve", body: b)',
    'post("/api/holders/$hostId/approve", body)',
    'post("/api/holders/${URLEncoder.encode(hostId, "UTF-8")}/approve", body)',
    "#org('POST', `/api/holders/${encodeURIComponent(id)}/approve`)",
    'post("/api/holders/" + id + "/approve", body)',
  ]) {
    assert.equal(calls(src, '/api/holders/{hostId}/approve', 'POST'), true, src);
    assert.equal(calls(src, '/api/holders/{hostId}/decline', 'POST'), false, `${src} is not the decline`);
  }
  // A route that ends at its parameter is not one that goes on past it.
  assert.equal(calls('post("/api/tasks/$id/act", body)', '/api/tasks/{id}'), false);
  assert.equal(calls('post("/api/tasks/" + id + "/act", body)', '/api/tasks/{id}'), false);

  // The method, where the call says it, and every method where it does not.
  assert.equal(calls('exchange("DELETE", "/api/join-tokens/\\(id)", body: nil)', '/api/join-tokens/{id}', 'DELETE'), true);
  assert.equal(calls('exchange("DELETE", "/api/join-tokens/\\(id)", body: nil)', '/api/join-tokens/{id}', 'GET'), false);
  assert.equal(calls('post("/api/enroll", body)', '/api/enroll', 'GET'), false, 'the mint is standing in for the list');
  assert.equal(calls('let path = "/api/clients/\\(id)"', '/api/clients/{id}', 'DELETE'), true, 'a call whose verb is on another line still counts');
});
