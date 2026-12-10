# The contract, v1

What a sender may send and what it is answered, in words.
[`contract/v1.json`](contract/v1.json) says the same in OpenAPI 3.1 and is the
one that is checked: `npm run contract` holds it to OpenAPI, and
`test/contract.test.js` holds the relay to it both ways. When this page and
that file disagree, the file is right and this page is a bug.

Version **1.0.0** ([changelog](contract/CHANGELOG.md)). Served at
`https://push.consultinc.group/v1/contract.json`.

## Two ways in, one handler

| Caller | Transport | Authenticated by | Sender |
|---|---|---|---|
| A Worker on the relay's Cloudflare account (the central fltwrt.com coordinator) | Service binding to the entrypoint `Sender` | The binding: callable only by Workers on the same account, with no public URL | The `sender` in the binding's `[services.props]`, which must be listed under the app's `bindingSenders` in [`apps.json`](apps.json) |
| Anybody else (a self-hosted coordinator, another app's backend) | HTTPS, `https://push.consultinc.group` | `Authorization: Bearer <sender>.<secret>` | The registered sender; its secret is kept as a SHA-256 |

Both are answered by the same code (`src/relay.js`), with the same body and
the same reply objects. Over the binding a refusal's HTTP status is not
returned; its `error.code` says what it was.

## Calls

All bodies are JSON, at most 64 KiB. Every reply has `ok`; every refusal is
`{ "ok": false, "error": { "code", "text" } }`.

| Call | Who | Request | Reply |
|---|---|---|---|
| `POST /v1/senders` | anybody, for an app whose `senders` is `open`; 100 new senders an hour across everybody | `{ "app" }` | `201 { ok, sender, secret, text }`. The secret is shown once |
| `DELETE /v1/senders/self` | a sender | none | `200 { ok, text }`. Its row and every counter it has are deleted |
| `POST /v1/push` | a sender | `{ "app", "scope"?, "items": [ … ] }` | `200 { ok, sent, dead }` |
| `Sender.push(body)` | a binding sender | the same body as `POST /v1/push` | the same objects |
| `GET /v1/contract.json` | anybody | none | `contract/v1.json` |

### A push

```json
{
  "app": "fleetwright",
  "scope": "bbb",
  "items": [
    {
      "platform": "ios",
      "token": "<APNs device token or Live Activity push token>",
      "apns": {
        "headers": { "apns-push-type": "alert", "apns-priority": "10", "apns-expiration": "1765371600", "apns-collapse-id": "cc-brave-otter" },
        "payload": { "aps": { "alert": { "title": "…", "body": "…" }, "mutable-content": 1 }, "e": "<sealed>" }
      }
    },
    {
      "platform": "android",
      "token": "<FCM registration token>",
      "fcm": { "message": { "data": { "e": "<sealed>" }, "android": { "priority": "HIGH", "ttl": "3600s" } } }
    }
  ]
}
```

**The sender builds the provider's payload.** For APNs, the whole payload,
`aps` and all, and the headers below; for FCM, the whole v1 `message` but its
target. The relay adds the token, the APNs topic and the app's credentials,
and nothing else. It never reads, edits or logs `payload` or `message`.

**A Live Activity** is an `ios` item with `apns-push-type: liveactivity`. The
relay sends it to the topic `<bundle>.push-type.liveactivity` and counts it
against the activity cap, not the push cap. It is not sealed, because
ActivityKit reads the content state itself before any code of the app runs;
TERMS.md says so.

### The reply

```json
{ "ok": true, "sent": 3, "dead": ["<token>"] }
```

`sent` is how many items the provider accepted. `dead` lists the tokens a
provider said will never be delivered to again: APNs `410`, `BadDeviceToken`,
`Unregistered`, `ExpiredToken`; FCM `404` or `UNREGISTERED`. The sender should
forget them. An item neither sent nor dead failed for some other reason (FCM's
`INVALID_ARGUMENT`, which is what an APNs token looks like to FCM, is one) and
its registration should be kept.

## What the relay checks, and nothing more

A call that breaks any of these is refused whole with `400 invalid_request`,
before anything is counted or delivered:

- the body is `{ app, scope?, items }` and nothing else;
- `scope`, when given, is 1 to 64 of `A–Z a–z 0–9 _ -`;
- `items` is 1 to 100 items;
- an item is `{ platform: "ios", token, apns }` or `{ platform: "android", token, fcm }`, and nothing else;
- a token is 1 to 400 characters;
- `apns.headers` has `apns-push-type` (`alert`, `background` or `liveactivity`)
  and `apns-priority` (`"5"` or `"10"`), and may have `apns-expiration` (digits)
  and `apns-collapse-id` (1 to 64 printable ASCII characters); **no other
  header**, and in particular not `apns-topic`, which is the app's;
- `apns.payload` is an object of at most 4096 bytes as JSON, Apple's limit
  (the one rule the schema cannot say);
- `fcm.message` is an object without `token`, `topic` or `condition`: the relay
  sets `token`, and a sender may not aim anywhere else.

The other refusals. A well-formed call is checked for its app, then (through
the binding) its sender's name, then the app's credentials, then, in one step,
the secret, the app and the caps:

| Refusal | Status | Code |
|---|---|---|
| The app is not in `apps.json` | 404 | `unknown_app` |
| No sender, a wrong secret, a forgotten sender, or a binding whose props name nobody `apps.json` lists for the app | 401 | `unauthorised` |
| A sender naming an app other than its own | 403 | `app_mismatch` |
| The app has no APNs credentials on this relay and the call has an iOS item (and the same for FCM and Android). Refused before it is counted, and before the sender is proved | 422 | `app_has_no_apns`, `app_has_no_fcm` |
| A cap would be passed | 429 | `limited` |
| Registering for an app whose `senders` is `invite` | 403 | `registration_closed` |
| Not JSON; over 64 KiB; not a path; not a method that path takes | 400, 413, 404, 405 | `invalid_json`, `too_large`, `not_found`, `method_not_allowed` |
| Something in the relay threw. Nothing was kept | 500 | `failed` |

**Which platforms an app has configured is public.** The credentials are
checked before the sender, so that a call the relay cannot deliver is refused
without counting it, and anybody, signed in or not, can tell from a `422`
whether an app has APNs or FCM credentials here. It says nothing about the
credentials themselves, and it is no more than the app's store listing says.

## Caps

| Counted | Per hour | Default |
|---|---|---|
| Notifications, per sender | 600, or the sender's `push` in `bindingSenders` | today's per-fleet cap |
| Notifications, per (sender, scope), when a scope is sent | 600 | today's per-fleet cap, so one tenant cannot spend another's |
| Live Activity updates, per sender and per (sender, scope) | 1,200, or the sender's `activity` in `bindingSenders` | today's |
| Every HTTPS sender of one app together | 12,000 notifications and 24,000 Live Activity updates | twenty senders' worth, so that registering many senders does not multiply the cap. Binding senders are not counted in it |
| New senders, across everybody | 100 | today's |

A call over **any** cap that applies is refused whole and nothing in it is
counted:

```json
{ "ok": false, "limited": true, "limit": 600, "resetAt": 1796907600000,
  "error": { "code": "limited", "text": "This sender is over the relay's cap of 600 notifications an hour. It resets at 2026-12-10T13:00:00.000Z." } }
```

with `retry-after` in seconds. Windows are clock hours; a counter is
overwritten when its window turns.

**When the app's ceiling is reached**, every HTTPS sender of that app is
refused until the hour turns, however little each has sent, with the same
`429` and the text *"Every sender of this app together is over the relay's cap
of 12000 notifications an hour. It resets at …"*. For a self-hosted
coordinator that is a notification not delivered, said in its log with when
it resets, as any other cap is; nothing it does differently helps before then.
The ceiling is there because registering is open: without it, one actor with
many registrations would hold many senders' caps.

## Fixtures

Recorded requests and the relay's real answers, one per file, in
[`contract/fixtures/v1/`](contract/fixtures/v1). They are what Fleetwright's
tests can pin: each `response` is written by `test/contract.test.js` from what
the relay answered (`UPDATE_FIXTURES=1`), and that test fails when the relay
stops answering it. The credentials in them are examples
(`EXAMPLEsenderID0000000`), swapped for a real sender's on replay.

```json
{
  "name": "…",
  "transport": "https",
  "request": { "method": "POST", "path": "/v1/push", "headers": { "authorization": "Bearer <sender>.<secret>" }, "body": { … } },
  "providers": { "<token>": { "status": 410, "body": { "reason": "Unregistered" } } },
  "setup": { "sentThisHour": 600 },
  "response": { "status": 200, "body": { … } }
}
```

`transport` is `https` or `binding` (then `props` and `request.body` only).
`providers`, `setup` and `registry` are what the replay needs to reach that
answer, and a sender ignores them: how the stand-ins for Apple and Google
answer which token; how much was sent first (`sentThisHour`), which app the
example sender is registered for (`senderOf`), or that the relay's state is
unavailable (`stateUnavailable`); and, for an answer the committed
`apps.json` cannot give, the registry to replay it against.

| Fixture | Shows |
|---|---|
| `register.json`, `register-unknown-app.json` | registering, and an app the relay does not have |
| `register-closed.json` | registering for an app whose `senders` is `invite` |
| `register-failed.json` | the relay's state unavailable: `500 failed`, nothing kept |
| `push-app-mismatch.json` | a sender of one app naming another |
| `push-ios-alert.json` | a sealed alert with a scope, an expiry and a collapse id |
| `push-ios-background.json` | a background push |
| `push-ios-liveactivity.json` | a Live Activity update |
| `push-android-data.json` | a sealed data-only FCM message |
| `push-dead-tokens.json` | providers saying tokens are gone |
| `push-limited.json` | a sender over its cap |
| `push-unauthorised.json` | a wrong secret |
| `push-sender-sets-topic.json` | a sender trying to choose the topic |
| `binding-push.json` | the central coordinator through the binding |
| `forget.json` | a sender forgetting itself |

**The other direction.** Fleetwright records the requests its client really
sends at `test/fixtures/push-apn-relay/v1/*.json`, in the same format (a
`response` is optional there). `npm run check` here checks each against the
contract and against `src/validate.js` (`scripts/check-fixtures.mjs`), so a
change here that would refuse a request Fleetwright sends fails before it
merges.

## Versions

Versioned by path and by `info.version`. Additive changes are a minor version;
anything a working sender would be refused for is `/v2/`, served beside `/v1/`
until no sender uses v1. While this lives in Fleetwright, Fleetwright's own
tests read this file directly; a copy with its sha256 comes back when the
relay moves to its own repository.

## Not in the contract

`POST /v1/import`, the one-time import of Fleetwright's registrations, exists
only for an hour after the import run puts a `RELAY_IMPORT_KEY` secret on
the Worker, and answers only to it (README.md, "The import"). It is not part of v1 and goes when the key does.
