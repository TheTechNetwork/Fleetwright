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
4. **The only state per sender is a hash of its secret and its counters**, and
   the day it was last used. No person, no email, no account.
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

## Where each promise is kept

| Promise | Kept by | Fails when broken |
|---|---|---|
| Nothing about a notification is kept; tokens are dropped (1, 2) | `src/state.js` keeps only `s:`, `n:` and `sweep` rows, and delivery happens outside it in `src/relay.js` | `test/retention.test.js`: "after a run, storage holds senders, counters and the sweep row, and no log line names a token or a payload" |
| No log line carries a request (1) | `quiet` in `src/relay.js`: a provider's name and HTTP status, or what was being done, and nothing else; the Worker's catch logs method and path | the same test, which captures every console line of a run that includes refusals and a dropped connection |
| Observability is off (1) | `wrangler.toml` `[observability] enabled = false` | `test/config.test.js`: "observability is off…" |
| No other place to keep anything (1, 7) | `wrangler.toml` has one Durable Object binding and no KV, R2, D1, queue, analytics, AI or vars | `test/config.test.js`: "the Worker has its one Durable Object and no other binding…" |
| Payloads forwarded unread and unedited (3) | `src/validate.js` measures but never reads `payload` and `message`; `src/apns.js` and `src/fcm.js` send them as given | `test/validation.test.js`: "the payload is never read…"; `test/delivery.test.js`: "APNs is sent … its payload as it was…", "FCM is sent the sender's message…" |
| A secret kept only as a hash (4) | `register` and `proven` in `src/state.js` | `test/auth.test.js`: "a sender is its secret…" |
| A sender row is app, hash, made, used (4) | `register`, `touch`, `importSenders` in `src/state.js` | `test/retention.test.js` (the row's keys); `test/worker.test.js` (an import carries hashes only) |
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
