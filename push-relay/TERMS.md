# Terms

**The terms are not here.** They are
[`docs/relay-terms.md`](../docs/relay-terms.md) in Fleetwright, where this
relay lives for now. This page restates what this relay keeps to, and maps
each promise to the file here that keeps it and the test that fails when it
is broken.

**While it is in Fleetwright, which is public, the code that keeps these
promises can be read** by the people they are made to, as
`src/fleet/relay/relay.js` could. When it moves to a repository of its own,
which will be private, that stops being true, and the terms will say so,
dated, before it moves.

If anything below changes, it changes in `docs/relay-terms.md` **first**, with
the date, and here after.

## The promises, carried over unchanged

From `docs/relay-terms.md` as of Fleetwright `6be4fe98`:

1. **Nothing about any notification is written down.** No request body logging
   at any level, no payload in an error, no delivery history, no receipts, no
   analytics, no metrics keyed by device token.
2. **The device token is used and dropped.** It is not stored, so there is no
   table of which devices exist.
3. **Payloads are forwarded unread and unedited.** A sealed one is ciphertext
   the relay has no key for; an unsealed one is what Apple or Google would be
   sent anyway. A relay that edited a notification could change what somebody
   is agreeing to.
4. **The only state per sender is how it is proved and its counters**, and
   the day it was last used: from 2026-12-10, a v2 sender's **public key**, and
   for a v1 sender, until its app's `v1Until`, a hash of its secret. No
   person, no email, no account, no domain.
5. **A counter is a bucket that resets, never a log.** It is overwritten when
   its window turns.
6. **A sender over a cap is told** the cap and when it resets, and nobody else
   is refused for it.
7. **Not a coordinator.** It holds no sessions, no hosts, no credentials of
   anybody's but the apps' own push credentials.
8. **Apple and Google see the notification.** Nothing here changes that.

## What the move changes

These are the changes the contract for this move (Fleetwright's CONTRACT-T,
§8.6) requires `docs/relay-terms.md` to state, dated, before this relay is
deployed. Until Fleetwright's docs pull request for Round A has merged, this
list is ahead of the terms, and the terms win.

| Changes | Why |
|---|---|
| **Senders instead of fleets**, each bound to one app; **apps** are listed in a committed `apps.json` (public identifiers only) and their credentials are Worker secrets, put there only by the approved deploy | Multi-app. The credentials are not in the relay's storage at all |
| The promises **will no longer be checkable by reading code** once this moves to its own private repository; while it is in Fleetwright they are | See above |
| The relay sees a **`scope`** from a sender: from the central coordinator, a tenant id, not a name or address. It is used only as a counter key and lives at most an hour and a sweep | Per-tenant caps |
| Counters for a window that has passed are **deleted**, not only overwritten | A scope is the sender's word, so without this one sender could fill storage with invented scopes |
| A counter **per app**, of every HTTPS sender of it together | Registering is open, so the per-sender caps alone could be multiplied by registering many |
| `fleet.thetech.network/relay/v1/{push,activity}` is served until Fleetwright's retirement date, then gone; registrations' **hashes** are copied here once, so self-hosters keep their secret and change only the URL | Migration |
| A sender for app X naming app Y is refused here (`app_mismatch`), and by Apple for the topic | Multi-app: "a device token is not bound to a fleet" now holds across apps too |

## 2026-12-10: who may be a sender (contract v2)

These are what Fleetwright's CONTRACT-T §16.9 requires `docs/relay-terms.md`
to state, dated, before this relay deploys contract v2. They are opened in
the same round as that change, and until it merges this list is ahead of
the terms, and the terms win.

| Changes | Why |
|---|---|
| **A v2 sender is a public key.** Its row is `{ v: 2, app, key, made, used }`: nothing secret, nothing that names a person, a domain or an address | A sender proves itself by signing; a key the relay keeps cannot send |
| A sender exists only because **the relay's owner signed an invite** for its key. The invite, and for Fleetwright's app the **domain** it names, are visible in the **public** Actions run that minted it | Invites are minted in GitHub Actions, in a public repository |
| For an app whose senders prove a domain, the relay **fetches one URL on the sender's host, once, at registration**: `https://<domain>/.well-known/push-apn-relay/<challenge>`, after reading the name's addresses over DNS over HTTPS (Cloudflare's resolver). **Only pass or fail is kept**, and only as whether the sender was made; nothing of the answer is stored or logged | The domain check |
| New kept rows: `p:<challenge>` (a registration waiting for its proof: app, key, domain, the invite's nonce and expiry, and once it has finished the sender id it made, so a sender whose answer was lost can ask again), **10 minutes** from the challenge either way; `i:<nonce>` (an invite that has been used, so it is used once), **until the invite would have expired**, at most 30 days; `r:<sender>` (the nonces of a sender's signed requests and their times), **5 minutes**, overwritten; `stats` (how many v1 and v2 senders there are) and `v1used` (the last UTC day any v1 call was admitted), overwritten | Registration, replay protection, and the count by which v1 is retired. The domain is held in `p:` only, for those 10 minutes |
| v1 senders keep their secret's hash **until their app's `v1Until`** (Fleetwright: 2027-03-10), then the next hourly sweep **deletes them, hash and all** | v1 is retired |
| `GET /v2/status` publishes the number of senders of each version, the owner key's kid, and the last day v1 was used | So the owner can see when v1 can close. No sender id, key or domain |

## Where each promise is kept

| Promise | Kept by | Fails when broken |
|---|---|---|
| Nothing about a notification is kept; tokens are dropped (1, 2) | `src/state.js` keeps only `s:`, `n:`, `p:`, `i:`, `r:`, `stats`, `v1used` and `sweep` rows, and delivery happens outside it in `src/relay.js` | `test/retention.test.js`: "after a run, storage holds only senders, counters and the rows registration and signing need…" |
| No log line carries a request (1) | `quiet` in `src/relay.js`: a provider's name and HTTP status, or what was being done, and nothing else; the Worker's catch logs method and path | the same test, which captures every console line of a run that includes refusals and a dropped connection |
| Observability is off (1) | `wrangler.toml` `[observability] enabled = false` | `test/config.test.js`: "observability is off…" |
| No other place to keep anything (1, 7) | `wrangler.toml` has one Durable Object binding and no KV, R2, D1, queue, analytics, AI or vars | `test/config.test.js`: "the Worker has its one Durable Object and no other binding…" |
| Payloads forwarded unread and unedited (3) | `src/validate.js` measures but never reads `payload` and `message`; `src/apns.js` and `src/fcm.js` send them as given | `test/validation.test.js`: "the payload is never read…"; `test/delivery.test.js`: "APNs is sent … its payload as it was…", "FCM is sent the sender's message…" |
| A v2 sender is a public key, and nothing secret (4) | `enrol` in `src/state.js` | `test/retention.test.js` (a v2 row is exactly `v, app, key, made, used`) |
| A v1 secret kept only as a hash, and deleted at `v1Until` (4) | `register`, `proven` and `senderGone` in `src/state.js` | `test/auth.test.js`: "a sender is its secret…", "from the app's v1Until, v1 is answered 410 and the next sweep deletes v1 senders…" |
| A v1 sender row is app, hash, made, used (4) | `register`, `touch`, `importSenders` in `src/state.js` | `test/retention.test.js` (the row's keys); `test/worker.test.js` (an import carries hashes only) |
| The domain check keeps and logs nothing of the answer | `checkDomain` in `src/domain.js` returns pass or a reason | `test/domain.test.js`: "nothing the host answers is kept or logged…" |
| Registration and nonce rows do not outlive their use | the alarm's `sweepAll` in `src/state.js` | `test/retention.test.js`: "a used invite is kept until it would have expired, a registration for ten minutes, and a nonce for five…" |
| Forgotten after 180 days unused, whether or not anybody calls, and on request with every counter (4) | the object's hourly `alarm` (`sweepAll`), `sweepSenders` and `remove` in `src/state.js` | `test/retention.test.js`: "a sender unused for 180 days is forgotten by the object's own alarm…", "a sender that forgets itself takes every counter with it…" |
| Counters overwritten, then deleted (5) | `spend`, `sweepCounters` and the alarm in `src/state.js` | `test/caps.test.js` (the window turns); `test/retention.test.js`: "counters do not outlive their window…", "counters whose hour has passed are deleted by the alarm…" |
| Told the cap and when it resets; nobody else refused (6) | `answerVerdict` in `src/relay.js`; per-sender and per-scope keys in `admit` | `test/caps.test.js` |
| The topic is the app's, never the sender's | `src/apns.js` from `apps.json`; `apns-topic` refused in `src/validate.js` | `test/delivery.test.js`; `test/validation.test.js` |
| A sender is bound to one app | `admit` in `src/state.js`; `bindingSenders` in `src/relay.js` | `test/auth.test.js` |
| Credentials only on the Worker, put only by the deploy | Fleetwright's `.github/workflows/worker.yml`: the `deploy` job, from `main` only, in the `production` environment, only while `FLEETWRIGHT_PUSH_RELAY` is `1`, from stdin; the `push-relay` job that tests this holds no secret | `test/config.test.js` |

## What is not proven

- **Nothing here has delivered through Apple or Google.** Every test uses a
  stand-in for both. The first real notification is the owner's test after the
  first deploy (Fleetwright CONTRACT-T §14.10).
- **What the relay can originate** is unchanged by the move and bounded as
  `docs/relay-terms.md` says: it holds each app's credentials, so it can send
  any notification to any token it is shown, and the binding of a notification
  to its sender belongs on the phone. That gap is Fleetwright's `security.md`
  G15, and it is as open here as it was there.
