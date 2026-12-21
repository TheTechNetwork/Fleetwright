# Push notifications

design.md §3 lists three meanings of "wake". This is the third — *push when a
session needs you* — and it is the only one where the machine knows something
the person does not. The other two are things somebody already decided to do.

That is the whole argument for carrying an app rather than using a Shortcut: a
Shortcut cannot tell you a session has been sitting at a prompt since 3am.

## The path, end to end

```
session hits a prompt
   │
   ├─ sidecar SessionWatcher polls /api/state + /api/peek        src/fleet/host/watcher.js
   │     notices a TRANSITION, not a state
   ├─ sidecar sends {kind:"event", event:"session.awaiting-input"}
   │     over the same websocket it already holds open
   ├─ coordinator records it and fans out to registered devices  src/fleet/coordinator/core.js
   ├─ seals it to each phone's key, builds what Apple and Google  src/fleet/push.js
   │     are sent, and hands it to push-apn-relay
   └─ push-apn-relay → APNs or FCM → the phone                    push.consultinc.group
```

Every step is built and tested, and the app end is wired on both platforms —
what is *proven* about delivery lives in
[`app-parity.md`'s table](./app-parity.md#what-is-actually-proven-about-the-apps)
and nowhere else, including here.

## What gets a notification, and what does not

| event | notifies | why |
|---|---|---|
| `session.awaiting-input` | ✅ | the whole reason for this. When no matcher could read the dialog and the decision model read the pane as waiting, the text is *is waiting for you; the fleet could not read what it is asking, open it to see*, with no prompt and so no buttons ([`decide.md`](decide.md)) |
| `session.error` | ✅ | it stopped and it was not supposed to |
| `session.ended` | ✅ | the work finished |
| `session.rc-online` | ✅ | it is now drivable from the phone that just buzzed |
| `session.ready` | ✅ for a job handed over (a session started from a profile), and for any session on a temporary machine; ❌ otherwise | back at its own prompt after working. For a profile it is the "done" both beta testers asked for; on a temporary machine it is a bill still running, and the text says so. A turn in a conversation somebody is driving by hand is recorded on the ring and not pushed, because a buzz per turn is how the one that matters gets switched off |
| `session.started` | ❌ | you started it |
| `engine.signin` | ✅ to the custodians of the member it is about, on their own phones; ❌ for a cancel | a box says an engine sign-in on it ended: approved, ran out, failed, lost to a restart, signed out, or found by a session to work no longer ([`engines.md`](engines.md), "Signing in on the machine"). The title is *Debbie’s Codex sign-in*, the body one sentence the coordinator writes, naming the member, the engine and the machine. `data` carries `event`, `hostId`, `member`, `engine` and `state`. Never the page or the code, which no event carries. Not written to the ring. A cancel buzzes nobody: whoever cancelled is looking at it |

**Transitions, never states.** A session parked at a prompt for an hour is one
notification, not 180. A phone that cries wolf gets its notifications turned
off, which costs you the one that mattered.

A message sent to a session (`send`, protocol 34) notifies in one case: it
was dropped. `session.message-dropped` goes to the phones of the person who
sent it, and of the session's person when that is somebody else (whoever
started it, for a session that runs as a member). Not to every admin, and
not to a phone registered with the admin token: the words were the
sender's, not the fleet's. Who sent it is the machine's word (the event's
`by`), so the coordinator believes it only for somebody it would have let
send to that session; a machine that names anybody else puts nothing on
their phone, and an event about a session the machine does not hold buzzes
nobody (`#toldOfDrop`, `core.js`). The body says why: the session was
stopped, it ended, its machine restarted, the message waited a day, a
question came up as it went in or its words never showed in the prompt, or
the session was handed to another of its engines that would not have read
it as the words sent. Where its words went in, never showed and could not
be cleared from the prompt again, it says the message was not sent and may
still be there, and to look before pressing Enter. A message that was typed
or is waiting notifies nobody; those are in the session's events. The
notification names the session and never the words.

### The two buttons on an `awaiting-input`

A session asking one of the three questions `src/fleet/host/prompt.js`
recognises arrives with the answers on it, and pressing one answers without the
app coming forward.

**The words are the fleet's, not the CLI's.** An iOS action title is fixed when
the app registers its categories, not when a notification arrives, so the
buttons cannot say what the dialog says. `ANSWER_TITLES` in `prompt.js` is where
they are written — beside the questions the fleet already writes, for the same
reason — and `test/notification-answers.test.js` fails the day the Swift, the
Kotlin and that table stop agreeing.

**The digit is the pane's.** `1. Yes` and `3. No, and tell Claude…` is today's
permission dialog, and a CLI release that inserts an option renumbers it. So the
apps hold only the words; `answerActions()` resolves each to a live option index
on the box, and `answers` carries the pairing as `a:1,b:3`.

Which is also why it survives `FLEETWRIGHT_PROMPT_TEXT=0`: the labels are
matched on the host and never travel. A fleet careful enough to have turned the
quoting off still gets notifications it can answer.

**An answer expires with the notification.** `sentAt` has been sealed into every
envelope since #351 and nothing read it until now — harmless while a tap only
navigated, because the session list is refreshed from the coordinator. A button
is not harmless. Past `PUSH_TTL_S`, the same hour a provider would have stopped
delivering it, a press opens the session with a notice rather than answering.
The host's `promptId` check is still the real guard; this is the half that can
happen before the network, so somebody gets a sentence instead of silence.

**Android trades its tray delivery for the buttons.** A `notification` block is
drawn by the system before the app is consulted, which is why it is the default
here — it arrives even for a force-stopped app — and it cannot carry actions. So
an answerable notification is sent data-only and the app builds it, paying what
the encrypted path already pays: nothing for a force-stopped app, and Doze may
delay it. Everything with nothing to answer keeps the tray.

**A notification the app has work behind wakes it.** A pool's own machine
asking to join is let in by the phone that made it, from the push
(`docs/hypervisors.md`, "It asks to join"). The coordinator sends it with
`wake`, which on iOS becomes `content-available: 1` alongside the alert, never
instead of it, so a phone iOS does not wake still shows the ask; and
`drawnByApp`, so Android gets it as data, which runs the app. Both carry the
category `fleet.holder.join`, whose one button, Let it in, opens Machines for a
phone that could not settle it by itself. All three become Apple's and
Google's own fields on the coordinator, before anything is handed to
push-apn-relay, which forwards them without knowing what they are.

**The category is the one field in the clear.** iOS reads it to decide which
buttons to draw, which happens before anything could be decrypted. It names the
*kind* of question and never the question, and `apns-collapse-id` has carried the
session *name* in the clear for longer, so it discloses strictly less than the
same request already did.

The first poll after a sidecar starts is deliberately **quiet**: on a restart
every session looks new, and announcing all of them would be a notification
storm every time the service restarts.

## Registering a phone

```
POST /api/devices   {"platform":"android|ios","token":"…"}
DELETE /api/devices {"token":"…"}
```

Keyed by the push token rather than by a device id the coordinator mints,
because the token *is* the delivery target — and a reinstall hands back a new
one, which should not accumulate as a second registration that fails forever.

Tokens the provider reports as dead (`404`, `UNREGISTERED`) are dropped rather
than retried on every event.

**A phone that changes its address does not become two phones.** The map is
keyed by the address, so a changed address leaves the old row behind — and that
row is not obviously dead, because FCM keeps accepting a superseded registration
token for a while. Two live rows for one phone is every notification delivered
twice, which nobody reads as stale state. So a registration carrying a
`clientId` — the credential issued to that phone — drops the other rows holding
the same one. Without a `clientId` nothing is dropped: an unauthenticated
registration cannot tell *the same phone with a new address* from *a different
phone*, and guessing deletes somebody else's.

**A token belongs to the credential that registered it.** A member who learned
another phone's token used to be able to re-register it under their own
credential — the victim's row replaced, revoking the victim no longer removing
it, revoking the attacker silently killing the victim's push (#351). That is
refused now, 403 `not_yours`. The admin token, removed on 10 December 2026,
could re-register anything, and the row kept the credential it had, so it
stayed revocable. Registering,
unregistering and the test notification all ask the same ownership rule, so a
member reaches only their own phones. A row with no credential is the admin's:
the admin token made it, before it was removed, and a member cannot claim it
any more than remove it.
An admin's own credential may claim one of those, but not a member's phone,
because re-keying it would send that phone every session in the fleet. A row
old enough to name nobody is refused to the member whose phone it is, and an
admin removes it once; nothing can tell it apart from the operator's own.

**A token has one spelling.** Ownership is decided on the row's key, so two
spellings of one address would be two rows with two owners. An iOS token is
accepted only as hex (stored lower case) and an Android one only in FCM's
base64url-and-colon alphabet. Before that, `zz/../<token>` and `<token>#zz` were
new rows that the APNs sender's URL turned back into a colleague's phone. The
sender also encodes the token as one path segment, which covers a row stored
before the check.

## Android: the token is becoming an installation ID

firebase-messaging **25.1.0** (16 June 2026) deprecated `getToken`,
`deleteToken` and `onNewToken` together. FCM is moving from a per-app
registration token to the **Firebase installation ID**, which is a handle on the
install across the whole Firebase stack rather than a channel for one product.

The app moved with it:

| was | is |
|---|---|
| `FirebaseMessaging.getInstance().token` | `FirebaseInstallations.getInstance().id` |
| `FirebaseMessagingService.onNewToken` | `FirebaseMessagingService.onRegistered` |

`onRegistered` is also the better callback: it fires on routine syncs at app
startup as well as on change, so a registration that quietly lapsed repairs
itself instead of waiting for a rotation that may never come.

### And `getInstance()` is a throw when there is no Firebase

`FirebaseInstallations.getInstance()` reaches for the default `FirebaseApp` and
raises `IllegalStateException: Default FirebaseApp is not initialized in this
process` when there is not one. It arrived as a fatal from a Play install on
`0.2.3+441`, and it arrived at the end of onboarding: `registerForPush` runs
from `onCreate`, where an unconfigured app returns before touching Firebase, and
again from `onSignedIn` — so the first launch survives, the settings get filled
in, and the app dies on the last tap of its own setup.

**A build with no default app is a build this repository ships on purpose.**
`app/build.gradle.kts` applies the Google Services plugin only
`if (file("google-services.json").exists())`, so that a fork or a self-hoster
can build at all; the comment there promises that "push simply does nothing for
them", and that was the intent rather than the behaviour. The other way to get
there is the `FirebaseInitProvider` that normally does this having run and found
nothing to read.

`MainActivity.registerForPush` now calls `FirebaseApp.initializeApp` and checks
the result, which answers both: it is idempotent and hands back the app the
provider already made, it makes one when the provider did not, and it returns
**null** rather than throwing when there is no configuration to read. Push is
off in that last case and the app is not — and "Send a test notification" in the
settings is still where somebody finds out, which is the answer that screen
already had for a registration that never arrived.

**And the crash moves once a phone is configured.** The reported event is the
`onSignedIn` one — the breadcrumbs are created, started, foreground, resumed and
then a battery event, so that activity finished `onCreate` and sat there for a
while first. But `registerForPush` is called from `onCreate` too, and the guard
in front of it is `settings.configured`, which is now true. So the second launch
crashes before the first frame, and every launch after that. One tap turned the
app into one that does not open: worse than the fatal it starts as, and the
reason this is a guard rather than a note in a backlog.

### Why the resource can be missing, which is the other half

`FirebaseOptions.fromResource` reads `google_app_id` through
`Resources.getIdentifier`, and `isShrinkResources = true` removes any resource
nothing references statically. That is the identical shape that stripped
`default_web_client_id` out of a shipped beta and reached people, and
`app/build.gradle.kts` documents it.

`google_app_id` survived that round, and the same file records measuring it
present in `resources.arsc`. The reason it survived is that the string
`"google_app_id"` appears as a literal in the Firebase SDK's own dex, which the
shrinker reads and treats as a reference — **a heuristic about somebody else's
code holding a literal we do not control.** One R8 release or one SDK refactor
and it is false, the build is still green, and push stops working with no
message anywhere.

`app/src/main/res/raw/keep.xml` names those resources, so the decision is ours
rather than inferred. It costs a few hundred bytes and removes a silent failure
mode. `default_web_client_id` is deliberately not in it: that one is compiled
into `BuildConfig` now, and keeping the resource would resurrect a lookup
nothing makes.

### What the configuration cache does and does not explain

`org.gradle.configuration-cache=true`, and the plugin is applied by a
conditional `apply(plugin = …)` guarded by `file("google-services.json")
.exists()` — a file-system check during configuration. Worth raising, and it
does not explain a Play build:

- **CI never reuses a configuration cache.** `gradle/actions/setup-gradle` only
  stores configuration-cache data when it is given a `cache-encryption-key`, and
  `android.yml` passes the action no inputs at all. Every release build
  configures from scratch, so there is no earlier phase for it to reuse.
- **And the checkout always has the file**, because it is committed. The state
  the guard skips on has never existed on a runner.
- Gradle also tracks file-system entry checks made during configuration as
  build-configuration inputs, so the entry is invalidated when such a file
  appears or disappears. That is a local-development property rather than
  something CI depends on, and it is worth knowing before anyone relies on it.

**Settling which of these actually shipped means looking in the bundle Play
served** — `aapt2 dump resources` on the base APK of `0.2.3+441`, for
`string/google_app_id` and whether it has a value. That artifact is not in this
repository, and neither the guard nor the keep file needs the answer: one stops
the crash, the other stops the resource from depending on a heuristic.

**The coordinator did not change, and that is not luck.** The FCM v1 `token`
field is documented as *"Deprecated: Use `fid` instead … During the transition
period, this field also accepts a Firebase Installation ID (FID)."* So a phone
that upgrades starts posting a FID into the same field, old registrations keep
working, and there is no flag day. Renaming the protocol parameter to `fid`
would have been one: an old client sending `token` fails **after** the version
handshake agreed, which is the worst-shaped failure this protocol has. The name
outlives its literal meaning on purpose.

Moving the sender to the `fid` field is a later, separate change, and it can
only happen once nothing is registered under an old-style token.

## Through push-apn-relay

**This is the move decided on 10 December 2026, and it finishes when the
owner switches it on** ("The order of the move", below). push-apn-relay
itself has been deployed, and answering at `https://push.consultinc.group`,
since 10 December 2026, and its v1 registration was closed the same day
(#2005). Until the owner's last steps, a fleet registered on our
coordinator's address sends as it did before, and the old relay there is
still its push relay. Once it is done, our coordinator holds no APNs key
and no Firebase account of its own for sending, after a week's overlap. Both
are held by **push-apn-relay**, at `https://push.consultinc.group`: a relay that
delivers notifications for any app registered with it, ours first, with that
app's credentials, and keeps nothing about them. **It lives in this
repository for now**, in [`push-relay/`](../push-relay/README.md),
self-contained, with its own package, tests and contract, and is deployed by
this repository's CI with the APNs key and Firebase account it already holds,
so the move needed no new key (decided 10 December 2026). It moves to a
repository of its own later, and the move is a copy. It relays FCM as well as APNs,
whatever the name says. What it is told and keeps is
[`relay-terms.md`](./relay-terms.md), which stays here, public.

**Everything that is Fleetwright's stays here.** What a notification says,
which category and buttons it has, `drawnByApp`, `wake`, the hour it lives and
the session it collapses into are made into Apple's headers and payload and
Google's message on the coordinator, by the same functions that send with
credentials of its own (`apnsAlert`, `apnsActivity` and `fcmMessage` in
`src/fleet/push.js`), and sealed to the phone's key first (`envelopeFor`). The
relay adds the device token, the APNs topic from its own record of the app and
its credentials, and reads nothing else. A Live Activity is not sealed, as
before ("Live Activities", below).

**Two doors, one request.** The body is the same either way, `{ app, items }`,
one item a device, each the provider's payload and nothing more
(`push-relay/contract/v2.json`, and `v1.json` before it):

| Who | How | Who it is to the relay |
|---|---|---|
| Our coordinator | a service binding, `PUSH`, to push-apn-relay's `Sender` entrypoint (`wrangler.production.toml`); both Workers are in one Cloudflare account | `fltwrt-central`, named in the binding's props, which only somebody who can deploy our coordinator can set. No secret, no invite and no signature. Its caps are the relay's `apps.json`'s: 20,000 notifications and 40,000 Live Activity updates an hour in all, and 6,000 and 12,000 an hour for each fleet it names as a `scope` |
| Every other coordinator | HTTPS, `POST https://push.consultinc.group/v2/push` | a sender the relay's owner invited: the coordinator's own public key, and `Authorization: Signed <sender>.<ts>.<nonce>.<signature>` on every request ("Your own coordinator: an invite for its key", below). A v1 sender, by `Authorization: Bearer <sender>.<secret>` on `/v1/push`, until 10 March 2027 |

**Which one a coordinator uses**, in `pusherFromEnv`, and nothing sends at all
until `FLEETWRIGHT_PUSH` is set:

1. the `PUSH` binding, when the Worker has one;
2. credentials of its own, `FLEETWRIGHT_APNS_*` and
   `FLEETWRIGHT_FCM_SERVICE_ACCOUNT` (the sections below), for a fork with
   apps of its own, and for ours as the way back;
3. push-apn-relay over HTTPS: signed, once the coordinator has registered
   with the invite in `FLEETWRIGHT_PUSH_RELAY_INVITE`; until then a v1
   sender's `FLEETWRIGHT_PUSH_RELAY_SENDER` and `_SECRET`, up to 10 March
   2027; and the log when it has neither.

**What the relay refuses is not lost while there is another way.** For a
week after the move our coordinator is deployed with the binding and its own
credentials both, and sends through the binding. Anything the relay refuses
for a reason other than its cap (unauthorised, no APNs key for the app, a
failure, a relay that cannot be reached) is sent with the coordinator's own
credentials instead, and the log says so. Over its cap is waited out. With no
credentials of its own left, a refusal is said in the log with its code, and
a test notification from a phone says the relay refused it and why rather
than that nothing is configured.

**Pages, and a phone the relay would refuse.** The relay takes at most 100
notifications, or 64 KiB, in a request and refuses a larger one whole, and a
fleet holds up to 150 phones, so the coordinator sends in pages. One item the
relay would refuse would refuse its whole page, so a phone whose token is
over the relay's 400 characters, or whose payload is over Apple's 4,096
bytes, is left out and said in the log, without its token, and the rest go.
A fleet stores no token over 400 characters in the first place.

**The way back is one block.** Deleting the lines between the `push-apn-relay binding` markers in
`wrangler.production.toml` and deploying sends with its own credentials again.
The deploy does the same by itself when push-apn-relay is not in the account,
because a service binding to a Worker that does not exist fails the whole
deploy: it asks Cloudflare first, and deploys without the binding, with a
warning, when the answer is no or it cannot tell. After the week the owner
deletes the coordinator's push credentials ([`ci.md`](./ci.md)), and step 2 is
empty for ours.

**The order of the move**, each step the owner's:

1. push-apn-relay is deployed: the owner sets the repository variable
   `FLEETWRIGHT_PUSH_RELAY=1`, and the next deploy from `main` deploys it
   before the coordinator, with the credentials this repository already has.
   If that step fails (most often a token that cannot make the
   `push.consultinc.group` Custom Domain), it says so in a warning and the
   run's summary and the rest of the deploy goes on without it.
2. This repository's coordinator and sign-in relay are deployed. The
   coordinator binds to push-apn-relay only when it is in the account and
   answers its contract at `push.consultinc.group`, and otherwise goes out
   without the binding and sends with its own credentials; the old relay keeps delivering
   `/relay/v1/push` exactly as before, because `FLEETWRIGHT_RELAY_FORWARD_PUSH`
   is not set, and offers the export for an hour once the owner opens it.
3. The import copies each fleet's id, its secret's hash and two dates to
   push-apn-relay: the owner runs the Worker workflow by hand with
   **push_relay_import** ticked, which runs only while both
   `FLEETWRIGHT_RELAY` and `FLEETWRIGHT_PUSH_RELAY` are set and refuses
   unless both Workers are already deployed. It opens both ends with a key
   made for that run, runs `scripts/relay-import.mjs`, and closes them again.
   A dispatched run can be replaced in the queue by a newer push to `main`;
   if it shows as cancelled, dispatch it again.
4. The import again, just before the next step, which copies any fleet
   registered since the first run and leaves the rest as they are.
5. The owner sets the repository variable `FLEETWRIGHT_RELAY_FORWARD_PUSH=1`
   and deploys: from then on the old relay hands push on to push-apn-relay and
   registers no fleet for push alone.

Until step 5 nothing about push changes for a fleet registered on the old
address, and a coordinator with only the old names keeps speaking the old
relay's own words in both states, so it is never refused for a registration
that has not been copied yet.

**A self-hosted coordinator registered before 10 December 2026 keeps its old
settings until push-apn-relay is live and its registration has been
copied**: until the owner's announcement that the move is done, or until
`https://push.consultinc.group/v1/contract.json` answers and the import has
run. Pointed at the new address before the import, a fleet registered on the
old one is refused there (401), with nothing to fall back to. Its
`FLEETWRIGHT_RELAY_FLEET` and `_SECRET` are copied to push-apn-relay as a v1
sender with the same secret's hash by the import above, and are read for
push when the new names are not set. Once the import has run, it sets one
line and keeps the rest:

```sh
FLEETWRIGHT_PUSH_RELAY_URL=https://push.consultinc.group
```

Not `FLEETWRIGHT_RELAY_URL`, which is the sign-in relay's address as well. The
sender and its secret are read as a pair: the new names when either is set,
the old ones otherwise, and half a new pair, or a `FLEETWRIGHT_PUSH_RELAY_URL`
that is not an https origin, is said in the log and sends nowhere. One that
changes nothing keeps working until the old address is retired: its
notifications go to `<FLEETWRIGHT_RELAY_URL>/relay/v1/push` as before, in the
old relay's own words, and the old relay delivers them itself until step 5 and
hands them on to push-apn-relay after it, Authorization and all, rather than
redirecting, because a redirect would drop it. What it hands on is translated
into the contract's request by the same functions, so its phones get the same
notification, and a refusal comes back with the relay's words in `text`, where
a coordinator from before Round A reads them.

**All of that is v1, and v1 ends on 10 March 2027**, the `v1Until` of
Fleetwright's app in push-apn-relay's `apps.json`. From that day the relay
answers a v1 sender `410 version_retired`, the old address passes the same
answer on, and the relay's next hourly sweep deletes every v1 sender, its
secret's hash included. No new v1 sender can be made in the meantime:
`POST /v1/senders` has answered `403 registration_closed` for Fleetwright's
app since 10 December 2026. A coordinator that is to send after 10 March 2027
needs an invite, as a new one does ("Your own coordinator: an invite for its
key", below), and moves over by itself once the invite is set.

**One contract, checked from both ends.** push-apn-relay publishes its
contract, `push-relay/contract/v2.json` and `v1.json` before it, and this side
imports nothing of the relay's code, so the move to its own repository stays a
copy.
`test/push-relay-contract.test.js`
builds every request this repository can send (an iPhone with and without a
key, a category, a wake, both kinds of Live Activity update, an Android phone
with and without a key, setup progress, both kinds at once, through the
binding and over HTTPS, and what the old relay hands on), checks each against
the contract, and compares them with `test/fixtures/push-apn-relay/v1/` and
`v2/`, where `signing.json` holds the exact strings a v2 sender signs. It
fails when they differ from what is committed, and touches nothing; a
deliberate change runs it with `UPDATE_FIXTURES=1`, which writes them, and the
diff is read and committed. push-apn-relay's own fixture check
(`npm run fixtures` in `push-relay/`, which `verify.sh` and CI run) requires
each of those files to pass the contract and the relay's own validator, so a
change on either side that breaks the other fails in the same run. When the
relay moves out, it reads them from this public repository instead, and a
copy of its contract comes back here with its checksum. A breaking change is a new
version served beside the old one: signing was the first, `/v2/` beside `/v1/`
until 10 March 2027.

**What the relay answers** is `{ ok, sent, dead }`, the tokens a provider says
are gone for good coming back to be forgotten as before; or, over a cap,
`429` with the cap and when it resets, which the coordinator says in its log;
or a refusal with a code and a sentence, said the same way.

### Your own coordinator: an invite for its key

Since push-apn-relay's contract v2, a coordinator that is not ours is a
sender only because the relay's owner invited it. The coordinator makes a
P-256 key pair and keeps it; the owner signs an invite for that key and the
coordinator's host; and every request after that is signed with the key.
There is no secret to copy and nothing to register by hand.
[`push-relay/CONTRACT.md`](../push-relay/CONTRACT.md) is the relay's side of
it.

**It works once push-apn-relay's v2 is deployed with an owner key.**
`curl https://push.consultinc.group/v2/status` shows that key's kid under
`invites`. While `invites` is null, every registration is refused with
`invites_not_configured`, and there is nothing to do on your side. The
answer can be up to a minute old: the relay serves it from its cache for 60
seconds.

1. **Deploy with `FLEETWRIGHT_PUSH=1`** and no APNs or Firebase credentials
   of your own. On its first start the coordinator makes its relay key and
   keeps it in its Durable Object, in one row, `pushRelay`. Nothing that
   answers a request returns the private half. Until it is registered, every
   start logs once, at info:

   ```
   push: this coordinator's relay key is <key>. Ask the relay's owner for an invite for it and for <host>, then set FLEETWRIGHT_PUSH_RELAY_INVITE (docs/push.md).
   ```

   The host is the one in `FLEETWRIGHT_PUBLIC_ORIGIN`; without it the line
   says "this coordinator's host". The same key is public at
   `https://<host>/.well-known/push-apn-relay`, which anybody can read with no
   credential:

   ```json
   {"app":"fleetwright","key":"<87 characters>","kid":"<16 hex characters>","v":1}
   ```

2. **Send the relay's owner the host and the key.** Both are public.
   `node scripts/relay-register.mjs` prints these steps too; its push half
   registers nothing.
3. **The owner mints an invite** in this repository's GitHub Actions ("Mint
   relay invite", [`ci.md`](./ci.md)) and sends back one line that starts
   `invite1.`. It registers that key at that host once, within 7 days unless
   the owner chose another number, 30 at most. It is not a secret: it names
   your public key, and using it takes a signature only your coordinator's
   private key can make.
4. **Set `FLEETWRIGHT_PUSH_RELAY_INVITE`** to that line and deploy. A `[vars]`
   entry and `npx wrangler secret put` both work; use one, not both, since
   Cloudflare keeps the two in one namespace. Nothing else changes.
   `FLEETWRIGHT_PUSH_RELAY_URL` defaults to `https://push.consultinc.group`
   and is only for another relay.
5. **The coordinator registers by itself**, and never holds a notification
   up. It tries a new invite at once, from the next notification, test
   notification or alarm. After a refusal it waits ten minutes, then twenty,
   then forty, and then an hour at most between tries. The wait is kept in
   its Durable Object, so a restart does not cut it short, but a test
   notification from a phone may skip it, once a minute at most. In the
   middle of a registration, the relay fetches
   `https://<host>/.well-known/push-apn-relay/<challenge>` once, and the
   coordinator answers it. That URL has to reach the coordinator at the root
   of the host the invite names, over HTTPS with a publicly valid
   certificate, and **with no redirect**: the relay follows none. Every
   address the name resolves to has to be public: an IPv4 address that is
   not private, shared, documentation or otherwise reserved, or an IPv6
   address in global unicast (`2000::/3`, less its reserved parts), and an
   IPv6 address that carries an IPv4 one is judged as that IPv4 address. If
   the relay's answer to the last step is lost, the coordinator asks again
   with the same challenge, and the relay answers with the same sender. When
   it is done, the log says
   `push: registered with push-apn-relay as sender <id>, for <host>`, and
   every request from then on is signed.

**Before you ask, know what becomes public.** The owner mints in this public
repository, so the run's inputs and its summary show your host, your public
key and the invite. Anybody reading the repository's Actions runs can see
that whoever runs that host asked to use the relay. The relay itself keeps the
key and not the host ([`relay-terms.md`](./relay-terms.md)). If that is not
acceptable, the other way is the one `relay-terms.md` starts from: apps of
your own, with credentials of your own.

**What a test notification says.** A test from a phone tries the
registration first, and the answer to it carries
`pushRelay: { registered, lastError }`, where `lastError` is the last refusal,
`{ code, reason?, text, at }`, or null. The apps show the test's own result
and not this field; the log says the same at warn whenever it changes,
`push: not registered with push-apn-relay (<code>): <text>`, with the reason
after the code when there is one.

| `code` | What it means, and what to do |
|---|---|
| `invite_wrong_key` | The invite is for another key. Ask for one for the key the page shows. The coordinator finds this itself, before it asks the relay |
| `invite_wrong_domain` | The invite names another host. With `FLEETWRIGHT_PUBLIC_ORIGIN` set, the coordinator finds this itself |
| `invite_unreadable` | `FLEETWRIGHT_PUSH_RELAY_INVITE` is not the `invite1.…` line as the owner sent it |
| `invite_expired`, `invite_used`, `invite_invalid` | Ask for a new invite. `invite_expired` can also come at the last step, when the invite ran out after the registration began. `invite_invalid` is expected for one minted before the owner changed their key |
| `domain_check_failed` | `reason` says which part failed: `redirect`, `status`, `timeout`, `tls` (no connection could be made), `private_address`, `unresolvable`, `too_large`, or `mismatch` (the page was not the expected document, or broke off part-way). Fix the route. A failed check does not use the invite up, and the coordinator tries again by itself |
| `limited` | Too many tries: one invite may begin 3 registrations an hour, and the relay makes at most 100 senders an hour across everybody. The coordinator waits and tries again by itself |
| `invites_not_configured` | The relay has no owner key yet. Nothing to do on your side |

A refusal the same invite would meet again, here or at the relay, is said
once and not tried again until `FLEETWRIGHT_PUSH_RELAY_INVITE` changes. The
one exception is `invite_wrong_domain` found by the coordinator itself: that
is held against the host as well, so correcting `FLEETWRIGHT_PUBLIC_ORIGIN`
tries the same invite again.

**What starts over.** The relay forgets a sender unused for 180 days, or one
that has been deleted. The next signed request is then answered `401
unknown_sender`, and the coordinator clears its sender, keeps its key, and
logs a request for a new invite for the same key. A plain `401 unauthorised`
clears nothing: anybody can provoke it by sending your sender's id with a
signature that is not yours, so the coordinator keeps its sender and logs a
warning. If the owner revokes the key, the answer is `401 revoked`, and that
needs a new key: set `FLEETWRIGHT_PUSH_RELAY_RESET` to any value it has not had
before (the log suggests `1`, which serves the first time; today's date
serves every time) and deploy. The coordinator asks the relay
to forget its sender, makes a new key, and you start again from step 2. The
value is read once, so leaving it set makes no more keys, and a later reset
takes a different value. A key you think has leaked is reset the same way.

**A coordinator with a v1 sender keeps it while it waits.** With
`FLEETWRIGHT_PUSH_RELAY_SENDER` and `_SECRET` set, or the old
`FLEETWRIGHT_RELAY_FLEET` and `_SECRET` the import carried over, notifications
go on v1 until the invite has registered, up to 10 March 2027, so none is lost
in between. Once it registers, the coordinator sends signed from the next
notification and asks the relay, once, to forget the v1 sender, which lowers
the count the owner closes v1 by. The log then says
`FLEETWRIGHT_PUSH_RELAY_SENDER and _SECRET can be deleted`. On the old names,
keep `FLEETWRIGHT_RELAY_FLEET` and `_SECRET` if the sign-in relay uses them:
they are its registration too.

## iOS: APNs, directly

The iOS app registers with APNs and posts the raw device token. That is not an
FCM registration token and never becomes one, so for a while every iOS device
was registered against a service that could not reach it.

`apnsPusher` talks to Apple directly, and `pusherFromEnv` routes by platform:
iOS to APNs, everything else to FCM. Three variables:

```sh
FLEETWRIGHT_APNS_KEY_ID=QK4U44N7R9     # the key's id
FLEETWRIGHT_APNS_TEAM_ID=…             # the same team id the iOS build signs with
FLEETWRIGHT_APNS_KEY="$(cat AuthKey_QK4U44N7R9.p8)"
```

On Cloudflare all three are GitHub secrets, synced to the Worker on deploy:

| | source |
|---|---|
| `FLEETWRIGHT_APNS_KEY` | the `.p8` |
| `FLEETWRIGHT_APNS_KEY_ID` | which key that is |
| `FLEETWRIGHT_APNS_TEAM_ID` | reused from `APPLE_TEAM_ID`, the same team the iOS build signs with |

The key id and team id are identifiers rather than credentials, and the key id
was briefly a `[vars]` entry for exactly that reason. **A name cannot be both.**
Cloudflare keeps vars and secrets in one namespace, so a deploy carrying a var
clobbers the secret of the same name — which would have replaced the key id
with itself and worked, right up until somebody rotated one and not the other.

The key comes from the Apple Developer portal → **Keys** → **+** → tick **Apple
Push Notifications service**. It is *not* the App Store Connect API key used for
TestFlight — different key, different page, downloadable once, and good for
every app on the team.

`FLEETWRIGHT_APNS_BUNDLE_ID` defaults to `network.thetech.fleetwright`, and
`FLEETWRIGHT_APNS_SANDBOX=1` switches to the sandbox host for a build run from
Xcode. TestFlight and App Store builds use production, which is the default,
because defaulting the other way makes the common case the one that fails
silently.

### Why not the Firebase SDK

That is Google's recommendation and a reasonable choice. It also means a
dependency in an app that has none, a plist checked in or fetched at build
time, and a second vendor sitting between a session needing a person and the
person. The direct path needs no app change at all — the hex encoding in
`Fleet.swift` was already exactly right for it.

### HTTP/2

APNs requires it. A Worker's `fetch` negotiates HTTP/2; Node's does not. Rather
than add undici, the transport is injected: `test/helpers/apns-node.js` (a Node-only sender the Worker never ran, kept beside the Node coordinator it served) uses
`node:http2`, which is already in the runtime, and the Worker keeps the default
`fetch`. That is also why the import lives outside `push.js` — `node:http2` does
not exist in a Worker and importing it would break the bundle.

### If a token still fails

An `INVALID_ARGUMENT` from FCM keeps the registration and logs why rather than
deleting it — see below. From APNs, a `410` or `BadDeviceToken` does mean the
registration is gone for good, and it is pruned.

## Configuring the sender

This is the coordinator's own credentials: step 2 above, for a fork with apps
of its own and for ours until the week after the move is over. Through
push-apn-relay a coordinator sets one value, `FLEETWRIGHT_PUSH_RELAY_INVITE`
("Your own coordinator: an invite for its key", above).

Two things, not one. **`FLEETWRIGHT_PUSH` is the switch** — until it is set to
`1`/`true`/`yes`/`on`, nothing is sent at all and the coordinator logs that it
is disabled, whatever credentials exist (see
[`push-encryption.md`](./push-encryption.md) for why the switch is separate).
Then the credential: an environment variable holding the Firebase
service-account JSON — as JSON, or base64-encoded. Both are accepted; which one
you want depends on where it is going.

The coordinator is a Worker, and wrangler reads the file from stdin — either
form, JSON or base64:

```sh
cd worker && npx wrangler secret put FLEETWRIGHT_FCM_SERVICE_ACCOUNT < service-account.json
```

(The installer used to ask for the path to this file and base64 it into a
coordinator env file on the box, because a systemd EnvironmentFile mangles the
JSON — see below. No box runs a coordinator any more, so it no longer asks;
the base64 note stays because the sender still accepts both forms.)

### Why base64 on a box

Because systemd's `EnvironmentFile=` cannot carry that JSON, in two separate
ways:

1. **It has no multi-line values,** and Google hands you the file
   pretty-printed across a dozen lines.
2. **It expands C escapes inside double-quoted values.** So even flattened onto
   one line, the `\n` sequences in `private_key` arrive as *real* newlines — and
   a raw newline inside a JSON string is a parse error, not a quirk.

The second is the nasty one, because the result is a coordinator that starts
cleanly and simply never sends a notification. Base64 has no character that
either systemd or a shell will touch.

Raw JSON keeps working everywhere it already did — a secret already set on
Cloudflare does not need re-entering.

Get it from Firebase console → Project settings → Service accounts → Generate
new private key. Only `project_id`, `client_email` and `private_key` are used.

**Without it, push logs instead of sending, and says so.** That is deliberate: a
fleet with no push credentials should still run, still record events, and still
tell you what it *would* have sent. Silently doing nothing is how you find out
on the day it matters that push was never wired up.

A malformed service account also falls back to logging rather than throwing. A
coordinator that will not boot because push is misconfigured is worse than one
that cannot send notifications.

### The failure that will happen to you

`private_key` contains newlines. Put it through an environment variable and they
often arrive as literal `\n`, which makes the key import fail with a message
that explains nothing. `pemToBytes` accepts both forms, and there is a test for
exactly that.

## iOS: the route that was chosen

There were two routes, and the one that shipped is **direct APNs**:
`apnsPusher` signs ES256 with a `.p8` key, and `routingPusher` sends iOS
registrations there and everything else to FCM — `pusherFromEnv` logs "APNs
for iOS, FCM for everything else" when both are configured. The rejected
route, FCM's APNs bridge, would have meant adding the Firebase SDK to the iOS
app, which the section above declines for its own reasons. The `Pusher`
interface is a single `send(devices, message)` returning `{sent, dead}` —
`logPusher` shows the shape in eight lines.

## Why FCM was implemented first

It covered Android directly and, until the direct sender existed, iOS through
the APNs bridge — one integration for both platforms, and crucially it needed
**no Apple signing key**, which meant Android push could be tested before an
iOS build existed at all.

## Live Activities

Adding a hypervisor (`docs/hypervisors.md`) shows its progress on the Lock
Screen and in the Dynamic Island while the app is closed. The phone starts the
activity, posts its push token to `POST /api/xosetup/activity`, and the
coordinator sends each step to that token with APNs push type `liveactivity`
on the topic `<bundle id>.push-type.liveactivity` (`apnsPusher().activity` in
`src/fleet/push.js`). The last step sends `event: end` with a dismissal fifteen
minutes later, and the ordinary notification beside it says how it ended.

**Its content is not sealed, and that decides what is in it.** A notification
is opened by the notification service extension
(`network.thetech.fleetwright.Push`) before it is shown, and on Android by
`onMessageReceived` before the app posts it (`docs/push-encryption.md`). A Live
Activity's `content-state` is handed straight to the widget, and ActivityKit
runs nothing of ours first. So the payload is `{ step, of, phase, state }`,
where `phase` is a key from `XOSETUP_STEPS` and the app has the words. While a build runs it
also carries `fill` (thousandths), `stage` and `stages` (which part of how
many) and `build`, a key from a fixed list (`edge`, `image`, `holder`), so the
Lock Screen can say what is being built without being told in words. The
address and the machine's name are attributes the phone set when it started
the activity, and never cross a push.

**Two priorities.** Apple budgets priority-10 updates to an activity and
throttles one that spends too many, after which the Lock Screen simply stops
moving. So an update that is news (a step, part, build or state that changed,
and the end) goes at 10, and one that only moves the bar goes at 5, at most
every thirty seconds (`ACTIVITY_FILL_EVERY_MS` in `core.js`).

Android has no Live Activity; the same steps arrive as data pushes, sealed as
usual, and the app keeps one ongoing notification up to date with them.

