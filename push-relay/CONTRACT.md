# The contract, v2

What a sender may send and what it is answered, in words.
[`contract/v2.json`](contract/v2.json) says the same in OpenAPI 3.1 and is the
one that is checked: `npm run contract` holds it to OpenAPI, and every v2
answer any test gets is held to it (`test/support/relay.mjs`). v1 is
[`contract/v1.json`](contract/v1.json), unchanged, and `test/contract.test.js`
holds the relay to it both ways. When this page and those files disagree, the
files are right and this page is a bug.

Version **2.0.0** ([changelog](contract/CHANGELOG.md)). Served at
`https://push.consultinc.group/v2/contract.json`, beside v1's at
`/v1/contract.json` until every app's `v1Until` (below, "v1").

## Two ways in, one handler

| Caller | Transport | Authenticated by | Sender |
|---|---|---|---|
| A Worker on the relay's Cloudflare account (the central fltwrt.com coordinator) | Service binding to the entrypoint `Sender` | The binding: callable only by Workers on the same account, with no public URL | The `sender` in the binding's `[services.props]`, which must be listed under the app's `bindingSenders` in [`apps.json`](apps.json). No invite, no domain and no signature: none would add anything to an identity the deployer fixes |
| Anybody else (a self-hosted coordinator, another app's backend) | HTTPS, `https://push.consultinc.group` | `Authorization: Signed <sender>.<ts>.<nonce>.<signature>`, by the sender's own key | A sender the relay's owner invited (below); the relay keeps its public key and nothing secret |

Both are answered by the same code (`src/relay.js`), with the same body and
the same reply objects. Over the binding a refusal's HTTP status is not
returned; its `error.code` says what it was.

## Calls

All bodies are JSON, at most 64 KiB. Every reply has `ok`; every refusal is
`{ "ok": false, "error": { "code", "text" } }`. A v2 path takes no query
string (`400 invalid_request`).

| Call | Who | Request | Reply |
|---|---|---|---|
| `POST /v2/senders` | the holder of an invited key | `{ "app", "invite", "key", "domain"? }` | `202 { ok, challenge, expiresAt }` |
| `POST /v2/senders/verify` | the same | `{ "challenge", "ts", "proof" }` | `201 { ok, sender, text }` |
| `DELETE /v2/senders/self` | a sender, signed | none | `200 { ok, text }`. Its row, its nonces and every counter it has are deleted |
| `POST /v2/push` | a sender, signed | `{ "app", "scope"?, "items": [ … ] }` | `200 { ok, sent, dead }` |
| `Sender.push(body)` | a binding sender | the same body as `POST /v2/push` | the same objects |
| `GET /v2/status` | anybody | none | `200 { ok, invites, senders, v1, countedAt }` (below) |
| `GET /v2/contract.json` | anybody | none | `contract/v2.json` |

## Who may be a sender

Each app's `senders` in [`apps.json`](apps.json) says:

| `senders` | v2 registration | v1 registration |
|---|---|---|
| `invite` | an owner's invite naming this app and the sender's key | refused, `registration_closed` |
| `invite+domain` | the same, and the invite names a host, which must show the key (below) | refused, `registration_closed` |
| `open` | refused, `registration_closed` | anybody, capped. **No app keeps this value** |

Fleetwright's app is `invite+domain`. Whatever the policy, every v2 HTTPS
request after registration is signed; there is no unsigned v2 call but
`GET /v2/contract.json` and `GET /v2/status`. An app may also list
`revokedKeys`: sender keys the relay refuses from the deploy that lists them
(`401 revoked`), at registration and on every request. That is how the owner
revokes a sender, with no admin route.

### Keys and signatures

ECDSA P-256 with SHA-256. A public key is the uncompressed point `0x04‖x‖y`,
base64url without padding: **87 characters**. A signature is raw `r‖s` (64
bytes, IEEE P1363, not DER), base64url: **86 characters**. A key's `kid` is 16
hex characters of SHA-256 over the canonical `{"crv","kty","x","y"}`. Nonces
are 16 random bytes and a challenge 32, base64url (22 and 43 characters).

A signature covers a context line, a newline, and the payload as **canonical
JSON**: keys sorted, `undefined` left out, no whitespace. The prefix is
`push-apn-relay/v1/`, which is the signing format's version and not the API's.
The three signed strings, exactly (`domain` is left out where the app proves
none):

```
push-apn-relay/v1/invite
{"app":"fleetwright","domain":"fleet.example.org","expires":1797512400000,"issuedAt":1796907600000,"key":"<sender key, 87>","kid":"<owner kid>","nonce":"<22>","v":1}

push-apn-relay/v1/register
{"app":"fleetwright","challenge":"<43>","domain":"fleet.example.org","host":"push.consultinc.group","invite":"<the invite's nonce>","key":"<sender key>","ts":1796907660000}

push-apn-relay/v1/request
{"body":"<sha256 hex of the exact body bytes>","host":"push.consultinc.group","method":"POST","nonce":"<22>","path":"/v2/push","sender":"<22>","ts":1796907700000}
```

`host` is the relay's host as it was asked, so a signature for one deployment
of the relay does not verify on another. Fleetwright's
`test/fixtures/push-apn-relay/v2/signing.json` holds these strings for a fixed
test key pair, with signatures; `npm run fixtures` rebuilds every one here and
Fleetwright's tests rebuild them there.

### Invites

The relay's owner signs an invite, in GitHub Actions, with a private key that
exists only as the secret `PUSH_RELAY_INVITE_KEY` (`scripts/invite.mjs mint`).
The relay holds the public half as `RELAY_INVITE_KEY`, which the deploy
derives from the same secret (`scripts/invite.mjs public`). On the wire:

```
invite1.<base64url(payload bytes)>.<base64url(signature)>
```

where the payload is `{ v: 1, app, domain?, key, kid, nonce, issuedAt, expires }`
and `key` is the **sender's** public key; `kid` is the owner key's. An invite
is not a secret: using it needs the invited key's signature over the relay's
fresh challenge.

`POST /v2/senders` checks, in this order, before anything is kept:

| # | Check | Refusal |
|---|---|---|
| 1 | `RELAY_INVITE_KEY` is set to a public key | `503 invites_not_configured` |
| 2 | The request is `{ app, invite, key, domain? }`, `key` is a P-256 point, `domain` (in the request and the invite) is a host the relay checks (below), and the invite is `invite1.<p>.<s>` whose payload is JSON with exactly the fields above, `v` 1 | `400 invalid_request` |
| 3 | `kid` is `RELAY_INVITE_KEY`'s, the payload bytes are exactly the canonical JSON of what they parse to, and the signature verifies | `403 invite_invalid`, the text naming both kids |
| 4 | `issuedAt ≤ now + 5 min`, `now < expires`, `expires − issuedAt ≤ 30 days` | `403 invite_expired` |
| 5 | The invite's `app` is the request's; the app exists and is not `open` | `403 invite_wrong_app`; `404 unknown_app`; `403 registration_closed` |
| 6 | The invite's `key` is the request's | `403 invite_wrong_key` |
| 7 | `invite+domain`: the invite names a domain and the request names the same; `invite`: neither names one | `403 invite_wrong_domain` |
| 8 | The key is not in the app's `revokedKeys` | `401 revoked` |
| 9 | The invite has not registered a sender | `409 invite_used` |
| 10 | 3 registrations begun an hour **with this invite** | `429 limited` |

Then the relay keeps the registration for **10 minutes** under a new
challenge and answers `202 { ok, challenge, expiresAt }`.

Check 10 is per invite, not across everybody, because nothing up to here is
secret: the invite is printed in a public Actions run and the key is on a
public page, so anybody can send this request. What a replay of one invite
can spend is that invite's own few an hour, and the pending rows they make.
The cap everybody shares is spent when a registration finishes, below.

`POST /v2/senders/verify` `{ challenge, ts, proof }` finishes it. `proof` is
the invited key's signature over the `register` string above. Checked: the
challenge is pending (`404 challenge_unknown`); `|now − ts| ≤ 5 minutes`
(`401 stale`); the proof verifies (`401 proof_invalid`); the key is not
revoked (`401 revoked`); for an `invite+domain` app, the domain check
(`422 domain_check_failed`); the invite has not expired since the
registration began (`403 invite_expired`); the invite is still unused
(`409 invite_used`); 100 senders made an hour across everybody (`429
limited`), counted here because only the invited key's holder gets this far.
Then, in one step, the invite is marked used, the sender is made and the
challenge is marked done with it: `201 { ok, sender }`. A failed domain check
leaves the registration pending and **does not use the invite**, so the
sender can fix its host and verify again until the challenge expires.

**Asking again is safe.** Until the challenge would have expired, the same
challenge with a fresh proof by the same key answers the same `201` and the
same sender, and checks and spends nothing again. A sender that never saw
its `201` (a timeout, a dropped connection) verifies again rather than
beginning again, which would find its invite used.

### The domain check

For an `invite+domain` app the relay fetches, once:

```
GET https://<domain>/.well-known/push-apn-relay/<challenge>
→ 200, the body exactly {"challenge":"<challenge>","key":"<key>","v":1}
```

At the origin's root, which RFC 8615 reserves for the origin's owner, and only
the host the owner signed into the invite. The domain is lower-case ASCII
(IDNA A-labels), at least two labels, no port, no trailing dot; not an IPv4
or IPv6 address; its last label is not all digits; not `localhost` or under
`localhost`, `local`, `internal`, `lan`, `home`, `arpa`, `test`, `example`,
`invalid` or `onion`; not the relay's own `consultinc.group`. Before
fetching, the name's A and AAAA records are read over DNS over HTTPS
(`cloudflare-dns.com`, 3 seconds); any private, loopback, link-local, shared,
benchmarking, documentation, multicast or reserved IPv4 address fails the
check. An IPv6 address passes only inside the global unicast `2000::/3`, and
not in `2001::/23` (Teredo included), `2001:db8::/32` or `3fff::/20`; one
that carries an IPv4 address (`::ffff:a.b.c.d`, `::ffff:0:a.b.c.d`,
`::a.b.c.d`, `64:ff9b::/96`, `2002::/16`) is judged by that IPv4 address. The fetch follows **no redirect**,
the same host's included, sends no credentials, and has 5 seconds and 1,024
bytes for the whole exchange. `error.reason` says which way it failed:
`private_address`, `unresolvable`, `redirect`, `status`, `too_large`,
`timeout`, `mismatch` or `tls`. `tls` is a connection that could not be
made; an answer that breaks off part-way is `mismatch`, since what arrived is
not the document. Nothing from the answer is kept, logged or returned but
that.

A passed check proves that, at that moment, whatever answers HTTPS at the
root of exactly that host, with a publicly valid certificate, served the key
the invite names under a challenge only the relay knew. It does not prove
ownership of the domain (the owner judges that when minting), ongoing control
(the check runs once), or that later requests come from that host: after
registration only the key is checked, and the relay does not keep the domain.

### Signed requests

`POST /v2/push` and `DELETE /v2/senders/self` carry

```
Authorization: Signed <sender>.<ts>.<nonce>.<signature>
```

with `ts` in milliseconds since the epoch, in decimal, and the signature over
the `request` string above: `body` is the SHA-256, in hex, of exactly the
bytes sent (of zero bytes for a DELETE); `path` is the exact path; `method` is
upper case. In order:

1. The header parses; otherwise `401 unauthorised`. A `Bearer` header on a v2
   path is `401 unauthorised` too: there is no secret in v2.
2. The relay has a sender by that id, otherwise `401 unknown_sender`: it was
   forgotten (180 days unused, or deleted) or never registered, and a sender
   told this registers again. It is a v2 sender (`401 unauthorised`) of the
   body's `app` (`403 app_mismatch`). `unknown_sender` is only ever this:
   every other `401` here is `unauthorised`, `stale`, `revoked` or
   `replayed`, and a sender must not forget its id on any of those, which
   anybody can provoke by sending its id with a wrong signature.
3. `|now − ts| ≤ 5 minutes`, otherwise `401 stale`.
4. Its key is not in the app's `revokedKeys`, otherwise `401 revoked`.
5. The signature verifies, otherwise `401 unauthorised`. A request refused
   here records nothing, so a forger cannot use up a sender's nonces.
6. In one step: the nonce has not been seen in the last five minutes
   (`401 replayed`), and is remembered **even when a cap then refuses the
   call**, so a refused request cannot be sent again once the hour turns;
   then the caps. At most 1,024 nonces are kept per sender; past that,
   `429 limited`.

`scope` is read only from the signed body.

### Status

`GET /v2/status` is public:

```json
{ "ok": true, "invites": "<owner kid>", "senders": { "v1": 3, "v2": 12 },
  "v1": { "until": "2027-03-10", "lastUsedDay": "2026-12-11" }, "countedAt": 1796911200000 }
```

`invites` is null when invites are off. `senders` is counted by the relay's
hourly sweep and is null until it has run. `v1.until` is the latest `v1Until`
of any app, or null; `v1.lastUsedDay` is the last UTC day any v1 call was
admitted. No sender id, key or domain. The answer is served from the relay's
cache for up to 60 seconds (`cache-control: public, max-age=60`).

## v1

Served beside v2 until each app's `v1Until`, a day in `apps.json`
(`fleetwright`: `2027-03-10`). Until then an existing v1 sender keeps working
exactly as [`contract/v1.json`](contract/v1.json) says, with
`Authorization: Bearer <sender>.<secret>`:

| Call | Who | Request | Reply |
|---|---|---|---|
| `POST /v1/senders` | anybody, for an app whose `senders` is `open`, which none is: `403 registration_closed` | `{ "app" }` | `201 { ok, sender, secret, text }` |
| `DELETE /v1/senders/self` | a v1 sender | none | `200 { ok, text }` |
| `POST /v1/push` | a v1 sender | `{ "app", "scope"?, "items": [ … ] }` | `200 { ok, sent, dead }` |
| `GET /v1/contract.json` | anybody | none | `contract/v1.json` |

**From the start (UTC) of an app's `v1Until`**, `POST /v1/push` and
`DELETE /v1/senders/self` for its senders answer `410 version_retired`, and the
next hourly sweep deletes every v1 sender of that app, its secret's hash with
it. No v1 sender is upgraded in place: each one registers again with an
invite.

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
the signature (or v1's secret), the app and the caps:

| Refusal | Status | Code |
|---|---|---|
| The app is not in `apps.json` | 404 | `unknown_app` |
| No sender, a signature that does not verify (or a wrong v1 secret), a forgotten v1 sender, or a binding whose props name nobody `apps.json` lists for the app | 401 | `unauthorised` |
| A signed request naming a sender the relay has no row for: forgotten, or never registered | 401 | `unknown_sender` |
| A signed request too far from now, its key revoked, or sent before | 401 | `stale`, `revoked`, `replayed` |
| v1, from the app's `v1Until` | 410 | `version_retired` |
| A sender naming an app other than its own | 403 | `app_mismatch` |
| The app has no APNs credentials on this relay and the call has an iOS item (and the same for FCM and Android). Refused before it is counted, and before the sender is proved | 422 | `app_has_no_apns`, `app_has_no_fcm` |
| A cap would be passed | 429 | `limited` |
| Registering through v1 for an app whose `senders` is not `open`, or through v2 for one that is | 403 | `registration_closed` |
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
| Notifications, per (sender, scope), when a scope is sent | 600, or a binding sender's `scope.push` in `bindingSenders` (`fltwrt-central`: 6,000) | today's per-fleet cap, so one tenant cannot spend another's. A binding sender's own, when `apps.json` gives it one, because the central coordinator sends each fleet behind it as a scope; never above the sender's own cap, which still holds across its scopes |
| Live Activity updates, per sender | 1,200, or the sender's `activity` in `bindingSenders` | today's |
| Live Activity updates, per (sender, scope) | 1,200, or a binding sender's `scope.activity` in `bindingSenders` (`fltwrt-central`: 12,000) | today's, and a binding sender's own as above |
| Every HTTPS sender of one app together, v1 and v2 | 12,000 notifications and 24,000 Live Activity updates | twenty senders' worth, so that many senders do not multiply the cap. Binding senders are not counted in it |
| Registrations begun, per invite | 3 | a coordinator needs one, or a few when its domain was not answering yet; anybody holding the public invite can spend this, and nothing else |
| Senders made, across everybody, counted when a registration finishes | 100 | today's |
| Nonces a v2 sender's signed requests use, per five minutes | 1,024 | more than the caps let a sender make |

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
The ceiling was there because registering was open, and stays: without it,
one actor holding many senders would hold many senders' caps.

## Fixtures

Recorded v1 requests and the relay's real answers, one per file, in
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
| `register.json`, `register-unknown-app.json` | registering, for an `open` app of the fixture's own registry, and for an app the relay does not have |
| `register-closed.json` | registering through v1 for an app whose `senders` is `invite` |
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

v2 has no recorded fixtures: a signed request is good once and for five
minutes, so a recording could not be replayed. Instead every v2 answer that
any test receives is validated against `contract/v2.json`
(`test/support/relay.mjs`, `call`), and the signing fixture above pins the
signed bytes.

## Versions

Versioned by path and by `info.version`. Additive changes are a minor version;
anything a working sender would be refused for is a new path version, served
beside the old one until no sender uses it. v2 is that for v1: a v1 sender
cannot sign. While this lives in Fleetwright, Fleetwright's own
tests read this file directly; a copy with its sha256 comes back when the
relay moves to its own repository.

## Not in the contract

`POST /v1/import`, the one-time import of Fleetwright's registrations, exists
only for an hour after the import run puts a `RELAY_IMPORT_KEY` secret on
the Worker, and answers only to it (README.md, "The import"). It is not part of v1 and goes when the key does.
