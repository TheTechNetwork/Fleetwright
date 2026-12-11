// Delivery: each item to the provider that can reach it, with the app's own
// credentials and the topic apps.json gives, and the provider's answer
// turned into sent, dead or neither. What the sender built is what the
// provider gets; the relay adds the token, the topic and the credentials.
//
//   npm test -- test/delivery.test.js

import test from 'node:test';
import assert from 'node:assert/strict';

import { activityItem, androidItem, credentials, iosItem, keys, relay, withProviders, V1_OPEN } from './support/relay.mjs';

/** A service account nothing has exchanged yet, so a test sees its own exchanges. @param {string} who */
const freshAccount = (who) => JSON.stringify({ client_email: `${who}@project.iam.gserviceaccount.com`, private_key: keys.fcm.pem, project_id: 'fleetwright-test' });

test('APNs is sent the topic from apps.json, the sender\'s headers, its payload as it was, and a provider token that verifies', async (t) => {
  // v1 behaviour, at a moment v1 is open (support/relay.mjs, V1_OPEN).
  t.mock.timers.enable({ apis: ['Date'], now: V1_OPEN });
  // A key id no other test uses, so the provider token is not already cached
  // in this isolate whichever test ran first, and the one-token assertion
  // below sees this call's deliveries start together on a cold cache.
  const r = relay(credentials({ FLEETWRIGHT_APNS_KEY_ID: 'KEYIDCOLD1' }));
  const { bearer } = await r.register();
  const alert = iosItem('a1b2', { 'apns-expiration': '1765371600', 'apns-collapse-id': 'cc-brave-otter' });
  const background = iosItem('c3d4', { 'apns-push-type': 'background', 'apns-priority': '5' });
  await withProviders(async (seen) => {
    const got = await r.call('POST', '/v1/push', { app: 'fleetwright', items: [alert, background, activityItem('e5f6')] }, { bearer });
    assert.deepEqual(got.body, { ok: true, sent: 3, dead: [] });
    const [a, b, live] = [...seen.apns].sort((x, y) => x.token.localeCompare(y.token));
    assert.equal(a.host, 'api.push.apple.com', 'apps.json says production');
    assert.equal(a.headers['apns-topic'], 'network.thetech.fleetwright');
    assert.equal(b.headers['apns-topic'], 'network.thetech.fleetwright');
    // Apple rejects a liveactivity push to the bare bundle id.
    assert.equal(live.headers['apns-topic'], 'network.thetech.fleetwright.push-type.liveactivity');
    assert.deepEqual({ ...a.headers, authorization: '' }, { 'apns-push-type': 'alert', 'apns-priority': '10', 'apns-expiration': '1765371600', 'apns-collapse-id': 'cc-brave-otter', 'apns-topic': 'network.thetech.fleetwright', authorization: '' });
    assert.equal(a.body, JSON.stringify(alert.apns.payload));
    // The provider token: ES256, raw r||s, the key id in the header, the team as issuer.
    const [h, c, sig] = a.headers.authorization.replace(/^bearer /, '').split('.');
    assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url').toString()), { alg: 'ES256', kid: 'KEYIDCOLD1', typ: 'JWT' });
    assert.equal(JSON.parse(Buffer.from(c, 'base64url').toString()).iss, 'TEAMID6789');
    assert.equal(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, keys.apns.publicKey, Buffer.from(sig, 'base64url'), new TextEncoder().encode(`${h}.${c}`)), true);
    // Apple throttles a provider that mints one per notification.
    assert.equal(new Set(seen.apns.map((x) => x.headers.authorization)).size, 1);
  });
});

test('FCM is sent the sender\'s message with the token the relay was given, after one exchange for the whole call', async (t) => {
  // v1 behaviour, at a moment v1 is open (support/relay.mjs, V1_OPEN).
  t.mock.timers.enable({ apis: ['Date'], now: V1_OPEN });
  const r = relay(credentials({ FLEETWRIGHT_FCM_SERVICE_ACCOUNT: freshAccount('one-exchange') }));
  const { bearer } = await r.register();
  await withProviders(async (seen) => {
    const items = [androidItem('fcm-1'), androidItem('fcm-2'), androidItem('fcm-3')];
    assert.deepEqual((await r.call('POST', '/v1/push', { app: 'fleetwright', items }, { bearer })).body, { ok: true, sent: 3, dead: [] });
    assert.equal(seen.exchanges, 1);
    const one = seen.fcm.find((x) => x.message.token === 'fcm-1');
    assert.equal(one.url, 'https://fcm.googleapis.com/v1/projects/fleetwright-test/messages:send');
    assert.equal(one.headers.authorization, 'Bearer ya29.stand-in');
    assert.deepEqual(one.message, { ...items[0].fcm.message, token: 'fcm-1' });
  });
});

test('what a provider says is gone comes back as dead, and what it refused for another reason does not', async (t) => {
  // v1 behaviour, at a moment v1 is open (support/relay.mjs, V1_OPEN).
  t.mock.timers.enable({ apis: ['Date'], now: V1_OPEN });
  const r = relay();
  const { bearer } = await r.register();
  await withProviders(async (seen) => {
    seen.answers.set('apns-410', { status: 410, body: { reason: 'Unregistered' } });
    seen.answers.set('apns-bad', { status: 400, body: { reason: 'BadDeviceToken' } });
    seen.answers.set('apns-expired', { status: 410, body: { reason: 'ExpiredToken' } });
    seen.answers.set('fcm-404', { status: 404, body: { error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } } });
    seen.answers.set('fcm-unreg', { status: 400, body: { error: { status: 'INVALID_ARGUMENT', details: [{ errorCode: 'UNREGISTERED' }] } } });
    // Not dead: an APNs token posted to FCM is INVALID_ARGUMENT, and calling
    // that dead made a phone unregister itself in Fleetwright.
    seen.answers.set('fcm-invalid', { status: 400, body: { error: { status: 'INVALID_ARGUMENT' } } });
    seen.answers.set('apns-topic', { status: 400, body: { reason: 'BadTopic' } });
    seen.answers.set('apns-busy', { status: 503, body: { reason: 'ServiceUnavailable' } });
    const items = [
      iosItem('apns-410'), iosItem('apns-bad'), activityItem('apns-expired'), iosItem('apns-topic'), iosItem('apns-busy'), iosItem('apns-ok'),
      androidItem('fcm-404'), androidItem('fcm-unreg'), androidItem('fcm-invalid'), androidItem('fcm-ok'),
    ];
    const got = await r.call('POST', '/v1/push', { app: 'fleetwright', items }, { bearer });
    assert.equal(got.body.sent, 2);
    assert.deepEqual([...got.body.dead].sort(), ['apns-410', 'apns-bad', 'apns-expired', 'fcm-404', 'fcm-unreg']);
  });
});

test('one device\'s failure costs that device, not the page behind it', async (t) => {
  // v1 behaviour, at a moment v1 is open (support/relay.mjs, V1_OPEN).
  t.mock.timers.enable({ apis: ['Date'], now: V1_OPEN });
  const r = relay(credentials({ FLEETWRIGHT_FCM_SERVICE_ACCOUNT: freshAccount('refused') }));
  const { bearer } = await r.register();
  await withProviders(async (seen) => {
    seen.answers.set('reset', { drop: true });
    const ios = await r.call('POST', '/v1/push', { app: 'fleetwright', items: [iosItem('reset'), iosItem('after-1'), iosItem('after-2')] }, { bearer });
    assert.deepEqual(ios.body, { ok: true, sent: 2, dead: [] });
    // An account Google refuses fails the Android items once, not once each,
    // and the iOS items in the same call still go.
    seen.refuseExchange = true;
    const mixed = await r.call('POST', '/v1/push', { app: 'fleetwright', items: [androidItem('f1'), androidItem('f2'), iosItem('i1')] }, { bearer });
    assert.deepEqual(mixed.body, { ok: true, sent: 1, dead: [] });
    assert.equal(seen.exchanges, 1);
    assert.equal(seen.fcm.length, 0);
  });
});

test('a token is one path segment at Apple, whatever a sender hands over', async (t) => {
  // v1 behaviour, at a moment v1 is open (support/relay.mjs, V1_OPEN).
  t.mock.timers.enable({ apis: ['Date'], now: V1_OPEN });
  // Fleetwright #351: interpolated, `zz/../<token>` became another phone's
  // address once the URL was serialised.
  const victim = '9b1f3c7e5a2d4806'.repeat(4);
  const r = relay();
  const { bearer } = await r.register();
  await withProviders(async (seen) => {
    await r.call('POST', '/v1/push', { app: 'fleetwright', items: [iosItem(`zz/../${victim}`), iosItem(`${victim}#zz`)] }, { bearer });
    assert.equal(seen.apns.length, 2);
    for (const call of seen.apns) assert.notEqual(call.path, `/3/device/${victim}`, call.url);
  });
});

test('an app with no credentials for a platform refuses that platform\'s items before counting them', async (t) => {
  // v1 behaviour, at a moment v1 is open (support/relay.mjs, V1_OPEN).
  t.mock.timers.enable({ apis: ['Date'], now: V1_OPEN });
  const noApple = relay(credentials({ FLEETWRIGHT_APNS_KEY: '' }));
  const a = await noApple.register();
  const before = new Map(noApple.storage.rows);
  const ios = await noApple.call('POST', '/v1/push', { app: 'fleetwright', items: [iosItem('t')] }, { bearer: a.bearer });
  assert.equal(ios.status, 422);
  assert.equal(ios.body.error.code, 'app_has_no_apns');
  assert.deepEqual(noApple.storage.rows, before, 'a call that could not be delivered was counted');

  const noGoogle = relay(credentials({ FLEETWRIGHT_FCM_SERVICE_ACCOUNT: 'not json and not base64 of it' }));
  const b = await noGoogle.register();
  assert.equal((await noGoogle.call('POST', '/v1/push', { app: 'fleetwright', items: [androidItem('t')] }, { bearer: b.bearer })).body.error.code, 'app_has_no_fcm');
});

test('a service account is taken as JSON or as base64 of it', async (t) => {
  // v1 behaviour, at a moment v1 is open (support/relay.mjs, V1_OPEN).
  t.mock.timers.enable({ apis: ['Date'], now: V1_OPEN });
  const r = relay(credentials({ FLEETWRIGHT_FCM_SERVICE_ACCOUNT: Buffer.from(freshAccount('base64')).toString('base64') }));
  const { bearer } = await r.register();
  await withProviders(async () => {
    assert.deepEqual((await r.call('POST', '/v1/push', { app: 'fleetwright', items: [androidItem('t')] }, { bearer })).body, { ok: true, sent: 1, dead: [] });
  });
});
