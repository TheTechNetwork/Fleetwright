// What the error reporter is allowed to send.
//
// An error reporter's whole job is to copy request context to a third party, and
// this coordinator carries a credential on nearly every request — including one
// IN THE QUERY STRING, deliberately, because a Shortcut calls it through "Get
// Contents of URL" and cannot set headers.
//
// Keeping a secret out of this fleet's own journal (src/core/redact.js) and then
// posting it to sentry.io would be the same bug with a longer flight. These
// tests are the tripwire for that, and they are deliberately blunt: they take
// the real strings the real routes carry and assert none of them survive.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

import { scrubUrl, scrubEvent, sentryOptions } from '../worker/src/sentry.js';

const CREDENTIAL = 'fwk_9f3a1c2b4d5e6f70_a1b2c3d4e5f60718';

// The iOS reporter, read as text. Several rules below live only in Swift — CI
// compiles it on a macOS runner and nothing here can execute it, so a grep is
// what is available. It cannot prove the SDK does anything; it proves nobody
// deleted the lines that ask it to, which is the failure worth a tripwire.
const iosApp = () =>
  readFileSync(new URL('../apps/ios/Fleetwright/FleetwrightApp.swift', import.meta.url), 'utf8');

// And the Android reporter, which is configured in manifest meta-data and
// started by FleetwrightApp with one thing the manifest cannot say, a
// beforeSend (Reporting.kt). That makes the grep below matter MORE than the
// Swift one: a meta-data key the SDK does not recognise is SILENTLY IGNORED.
// No build error, no runtime error, just a replay that never records or a
// mask that was never asked for.
const androidManifest = () =>
  readFileSync(new URL('../apps/android/app/src/main/AndroidManifest.xml', import.meta.url), 'utf8');

// And the two files that decide whether the reporter runs at all, and what it
// calls this build. Same limitation as the grep above and the same reason for
// it: CI compiles this on a macOS runner and nothing here can execute it.
const iosReporting = () =>
  readFileSync(new URL('../apps/ios/Fleetwright/Reporting.swift', import.meta.url), 'utf8');

const iosProject = () => readFileSync(new URL('../apps/ios/project.yml', import.meta.url), 'utf8');

// One manifest meta-data value, by key name. Returns undefined when the key is
// absent, which is the case several tests below are actually about.
//
// Read with ONE STATIC PATTERN into a Map, rather than building a pattern per
// key. The first version interpolated the key and escaped `.` in it — CodeQL
// caught that as an incomplete escape and was right: it left `\` and every
// other metacharacter alone. The fix is not a better escape function. Nothing
// here needs a regex built at run time, and an exact-string lookup in a Map
// cannot be wrong in that way at all.
//
// `[^>]` already spans newlines, which the two-line `io.sentry.dsn` entry needs,
// and cannot run past the `/>` of its own element into the next one's value.
const androidMeta = (key) => {
  const entries = androidManifest().matchAll(
    /<meta-data\s[^>]*?android:name="([^"]*)"[^>]*?android:value="([^"]*)"/g,
  );
  return new Map([...entries].map((m) => [m[1], m[2]])).get(key);
};

test('a credential in the query string does not survive', () => {
  // openapi.json: "A credential may arrive as Authorization: Bearer <token> OR
  // as ?token=<token>. The query form is deliberate."
  const scrubbed = scrubUrl(`https://fleet.example/api/intent?token=${CREDENTIAL}&host=deb132`);
  assert.equal(scrubbed.includes(CREDENTIAL), false);
  // And the useful part is kept, or the report is not worth sending.
  assert.match(scrubbed, /\/api\/intent/);
  assert.match(scrubbed, /host=deb132/);
});

test('an unknown parameter is dropped rather than kept', () => {
  // ALLOWLIST, NOT DENYLIST. `token` is the one that exists today; the rule has
  // to survive the next parameter somebody adds without remembering this file.
  const scrubbed = scrubUrl('https://fleet.example/x?apiKey=sk-live-abcdef&pin=421337');
  assert.equal(scrubbed.includes('sk-live-abcdef'), false);
  assert.equal(scrubbed.includes('421337'), false);
});

test('a malformed url does not throw on the error path', () => {
  // This runs while something is already going wrong. Throwing here would turn
  // a reportable error into an unreportable one.
  assert.equal(scrubUrl('not a url'), '[unparseable url]');
  assert.equal(scrubUrl(/** @type {any} */ (undefined)), '[unparseable url]');
});

test('headers, cookies and bodies never leave', () => {
  const event = scrubEvent({
    request: {
      url: `https://fleet.example/oauth/token?token=${CREDENTIAL}`,
      headers: { authorization: `Bearer ${CREDENTIAL}`, cookie: 'session=abc' },
      cookies: { session: 'abc' },
      // /oauth/token carries an authorization code and its PKCE verifier;
      // /api/session carries an Apple or Google ID token; /api/intent carries
      // `link github <token>`.
      data: { code: 'abc123', code_verifier: 'dBjftJeZ4CVP', idToken: 'eyJhbGciOi' },
      query_string: `token=${CREDENTIAL}`,
    },
    user: { email: 'eli@example.com', ip_address: '1.2.3.4' },
  });

  const flat = JSON.stringify(event);
  for (const secret of [CREDENTIAL, 'Bearer', 'session=abc', 'abc123', 'dBjftJeZ4CVP', 'eyJhbGciOi']) {
    assert.equal(flat.includes(secret), false, `${secret} reached the payload`);
  }
  // NO USER AT ALL. An email is the identity this fleet's allowlists are built
  // on, and a third party has no need of it to tell you a Worker threw.
  assert.equal(flat.includes('eli@example.com'), false);
  assert.equal(flat.includes('1.2.3.4'), false);
});

test('breadcrumbs are scrubbed too, because outbound calls carry the credential', () => {
  // The coordinator's own outbound fetches are intents, and an intent carries
  // the caller's credential. A breadcrumb recording one is the same leak by a
  // quieter route.
  const event = scrubEvent({
    breadcrumbs: [
      { category: 'fetch', data: { url: `https://fleet.example/api/intent?token=${CREDENTIAL}`, headers: { authorization: 'Bearer x' } } },
    ],
  });
  const flat = JSON.stringify(event);
  assert.equal(flat.includes(CREDENTIAL), false);
  assert.equal(flat.includes('authorization'), false);
});

test('a request span leaves with no query value, header, address or user agent', async () => {
  // THE REAL SDK, THE REAL WORKER. The request span carried the callback's
  // code, state and sealed token in url.full and url.query, and every header,
  // the caller's address among them, as span attributes, and neither way it
  // leaves passes beforeSend: streamed, as a span (Node 24), or as a
  // transaction when the SDK loses its client before the span ends (Node 26).
  // CI runs both. So this sends sampled requests through the coordinator's
  // own default export to a DSN on loopback and reads what arrives there.
  const { default: worker } = await import('../worker/src/worker.js');
  /** @type {string[]} */
  const arrived = [];
  const collector = createServer((req, res) => {
    /** @type {Buffer[]} */
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => (arrived.push(Buffer.concat(chunks).toString()), res.end('{}')));
  });
  await new Promise((done) => collector.listen(0, '127.0.0.1', () => done(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (collector.address());
  const env = {
    FLEET: { idFromName: () => 'fleet', get: () => ({ fetch: async () => new Response('{}') }) },
    // Sign-in configured, so /host/connect gets past the Worker's 503.
    FLEETWRIGHT_AUTH_ISSUERS: 'https://accounts.google.com',
    FLEETWRIGHT_AUTH_AUDIENCES: 'network.thetech.fleetwright',
    SENTRY_DSN: `http://publickey@127.0.0.1:${port}/1`,
    SENTRY_TRACES_SAMPLE_RATE: '1',
  };
  const headers = { 'cf-connecting-ip': '203.0.113.7', 'user-agent': 'MARKER_UA', 'x-fleet-nonce': 'MARKER_NONCE', 'x-fleet-proof': 'MARKER_PROOF', cookie: 'MARKER_COOKIE=1' };
  const warn = console.warn;
  console.warn = () => {};
  try {
    for (const path of [
      '/oauth/github/callback?code=MARKER_CODE&installation_id=1&setup_action=install',
      '/oauth/github/relayed?state=MARKER_RSTATE&sealed=MARKER_SEALED',
      '/oauth/cloudflare/callback?code=MARKER_CFCODE&state=MARKER_CFSTATE',
      '/host/connect',
    ]) {
      /** @type {Promise<unknown>[]} */
      const waits = [];
      const ctx = { waitUntil: (/** @type {Promise<unknown>} */ p) => void waits.push(p), passThroughOnException() {} };
      await (await worker.fetch(new Request(`https://fleet.example${path}`, { headers }), env, ctx)).text();
      await Promise.allSettled(waits);
    }
  } finally {
    console.warn = warn;
    await new Promise((done) => collector.close(() => done(undefined)));
  }
  const sent = arrived.join('\n');
  assert.match(sent, /"type":"(span|transaction)"/, 'no span arrived, so this proves nothing');
  // Where it happened is kept: that is the whole diagnostic value.
  assert.match(sent, /\/oauth\/github\/callback/);
  for (const marker of ['MARKER_CODE', 'MARKER_RSTATE', 'MARKER_SEALED', 'MARKER_CFCODE', 'MARKER_CFSTATE', '203.0.113.7', 'MARKER_UA', 'MARKER_NONCE', 'MARKER_PROOF', 'MARKER_COOKIE']) {
    assert.equal(sent.includes(marker), false, `${marker} reached Sentry`);
  }
});

test('the iOS breadcrumb scrub removes headers rather than marking them', () => {
  // The first version wrote "[redacted]" into the headers key and justified it
  // as "removal would need a second API to guess at". That was an excuse for
  // not looking: setDataValue:forKey: takes a nullable id, and its own
  // implementation says "setValue:forKey: removes the key when value is nil".
  //
  // The difference is worth asserting. A marker is data this app INVENTED and
  // sent to a third party, and the next person reading a breadcrumb has to work
  // out whether Sentry captured a header called "[redacted]" or whether we put
  // it there. Absent is unambiguous.
  const app = iosApp();
  assert.match(app, /crumb\.setData\(value: nil, key: "headers"\)/);
  assert.equal(/setData\(value: "\[redacted\]"/.test(app), false, 'a marker is being invented and sent');
  // And the deprecated setter is gone: "will become read-only in a future
  // release" is a deadline, not an opinion.
  assert.equal(/crumb\.data\?\[[^\]]+\] =/.test(app), false, 'assigning through the deprecated data setter');
});

// SESSION REPLAY, THE ONE THING IN THE REPORTER THAT IS NOT A REFUSAL.
//
// It records the app's screens. That is defensible in an app holding a fleet
// credential for exactly one reason — every text run and image is a rectangle
// before the frame is encoded — and that reason is two lines of configuration.
// Nothing downstream catches it if they go: `beforeSend` never sees a frame.

test('the replay masking switches are written out, not inherited from the SDK', () => {
  const app = iosApp();
  // Both are already the SDK's default. They are written anyway because a
  // default is something a minor version may change and a line is not — and
  // this is the whole of what stands between a replay and the credentials
  // sheet in legible text on somebody else's server.
  assert.match(app, /options\.sessionReplay\.maskAllText = true/);
  assert.match(app, /options\.sessionReplay\.maskAllImages = true/);
  assert.equal(
    /options\.sessionReplay\.maskAll(Text|Images) = false/.test(app),
    false,
    'replay masking has been turned off',
  );
});

test('replay records when something broke, and not otherwise', () => {
  const app = iosApp();
  // The quickstart says sessionSampleRate = 0.1. One session in ten would be a
  // recording of somebody's fleet made with no incident behind it and nothing
  // waiting to read it — the same argument that put the Worker's
  // tracesSampleRate at 0.05 rather than 1.0, landing harder on a phone.
  //
  // Deliberately asserts the VALUE rather than "less than 1". Raising this is a
  // real decision and should have to come through this test, but it is also the
  // line somebody turns up while testing the feature — so the failure names it.
  assert.match(
    app,
    /options\.sessionReplay\.sessionSampleRate = 0\.0/,
    'ambient replay recording is on; see docs/error-reporting.md before changing this',
  );
  // And the half that earns the feature its place: every session that goes
  // wrong is covered.
  assert.match(app, /options\.sessionReplay\.onErrorSampleRate = 1\.0/);
});

test('the replay carries no network detail, because every request is a credential', () => {
  // networkDetailAllowUrls, networkRequestHeaders and networkResponseHeaders
  // attach request and response detail to the replay. This app's every request
  // is an intent to the coordinator with the fleet credential in a header, so
  // unset is the configuration — the same refusal enableNetworkBreadcrumbs
  // makes by another route. A grep is enough: the SDK sends none of it unless
  // one of these names appears.
  const app = iosApp();
  for (const key of ['networkDetailAllowUrls', 'networkRequestHeaders', 'networkResponseHeaders']) {
    // The assignment, not the bare name — the paragraph above the call site
    // names all three in prose so that adding one later is a decision somebody
    // takes rather than a blank they fill in, and a test that broke on its own
    // documentation would just get the documentation deleted.
    const assigned = new RegExp(`options\\.sessionReplay\\.${key}\\s*=`);
    assert.equal(assigned.test(app), false, `${key} is being set on the replay`);
  }
});

test('the still-image attachments stay off, replay or no replay', () => {
  // Replay is masked frames in sequence; these two are a different trade and
  // came out differently. Asserted here so that "we send frames now anyway"
  // cannot quietly become a reason to turn them on.
  const app = iosApp();
  assert.match(app, /options\.attachScreenshot = false/);
  assert.match(app, /options\.attachViewHierarchy = false/);
});

test('the Android replay is configured, with the keys the SDK actually reads', () => {
  // EVERY ONE OF THESE IS A LITERAL FROM SENTRY'S OWN DOCUMENTATION, not a name
  // inferred from the Swift property beside it. docs/error-reporting.md has a
  // section about the three Sentry versions this repository invented and
  // shipped; a manifest key is the same failure with no compiler to catch it,
  // because Android ignores a meta-data name nothing claims.
  assert.equal(androidMeta('io.sentry.session-replay.mask-all-text'), 'true');
  assert.equal(androidMeta('io.sentry.session-replay.mask-all-images'), 'true');
  assert.equal(androidMeta('io.sentry.session-replay.on-error-sample-rate'), '1.0');
  // The quickstart says 0.1. See the iOS test above and the section in
  // docs/error-reporting.md before changing this.
  assert.equal(
    androidMeta('io.sentry.session-replay.session-sample-rate'),
    '0.0',
    'ambient replay recording is on; see docs/error-reporting.md before changing this',
  );
});

test('Android masks by canvas, which cannot be told not to', () => {
  // The default strategy, PIXEL_COPY, masks by consulting the two booleans
  // above — so the masking is only ever as good as two values somebody could
  // flip, and nothing downstream catches it: a frame is not an event and
  // passes through no hook. Canvas does not consult them. It always masks text
  // and images and cannot be told otherwise, which is why Sentry names it the
  // strategy for strict PII.
  //
  // THE TYPO CASE IS WHY THIS IS ASSERTED RATHER THAN TRUSTED. A meta-data name
  // the SDK does not recognise is silently ignored, and the fallback is not an
  // error — it is PIXEL_COPY, quietly, with the guarantee downgraded to two
  // booleans and nothing anywhere saying so.
  assert.equal(androidMeta('io.sentry.session-replay.screenshot-strategy'), 'canvas');
});

test('the masking booleans stay even though canvas ignores them', () => {
  // They are the belt. If canvas is ever dropped — it leaves experimental
  // under a different name, a version bump removes it, somebody reverts that
  // line — the strategy falls back to PIXEL_COPY, and PIXEL_COPY reads these.
  // Deleting them would make that a silent unmasking rather than a no-op.
  assert.equal(androidMeta('io.sentry.session-replay.mask-all-text'), 'true');
  assert.equal(androidMeta('io.sentry.session-replay.mask-all-images'), 'true');
});

test('the Android still-image attachments stay off too', () => {
  assert.equal(androidMeta('io.sentry.attach-screenshot'), 'false');
  assert.equal(androidMeta('io.sentry.attach-view-hierarchy'), 'false');
});

test('the Android DSN is a real one, not the placeholder', () => {
  // It read REPLACE_WITH_ANDROID_DSN for as long as the app had no project to
  // report to, which made every refusal in that manifest theoretical. Turning
  // on a replay for an app that posts nowhere would have been the same joke.
  const dsn = androidMeta('io.sentry.dsn');
  assert.equal(/REPLACE_WITH/.test(dsn ?? ''), false, 'the Android DSN is still a placeholder');
  assert.match(dsn ?? '', /^https:\/\/\w+@o\d+\.ingest\.us\.sentry\.io\/\d+$/);
  // `/0` was the placeholder's project id and is not a project.
  assert.equal(dsn?.endsWith('/0'), false, 'the DSN has no project id');
});

// THE TWO PHONES AGREE, which is the rule this repository spends the most
// effort on. A reporter that is careful on one and not the other is exactly the
// drift test/design-parity.test.js exists for elsewhere — and here the numbers
// live in two files, in two languages, with nothing but this asserting they are
// the same four decisions.
//
// THE MECHANISMS DIFFER AND THE POLICY DOES NOT. Android masks by the canvas
// strategy, which has no iOS counterpart; iOS masks by the two properties this
// compares. That asymmetry is deliberate and argued in both files. What must
// not drift is the four VALUES, which is what this reads.
test('iOS and Android record replays on identical terms', () => {
  const swift = iosApp();
  const pairs = [
    ['maskAllText', 'io.sentry.session-replay.mask-all-text'],
    ['maskAllImages', 'io.sentry.session-replay.mask-all-images'],
    ['onErrorSampleRate', 'io.sentry.session-replay.on-error-sample-rate'],
    ['sessionSampleRate', 'io.sentry.session-replay.session-sample-rate'],
  ];
  for (const [swiftName, manifestKey] of pairs) {
    const onIOS = swift.match(
      new RegExp(`options\\.sessionReplay\\.${swiftName} = (\\S+)`),
    )?.[1];
    assert.ok(onIOS, `${swiftName} is not set on iOS at all`);
    assert.equal(
      onIOS,
      androidMeta(manifestKey),
      `${swiftName} and ${manifestKey} disagree — one phone is recording on different terms`,
    );
  }
});

test('a simulator and a test run report nothing', () => {
  // WHY: the first three hang reports this project received were all CI. The
  // binary is Fleetwright.debug.dylib under /Users/runner/…/CoreSimulator,
  // build_type is `simulator`, one of them has XCTestCore on the main thread —
  // and they arrive tagged `environment: production` on an iPhone18,1, which is
  // indistinguishable at a glance from an app frozen in somebody's hand. Two of
  // the three had no app code above the run loop at all.
  //
  // Three of this project's first four iOS events are the build system, which
  // is a tracker nobody reads by the fifth. So these runs do not report.
  //
  // The fourth — a watchdog termination from a real TestFlight build — is not
  // this and is not fixed by this. It is only no longer filed beside CI.
  const reporting = iosReporting();
  assert.match(reporting, /#if targetEnvironment\(simulator\)/);
  assert.match(reporting, /XCTestConfigurationFilePath/);
  // And the guard is WIRED, not merely defined — the same failure the Worker's
  // "the hooks are wired" test exists for. Reporting.wanted could be perfect
  // and never consulted.
  assert.match(iosApp(), /guard Reporting\.wanted else \{ return \}/);
});

test('the reporter can still be exercised deliberately', () => {
  // A refusal nobody can lift is how the replay ends up untested: the docs say
  // to turn sessionSampleRate up while trying it, and without this the only
  // place to do that is a signed build on a real phone. It turns reporting ON
  // and cannot point it anywhere — same shape as Screenshots.swift's arguments.
  assert.match(iosReporting(), /-fleetwright-report/);
});

test('a build that reports says which build it is', () => {
  // Unset, the SDK calls everything `production`. That is how a debug build in
  // a simulator on a CI runner came to file its reports beside a stranger's App
  // Store crash — and telling them apart afterwards meant reading the binary
  // path in the stack trace.
  const app = iosApp();
  assert.match(app, /options\.environment = Reporting\.environment/);
  // Read from the plist key, which project.yml binds to the build
  // configuration the way it already binds aps-environment.
  assert.match(iosReporting(), /forInfoDictionaryKey: "SentryEnvironment"/);
  const project = iosProject();
  assert.match(project, /SentryEnvironment: \$\(FLEETWRIGHT_SENTRY_ENVIRONMENT\)/);
  assert.match(project, /Debug:[\s\S]*?FLEETWRIGHT_SENTRY_ENVIRONMENT: development/);
  assert.match(project, /Release:[\s\S]*?FLEETWRIGHT_SENTRY_ENVIRONMENT: production/);
});

test('an unset environment is unknown rather than production', () => {
  // C-5, on the reporter itself. An empty key means the build setting did not
  // reach the plist — a fact about our packaging, not evidence about where the
  // app is running. Guessing the commoner answer is the whole bug above.
  assert.match(iosReporting(), /"unknown"/);
  assert.equal(
    /named\.isEmpty \? "production"/.test(iosReporting()),
    false,
    'an unset environment is being guessed as production',
  );
});

test('no DSN means no reporting, with no second code path', () => {
  // A fresh clone, a contributor's `wrangler dev`, and a self-hosted fleet all
  // run this unchanged and must post nowhere. Sentry treats an absent DSN as
  // disabled, so this stays one path rather than an `if` somebody can get wrong.
  assert.equal(sentryOptions({}).dsn, undefined);
  assert.equal(sentryOptions({ SENTRY_DSN: '' }).dsn, undefined);
  assert.equal(sentryOptions({ SENTRY_DSN: 'https://k@o1.ingest.sentry.io/2' }).dsn, 'https://k@o1.ingest.sentry.io/2');
});

test('the data-collection switches are off, and the sample rate is not 1.0', () => {
  const opts = sentryOptions({});
  // The two the SDK turns on for you.
  assert.equal(opts.dataCollection.userInfo, false);
  assert.deepEqual(opts.dataCollection.httpBodies, []);
  assert.equal(opts.sendDefaultPii, false);
  // The quickstart says 1.0. Every host sends a health frame every fifteen
  // seconds and every phone polls; tracing all of it spends the quota an actual
  // incident needs.
  assert.ok(opts.tracesSampleRate < 1, 'tracing every request on this fleet is noise, not data');
  assert.equal(sentryOptions({ SENTRY_TRACES_SAMPLE_RATE: '0.5' }).tracesSampleRate, 0.5);
});

test('iOS sends no session, whose install id no beforeSend could take out, and scrubs the replay\'s event in beforeSend', () => {
  // sentry-cocoa 9.36.1: SentryHub.m startSession gives a session the
  // SentryInstallation id as its distinctId, sent as `did` through
  // captureSession, which never reaches beforeSend; auto session tracking is
  // on by default. A replay's event goes through prepareEvent and beforeSend
  // (SentryClient+ReplayAndFeedback.m, SentryClient.m), so the user is
  // dropped there with everything else's.
  const app = iosApp();
  assert.match(app, /options\.enableAutoSessionTracking = false/, 'sessions leave with the install id');
  assert.match(app, /options\.beforeSend = \{ event in\s*event\.user = nil/);
  // AND WITH SESSIONS OFF, NOTHING STARTS REPLAY BUT THIS: in 9.36.1 it
  // starts on its own only from a session (SentrySessionReplayIntegration
  // .swift, sentrySessionStarted), so an on-error rate with no start is a
  // replay that never records.
  if (/onErrorSampleRate = (?!0\.0\b)[0-9.]+/.test(app)) {
    assert.match(app, /SentrySDK\.replay\.startBuffering\(\)/, 'replay is configured and nothing starts it');
    assert.ok(app.indexOf('SentrySDK.replay.startBuffering()') > app.indexOf('SentrySDK.start {'), 'the buffer is started before the SDK');
  }
});

test('the hooks are wired, not merely defined', () => {
  // scrubEvent could be perfect and never called. beforeSend and
  // beforeSendTransaction are the only two places it runs; streamed spans
  // have their own hook, proven against the real SDK above.
  const opts = sentryOptions({});
  const dirty = () => ({ request: { url: `https://fleet.example/?token=${CREDENTIAL}`, headers: { a: 'b' } } });
  for (const hook of ['beforeSend', 'beforeSendTransaction']) {
    const out = JSON.stringify(opts[hook](dirty()));
    assert.equal(out.includes(CREDENTIAL), false, `${hook} did not scrub`);
    assert.equal(out.includes('headers'), false, `${hook} kept headers`);
  }
  const crumb = opts.beforeBreadcrumb({ data: { url: `https://x.example/?token=${CREDENTIAL}` } });
  assert.equal(JSON.stringify(crumb).includes(CREDENTIAL), false);
});

test('Android sends no identifier: its own start, a beforeSend and a beforeSendReplay, no sessions, and the SDK\'s provider off', () => {
  // THE SDK PUTS A PER-INSTALL ID in user.id whatever send-default-pii says,
  // and only code takes it out. Started from the manifest alone there was no
  // code; so the provider is off and the app starts it, with the scrub.
  assert.equal(androidMeta('io.sentry.auto-init'), 'false');
  assert.match(androidManifest(), /<application\s[^>]*android:name="\.FleetwrightApp"/);
  const app = readFileSync(new URL('../apps/android/app/src/main/java/network/thetech/fleetwright/FleetwrightApp.kt', import.meta.url), 'utf8');
  assert.match(app, /SentryAndroid\.init\(this\)[\s\S]*beforeSend = SentryOptions\.BeforeSendCallback \{ event, _ -> Reporting\.scrub\(event\) \}/);
  // AND THE OTHER DOORS (sentry-android 8.67.0): a replay is sent through
  // beforeSendReplay, never beforeSend, with the per-install id filled in;
  // a session carries it as its distinctId and passes through neither, so
  // sessions are not started at all.
  assert.match(app, /beforeSendReplay = SentryOptions\.BeforeSendReplayCallback \{ event, _ -> Reporting\.scrubReplay\(event\) \}/);
  assert.equal(androidMeta('io.sentry.auto-session-tracking.enable'), 'false', 'sessions leave with the per-install id');
  // AND REPLAY STILL STARTS WITHOUT ONE. In 8.67.0 it is started by
  // LifecycleWatcher.startSession, which calls ReplayController
  // .onAppForegrounded whether or not it started a session, and that
  // watcher exists only while auto sessions or app-lifecycle breadcrumbs are
  // on (AppLifecycleIntegration). With sessions off, the breadcrumbs are what
  // keep the on-error replay recording.
  assert.notEqual(androidMeta('io.sentry.breadcrumbs.app-lifecycle'), 'false', 'with sessions off, nothing would start the replay');
  // Nor in code, where SentryAndroid.init's options would override the manifest.
  assert.doesNotMatch(app, /isEnableAppLifecycleBreadcrumbs\s*=\s*false|setEnableAppLifecycleBreadcrumbs\(\s*false/, 'with sessions off, nothing would start the replay');
  // What the scrub does is run on a real event, and a real replay, in ReportingTest.kt.
  const test = readFileSync(new URL('../apps/android/app/src/test/java/network/thetech/fleetwright/ReportingTest.kt', import.meta.url), 'utf8');
  assert.match(test, /fun aReportLeavesWithNoIdentifier\(\)[\s\S]*assertNull\(sent\.user\)/);
  assert.match(test, /fun aReplayLeavesWithNoIdentifier\(\)[\s\S]*Reporting\.scrubReplay\(replay\)[\s\S]*assertNull\(sent\.user\)/);
});
