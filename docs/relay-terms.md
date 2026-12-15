# The relays: what is shared, what is not, and what is written down

Two services, for coordinators that are not ours: a **push relay** and an
**OAuth callback relay**. This document was written before they were built, on
purpose: it is the specification the implementation had to satisfy, and the
order mattered because the promises below are the kind that are easy to make
and easy to break by adding a log line. **They are built now.** The push relay
becomes **push-apn-relay**, at `https://push.consultinc.group`, by a move
decided on 10 December 2026 and switched on by the owner
([below](#changed-10-december-2026-the-push-relay-is-push-apn-relay)), and
from its contract v2 a sender is a key its owner invited ([the next
section](#changed-10-december-2026-who-may-be-a-sender-contract-v2)); its code
is in [`push-relay/`](../push-relay/README.md) of this repository for now, and
until the switch the push relay is the one on our coordinator's address. The OAuth
callback relay is `src/fleet/relay/relay.js` here, a Worker of its own in
`worker/wrangler.relay.toml`, which the docs call `fleetwright-auth`. [How
they were built](#how-they-were-built) at the end says where each promise below
is kept and what is not proven yet.

**These terms are here, public, for both**, and stay here when push-apn-relay
moves to a repository of its own, which will be private: a private repository
cannot be where people read the promises made to them. Its `TERMS.md` points
here.

Tracked as [#348](https://github.com/TheTechNetwork/Fleetwright/issues/348).

## Changed 10 December 2026: who may be a sender (contract v2)

Written before push-apn-relay's contract v2 is deployed, as [the end of this
document](#what-this-is-not-and-cannot-become-without-saying-so) requires,
and the same entry, with the same date, as push-apn-relay's
[`TERMS.md`](../push-relay/TERMS.md). push-apn-relay itself has been deployed
and answering since 10 December 2026, on v1. Until v2 is deployed,
`https://push.consultinc.group/v2/status` does not answer, v1 is what runs,
and the section after this one describes it.

**What changes.** Until this date anybody could register as a sender of
Fleetwright's app and send with its APNs key and Firebase account, and a
sender proved itself with a secret that was enough on its own. From contract
v2, a sender over HTTPS exists only because the relay's owner signed an
invite for its public key; a sender of Fleetwright's app also shows that key
at the host the invite names; and every request is signed with the key. Our
coordinator, which sends through the service binding, needs none of the
three and is unchanged: only whoever can deploy it can name it.

| What changes | Why |
|---|---|
| **A sender is a public key.** A v2 sender's row is its app, its public key, and the days it was made and last used: nothing secret, and nothing that names a person, a domain or an address | It proves itself by signing with a private key the relay never sees, so nothing the relay keeps can send as it |
| **A sender exists only because the relay's owner signed an invite** for its key. Invites are minted in GitHub Actions in this repository, which is public ("Mint relay invite", [`ci.md`](./ci.md)), so **the run's inputs and summary are public**: the app, the sender's public key, the invite and, for Fleetwright's app, the **domain**. Anybody can read there that the operator of that host asked to use the relay | The owner decides who sends with an app's credentials. The owner's key is a secret of this repository's `production` environment, and every mint waits for the owner's approval |
| **For an app whose senders prove a domain, Fleetwright's among them, the relay fetches one URL on the sender's host, once, at registration**: `https://<domain>/.well-known/push-apn-relay/<challenge>`, after reading the name's addresses over DNS over HTTPS (Cloudflare's resolver). It refuses a private address and follows no redirect. **Only pass or fail is kept**, and only as whether the sender was made; nothing of the answer is stored or logged | Shows, at that moment, that whoever holds the key also answers for the host the owner invited |
| **New kept rows, each with an end.** A registration waiting for its proof (the app, the key, the domain, the invite's nonce and expiry, and once it has finished, the sender id it made, so a sender whose answer was lost can ask again and be told the same id), **10 minutes** from its challenge either way, and the only place the domain is ever held. An invite that has been used, by its nonce, **until it would have expired**, 30 days at most, so it is used once. A sender's recent request nonces and their times, **5 minutes**, overwritten. Two counts, how many v1 and v2 senders there are, and the last UTC day any v1 call was admitted, overwritten | Registration; refusing a signed request sent twice; and knowing when v1 can close. A nonce kept for five minutes says that a sender sent then, and nothing about what |
| **v1 ends on 10 March 2027** for Fleetwright's app, the `v1Until` in `apps.json`. Until then v1 senders keep their secret's hash; the next hourly sweep after it **deletes them, hash and all** | v1 is retired |
| **`GET /v2/status` is public**: how many senders of each version there are, the owner key's kid, and the last day v1 was used. No sender id, key or domain | So the owner can see when v1 can close, and so can anybody |
| **The owner revokes a sender** by adding its public key to the app's `revokedKeys` in `apps.json`, which is a commit, as public as the mint that invited it | There is no admin route to do it any other way |

**What does not change:** nothing about a notification is written down; the
device token is used and dropped; a payload is forwarded unread and
unedited; a counter is a bucket that resets; a sender over a cap is told;
and Apple and Google see the notification. `push-relay/TERMS.md` maps each
new row to the code that keeps it and the test that fails when it outlives
its time (`test/retention.test.js`, and `test/domain.test.js` for the
fetch).

## Changed 10 December 2026: the push relay is push-apn-relay

Written before push-apn-relay was deployed, as [the end of
this document](#what-this-is-not-and-cannot-become-without-saying-so) requires
of any change to it. push-apn-relay has been deployed, and answering at
`https://push.consultinc.group`, since 10 December 2026, and the same day its
v1 registration was closed (#2005). Until the owner's last steps of the move
([`push.md`](./push.md), "The order of the move"), a fleet registered on our
coordinator's address is still served by the relay described in [How they
were built](#how-they-were-built).

**What moves.** The push relay becomes push-apn-relay, a relay of its own
that serves other apps as well as ours, with their own APNs and Firebase
credentials. For now it lives in `push-relay/` of this repository, deployed by
this repository's CI with the credentials it already holds, so that the move
needed no new key; it moves to a repository of its own,
`TheTechNetwork/push-apn-relay`, later, and the change that moves it is written
here first, with its date. It relays: a
sender posts a notification it has already built, sealed where the phone has a
key, addressed to a device token, and the relay delivers it with that app's
credentials. It no longer knows anything about Fleetwright. What a
notification says, the categories and buttons, `drawnByApp` and `wake` are made
into Apple's and Google's own fields by the coordinator before anything leaves
(`relayItem`, `src/fleet/push.js`), and the relay adds only the token, the
topic from its own record of the app, and its credentials. Its API is
published as a versioned contract (`push-relay/contract/v1.json`), and every
request this repository sends it is written to
`test/fixtures/push-apn-relay/v1/`, which the relay's own fixture check reads ([`push.md`](./push.md), "Through push-apn-relay").

**What does not change**, and these carry over word for word: nothing about a
notification is written down; the device token is used and dropped; a sealed
payload is forwarded unread; and the only per-sender state is a hash of its
secret and its counters.

**What does change, each written into the sections below as well:**

| What changes | Why |
|---|---|
| **New kept state: app records, and senders instead of fleets.** An app is a record of its public identifiers (bundle id, package name, whether anybody may register as its sender), committed in push-apn-relay's `apps.json`, and its credentials, which are that Worker's secrets. A sender is an id bound to one app, its secret's hash, and the days it was made and last used, forgotten after 180 days unused, as a fleet was | The relay serves more than one app |
| **Where each promise is kept moves, and will stop being readable.** For push-apn-relay, [Where each promise is kept](#where-each-promise-is-kept) points at its `TERMS.md`, which maps each promise to the file and test that keeps it. While the relay is in `push-relay/` here, anybody can read both. Once it moves to its own repository, which will be private, nobody outside can, and the promises are **no longer checkable by reading code**; what stays checkable here then is what this side sends: the contract, the requests, and that the sealing happens before they leave | Said now, and plainly, rather than left for somebody to discover at the move |
| **The relay may be told a `scope`.** A sender may name one, a string of at most 64 letters, digits, `-` and `_`, used only as a counter key so that one party behind a sender cannot use up its cap. Our coordinator will send a tenant id there when tenants exist (CONTRACT-T, Round B), which is an identifier and not a name or an address. Today it sends none. Each tenant behind our coordinator is then held to a cap of its own, 6,000 notifications and 12,000 Live Activity updates an hour, which push-apn-relay's `apps.json` sets for that one binding sender (the owner's decision of 10 December 2026); the sender's own cap still holds across all of them | Per-tenant caps on the one sender our coordinator is. Its own, because a tenant held to an HTTPS sender's 600 would leave our own fleet with less than a thirtieth of what it has as that sender's only user |
| **A counter per app**, of all of its HTTPS senders together, beside each sender's own | Registering is open, so the per-sender caps alone could be multiplied by registering many senders |
| **Counters for a window that has passed are deleted**, by the relay's own hourly sweep, not only overwritten | A scope is the sender's word, so without this one sender could fill storage with invented scopes |
| **Our coordinator is a sender with no secret.** It reaches push-apn-relay through a Cloudflare service binding whose configuration names it, which only somebody who can deploy our coordinator can set. Every other coordinator is a sender with a secret, over HTTPS, as a fleet was | Both are ours, in one Cloudflare account |
| **`fleet.thetech.network/relay/v1/push` and `/activity` are handed on, then gone.** A coordinator that registered there keeps posting there. The old relay keeps delivering it itself, as before, until the fleets' registrations, each an id, a secret's hash and two dates, have been copied to push-apn-relay by an import the owner runs (`scripts/relay-import.mjs`), and runs again just before the next step for any fleet registered in between. Then the owner switches the old relay's forwarding on, and it translates what is posted into push-apn-relay's contract and forwards it with the fleet's own Authorization, unread, until the old address is retired (CONTRACT-T §5). Proxied rather than redirected, because a redirect drops Authorization. So a self-hoster keeps `FLEETWRIGHT_RELAY_FLEET` and `FLEETWRIGHT_RELAY_SECRET` and changes only the address. The export the import reads gives only those hashes and dates, only to the owner's key, and closes itself an hour after it is opened. The old relay's own rows do not follow it, and a fleet that only sent notifications is forgotten there after 180 days unused | Moving the relay must not stop anybody's notifications without a word |
| **A device token is not bound to a fleet, and now not to an app either, at the relay.** A sender for one app that names another app is refused by the relay, and a token of another app's under this app's topic is refused by Apple. [The section below](#a-device-token-is-not-bound-to-a-fleet) says the rest | The relay serves more than one app |
| **The OAuth callback relay stays here**, keeps its address and its rows, and holds the App's client secret. It holds our APNs key and Firebase account as well until the owner deletes them from it (the last step in [`ci.md`](./ci.md), "The push credentials leave this repository"), and [`security.md`](./security.md) §4.10 applies to it in full until then | It uses our GitHub App, not push |

## Why they exist at all

Exactly one thing about this product cannot be self-hosted. A push notification
is addressed to a **specific app**: `src/fleet/push.js` sends to
`apns-topic: network.thetech.fleetwright` with an APNs key from our Apple team,
and to FCM with a service account for our Firebase project. A coordinator
somebody else deploys has neither, so it cannot wake these apps on a phone. The
alternative is building their own apps — bundle id, Firebase project, Apple
team, store listings, an annual fee and a review queue — to change one
hostname.

Sign-in, by contrast, needs nothing from us; see
[`coordinator-deploy.md`](./coordinator-deploy.md). The OAuth callback is a
convenience rather than a wall — anybody can register their own GitHub App.

**Changed 9 December 2026: there is a coordinator of ours that holds other
people's fleets.** This paragraph used to say there would never be one,
because [`trust.md`](./trust.md) has coordinator → host as *trusted
absolutely*: a coordinator can start a dangerous-mode session on any host in
its fleet and read the credential file out of it. That is still true. The
owner decided to run one on `fltwrt.com` anyway, a fleet for each invited
tenant, because what surrounds that power changed: tenants are invited by the
operator; boxes refuse what no listed key signed, and from protocol 27 a
signature names the fleet; each fleet is a Durable Object of its own; the
operator has no route into a fleet's contents; and all of that is enforced by
code the operator deploys, not by cryptography the tenant holds.
[`tenancy.md`](./tenancy.md) has it in full.

**None of it is in the relays.** That coordinator is a different Worker. The
push relay and the sign-in relay still hold no fleet, no session and no host,
can start nothing on anybody's machine, and keep what this document says and
nothing more, for coordinators that are ours and coordinators that are not.
When the sign-in relay's Worker is deployed with `fltwrt.com`'s routes, it
also answers `auth.fltwrt.com` for that coordinator's fleets, where it sends a
provider's code on to the fleet the state names and keeps nothing. While it
is not deployed, the coordinator answers that address itself with the same
code, and the relay's own paths there are not found ([`tenancy.md`](./tenancy.md#sign-in-through-one-address)).

---

## The push relay

### Contentless notifications were considered and rejected

The first design had the relay carry a **wake** and no content — a device token
and nothing else, with the app fetching the detail from its own coordinator.
That kept the relay ignorant by construction, and it was wrong:

> "Contentless and non-actionable notifications are useless."

Which is right, and the product's own reasoning already said so.
[`psychology.md`](./psychology.md) is built on deciding from a lock screen
without opening anything; a notification reading "something happened" moves the
decision into the app and costs the person the interruption twice. The
`answer` verb exists so a waiting prompt can be answered **from the
notification**, with the options the host published. A wake cannot carry
options, so a wake cannot be answered.

So the relay forwards the real payload. That makes what it is **told** a
question about retention rather than about visibility, and the answer is below.

### What is shared with the relay

Per notification, in the request and nowhere else:

| | What | Why it has to be there |
|---|---|---|
| Device token | The APNs or FCM token for one device | It is the address. There is no push without it |
| Sender id | An opaque identifier the relay issued at registration (a *fleet id* until 10 December 2026, and the same identifier for a fleet registered before then) | Rate limiting, and finding the key a signature is checked with |
| Signature (contract v2) | `Authorization: Signed <sender>.<ts>.<nonce>.<signature>`: a time, a random nonce and the sender key's signature over the request, its body's digest included | It is how a v2 sender proves itself. The nonce is kept five minutes so the same request cannot be sent twice |
| App | Which app's phones these are, `fleetwright` for ours | Which credentials deliver it. The relay refuses a sender naming an app it is not bound to |
| Scope, optional | The sender's own word for whom it sends on behalf of (since 10 December 2026) | A second counter, so one party behind a sender cannot spend the whole sender's cap |
| Payload | Title, body, and the actionable part — the prompt's options and its `promptId` | This is the notification. Without it there is nothing to deliver |

The payload contains whatever the sending coordinator puts in it, which in
practice is a session name, a short line of text, and a list of options. **It
is not scrubbed by the relay**, because a relay that edited a notification
would be a relay that could change what somebody is agreeing to.

What ours puts there today is in `#notify` (`src/fleet/coordinator/core.js`):
the title, the body, the category that names the buttons, and in `data` the
event, the session name, the host, a link and, only when there is something to
answer, `promptId`, `promptKind` and `answers`. When this document was first
written the options were described here and not yet sent
([#350](https://github.com/TheTechNetwork/Fleetwright/issues/350), point 5);
they are sent now, and this table is what they are.

### What is not shared

- **No email address, and no account of any kind.** There is nothing to sign in
  to. A sender registers and gets an identifier; that identifier is not
  linked to a person here. Since contract v2 the relay keeps a sender's public
  key and not its host, but the public Actions run that minted its invite
  shows both, side by side ([above](#changed-10-december-2026-who-may-be-a-sender-contract-v2)).
- **No host names, session lists, workspace contents or credentials.** None of
  those are in a push request and the relay has no way to ask for them.
- **No coordinator address, kept.** The relay is posted *to*. Since contract
  v2 it calls out once per sender of an app that proves a domain,
  Fleetwright's among them: at registration it fetches one URL on the host
  the owner's invite names, and keeps whether that passed and nothing else.

### What is written down

**Nothing about any notification. Ever.**

Concretely, and these are implementation constraints rather than aspirations:

- **No request body logging**, at any level, including debug. Not behind a
  flag, because a flag is a thing somebody turns on during an incident and
  forgets.
- **No payload in error reports.** The existing Sentry scrubbing
  (`worker/src/sentry.js`) is an allowlist and the relay's must be too: a
  failure reports a status code and a fleet id, never a body.
- **No delivery history, no receipts, no analytics, no metrics keyed by device
  token.**
- **The device token is used and dropped.** It is not stored, so there is no
  table of which devices exist.

The one thing kept: **a counter per sender per time window**, and per sender
and scope when a scope is sent, for rate limiting. It holds an identifier and
a number. It is not a log of when somebody was notified, because it is a
bucket that resets and is never appended to. Since contract v2 a sender's
signed requests leave their nonces for five minutes, so that none is sent
twice: that a sender sent at a time, and nothing about what.

APNs and FCM see the notification, and that is unavoidable — it is true of
every push on both platforms, including the ones this project already sends
from its own coordinator. Nothing here can change that, and pretending
otherwise would be worse than saying it.

### The payload is sealed to the phone

Everything above is a promise kept by not writing a log line. The stronger
version encrypts the payload on the coordinator to a key held by one phone, so
the relay forwards bytes it cannot read — and neither can Apple or Google, which
is a bigger change than the relay was ever about. Cannot read is the whole of
the claim: what it can still *send* is the next section.

**Both halves are in the tree.** Before the phones' half was built this
section said every notification took the plaintext fallback; it changed here
first, as the rule below asks. The
coordinator seals with ECDH P-256 → HKDF-SHA256 → AES-256-GCM. Each phone keeps
one P-256 key, in the Keychain or the Android Keystore, and sends it as
`pushKey` once the key has opened a test seal. iOS opens the envelope in a
Notification Service Extension and rewrites the alert; Android opens it in
`onMessageReceived` before it reads a kind, and posts the notification itself.
See [`push-encryption.md`](./push-encryption.md).

**Android needs Android 12 or later for this.** The Keystore's key agreement
arrived there; an Android 11 phone registers no key and its notifications stay
in the clear.

A phone that has not registered a key still receives the plaintext fallback,
and that notification is what Apple or Google can read, without its prompt id,
its digits or its answer buttons (the next section says why). A phone whose key
will not open the seal shows a sentence in its place. The sections above are
unchanged either way: the relay still does not log a body, sealed or not. A Live Activity is not sealed. Until a
given install has registered, what a provider sees of that install is the
plaintext. What a provider always sees, sealed or not, is that a notification
was sent, when, and to which device.

### What the relay can originate, which no seal bounds

The seal bounds what the relay can **read**. It does nothing about what the
relay can **send**, and that is the higher-impact direction here. The relay
holds our APNs key and our Firebase service account (since 10 December 2026,
push-apn-relay holds them, and those of every other app it serves), and
anything holding those can address a notification to any device token it has
been shown, with our app's identity on it, and the phone renders it. On iOS
`push.js` always sends an alert in the clear beside an envelope, because it is
what iOS shows when the extension fails; and a notification sent without
`mutable-content` never runs the extension, so iOS draws it as it arrives,
with whatever category it names. So a relay, or whoever has taken it over,
needs to decrypt nothing to put *"cc-brave-otter on deb132 — Overwrite
src/index.js?"* on a lock screen, and on an iPhone with two buttons under it.
The product is built on acting from that lock screen without opening the app
([`psychology.md`](./psychology.md)), which is why this is worse than
disclosure.

The one thing the relay cannot make is an envelope that opens. A phone's
public key goes to its coordinator at registration and never to the relay,
which is posted envelopes and not the key they were sealed to; a fleet's
export leaves the devices out as well (`WITHHELD` in
`src/fleet/coordinator/tenant-export.js`). So since G15 that is what a press
rests on, and nothing in the clear is. What holds now:

- **A press answers only what the phone's own key opened.** On iOS the
  extension keeps the envelope it opened, and a press opens it again in the
  app; the answer goes only when it opens, when the title, body and category
  iOS drew are the ones inside it, and with every field the answer acts on (the
  session, the prompt id, the digit, its age, the box it signs for) read from
  inside it (`NotificationAnswers.decide`). A phone that never sent a key
  answers nothing. Android draws answer buttons only on a notification that
  opened under its key, from the envelope's own words and fields, and its
  receiver refuses a press the sealed path did not mark. Anything else is
  refused with *"This notification could not be checked as your fleet's, so
  nothing was answered. Open the app to answer."*, and the app opens.
- **A replay under other words answers nothing on iOS.** A genuine envelope,
  captured and sent again with a different alert, opens, but the words iOS
  drew are not the envelope's. Android draws a replayed envelope in its own
  words, so it is the genuine question again, inside its hour, and the host
  takes the answer only while that prompt id is live on the pane.
- **A phone with no key is sent nothing a button acts on.** No prompt id, no
  digits, no prompt kind and no answer category: the question, and a tap that
  opens the app. Its notifications pass the relay in the clear, and they were
  where a relay could read a live prompt id to put in a forgery. A phone with
  no key has no answer buttons since G15 (an Android 11 phone, an iPhone whose
  keychain refused it, an app from before encryption).
- **Not an answer by itself.** The answer still goes over the phone's own
  credential to its own coordinator, and the host still checks the prompt id
  against the pane it drew.

What remains:

- **A question nobody asked, read as ours.** The relay can still put any words
  on any lock screen it holds a token for. Nothing on arrival marks one as
  unauthenticated on iOS, which shows a forged alert as it came. Android posts
  one that asks for answers without them, with the sentence above, and posts
  any other as it came.
- **Buttons on iOS that answer nothing.** iOS draws a forged push's clear
  answer category before anything can be checked, so the buttons appear; a
  press is refused, and says so. Drawing none needs category names a relay
  cannot guess, per install, which needs an App Group and a profile change.
- **The other categories.** A pool's Reconnect and a holder's Let it in are
  drawn from the clear category too. Both open the app, where reconnecting
  asks for Face ID and letting in is the phone's own decision, and neither is
  checked against an envelope.

`promptId` is FNV-1a over the session's name, the kind of question, the
labels and the subject (`src/fleet/host/prompt.js`). It tells a host that the
screen changed; it is not a secret, and a forger that has read one off a
keyless phone's notification knows a live one. It was never what stopped a
forged answer, and G15 stopped sending it where it could be read.

This was raised in
[#350](https://github.com/TheTechNetwork/Fleetwright/issues/350) before the
relay was built, and the relay was built without it. [`security.md`](./security.md)
§4.10 is the bound and §9-G15 tracks what is left. Not done in this round, and
each a follow-up of its own: iOS category names per install, so a forgery gets
no buttons at all; a coordinator signature the phone pins at pairing, so a
notification can be checked on arrival rather than on a press; and a test
notification the phone should refuse, so a person can see the refusal on their
own phone. Until those, the seal is privacy from Apple, Google and the relay,
and integrity for what a press acts on, and nothing in this document claims
more.

### A device token is not bound to a fleet

The relay keeps no table of which devices exist, by the rules above, and a
consequence follows that this document did not state: it also does not know
which fleet a device belongs to. Any registered fleet that holds a device token
can post to it, and with no delivery history there is nothing afterwards that
says a notification came from a fleet other than the one the phone registered
with. The relay authenticates the **fleet** (`Authorization: Bearer
<fleet>.<secret>`; since contract v2, a sender's signature with its own key),
for the rate limit, and that is all it authenticates.

Decided rather than left open: **accepted, and bounded as follows.** A device
token is issued by Apple or Google to one install and is not guessable, and it
reaches a coordinator only because the phone registered there; a fleet that
holds another fleet's token was given it by that phone or took it from that
coordinator, and either is a larger problem than the relay. On a phone with a
key, a stranger's notification arrives without an envelope that key opens,
which is the shape the section above says should be refused and is not yet. On
a phone with no key it is rendered, which is the same gap and not a second one.
The alternative — the relay remembering which fleet registered which device and
refusing the rest — is a table keyed by device token, which is the thing *"no
metrics keyed by device token"* above forbids, and it would still not stop a
fleet forging to its own phones. So the binding belongs on the phone, where the
key already is, and not in the relay.

**Across apps, since 10 December 2026.** push-apn-relay serves more than one
app, and a token of one app's is no more bound to a sender than it was to a
fleet. What stops a sender for another app from reaching ours is twice over:
a sender is bound to one app and the relay refuses a request naming any other,
and the APNs topic is taken from the relay's record of the app named, never
from the request, so a token of ours under another app's topic is refused by
Apple. An FCM token is likewise refused by Google under another project's
service account. Neither is a table of devices.

---

## The OAuth callback relay

One `redirect_uri` registered on our GitHub App. `state` names the coordinator
the flow belongs to; the result goes there.

A sign-in starts on the relay's own page, not at GitHub. Registering a fleet is
open and every fleet shares our App, whose consent screen says Fleetwright
whichever fleet the `state` names, so a github.com link naming a stranger's
fleet would send the person's token to that stranger. The page names the
coordinator the token will go to, and only its button, posted from that page,
sends the person on to GitHub. It leaves a cookie in that browser holding a
hash of the `state`, and the callback exchanges a code only when the cookie
matches; anything else is refused before the code goes anywhere.

### What is shared

The `state` and the `code` GitHub puts in the callback URL, plus the identifier
of the coordinator to forward to, and the cookie the relay's page set in the
same browser. Nothing else — the person's browser arrives, is redirected, and
leaves.

### What is not shared

The relay never learns the GitHub account, the repositories, or what the token
is for. It does not see the coordinator's fleet, hosts or sessions.

### The token, which is the whole problem

Exchanging a `code` for a token requires the App's **client secret**, which is
ours. Three ways, and only one of them keeps the promise:

1. **Relay exchanges, forwards the token in the clear.** Easy. It makes us the
   custodian of strangers' GitHub tokens, which is the thing the no-shared-
   coordinator decision was against.
2. **Relay forwards the code, the coordinator exchanges it.** Requires giving
   self-hosters the client secret, at which point it is not a secret.
3. **Relay exchanges, forwards the token encrypted to a public key the
   coordinator registered.** We handle ciphertext we cannot read.

**Build (3) or do not build this.** (1) is what gets written by accident when
(3) looks like a lot of work, so it is named here rather than left to be
discovered in review.

### What is written down

Nothing about any authorization. No codes, no tokens, no ciphertext, no
`state` values. The relay holds **no pending record at all**, which is
stronger than deleting one before the forward: the `state` carries the fleet
it belongs to, so there is nothing to look up but the fleet. A replayed
callback is refused twice over, by GitHub, which takes a code once, and by the
coordinator, which redeems its state once, the way
[`oauth.js`](../src/fleet/coordinator/oauth.js) always has.

Same as above: a counter per fleet id, for rate limits.

---

## Rate limits, which are the only reason any state exists

Both relays hold our credentials, and a buggy loop upstream is
indistinguishable from abuse — both end with our APNs key throttled and
everybody's notifications stopping. So there is a cap per fleet (per sender,
and per sender and scope, at push-apn-relay), and exceeding it fails that
fleet's requests and nobody else's.

A fleet that is being rate limited is **told**, in the response, with the limit
and when it resets. A silent drop would look like a delivery failure, and a
coordinator cannot fix what it is not told about.

Since contract v2 push-apn-relay keeps state for two more reasons,
registering a sender and refusing a request sent twice. [The section on
it](#changed-10-december-2026-who-may-be-a-sender-contract-v2) lists those
rows and how long each lives.

## What this is not, and cannot become without saying so

- Not a coordinator. It holds no sessions, no hosts, no credentials of yours.
- Not a place your work is stored. The retention rules above are why, and
  they are the load-bearing part of this document rather than the polite part.
  The public page no longer says there is no server of ours in the middle
  holding anybody's work, because since 9 December 2026 there is one for the
  fleets on `fltwrt.com` ([`tenancy.md`](./tenancy.md)). It was never one of
  these relays, and nothing here changed with it.
- Not free of Apple and Google. They deliver the notification and they see it,
  here and everywhere else.

If any of that changes, it changes **here first**, with the date, in the same
way [`app-parity.md`](./app-parity.md) requires a claim about the apps to
change in that table before it is said anywhere else. A promise about data that
is revised quietly is not a promise.

---

## How they were built

Written 7 October 2026, against everything above. Where a promise is kept, and
how a coordinator uses them. The push relay's half of this section describes
the relay that was in this repository until 10 December 2026, and is served
until push-apn-relay is; [the next
part](#since-10-december-2026-the-push-relay-is-push-apn-relay) is what
replaces it.

### Where each promise is kept

- **A Worker of its own** (`worker/wrangler.relay.toml`), like the minter:
  our APNs key, our Firebase service account and the App's client secret, and
  one route, `<the fleet's hostname>/relay/*`. It hands the push paths on to
  push-apn-relay once the owner switches its forwarding on, after the import,
  and holds only the App's client secret once the owner has deleted the push
  credentials from it, which is the last step of the move. Deployed only when the
  repository variable `FLEETWRIGHT_RELAY` is `1`, so a fork does not start
  delivering to our apps with credentials it copied.
- **What it keeps** is one Durable Object's rows: per fleet, a hash of its
  secret, the day it was last used and, if it uses the OAuth relay, its
  callback (at most 2 KiB) and public key; per window, a counter that is
  overwritten when the window turns; and the last fleet the idle sweep looked
  at. No person, no email, nothing linked to anybody. `test/relay.test.js`
  reads the store after a push and after a sign-in and finds nothing else.
- **A fleet unused for 180 days is forgotten**, with its counters, by a sweep
  that each registration advances a page at a time, and a fleet that forgets
  itself takes its counters with it. A coordinator whose fleet was forgotten
  is refused with a 401 and registers again with `scripts/relay-register.mjs`.
- **No log line carries a request.** The senders log a provider's answer, and
  an answer can quote what it was sent, so the relay gives them a logger that
  keeps the HTTP status and drops every other word. An error says the method
  and path and nothing about the body.
- **Observability is off** in its config. Workers observability records each
  request's URL, and the OAuth callback's URL carries the code and the state:
  that would be every authorization, written down by somebody else. The minter
  has it on; this does not, and a test holds the file to it.
- **Notifications are sealed by the coordinator that sends them.** It makes
  each phone's envelope before anything leaves (`relayPusher` in
  `src/fleet/push.js`), and the senders deliver an envelope that arrives made
  exactly as it is. A phone that registered a key gets ciphertext the relay
  cannot read; one that did not gets what Apple or Google would be sent anyway.
- **A GitHub token leaves sealed**, to the key the fleet registered, with the
  scheme a notification is sealed with. The **state is sealed in with it**,
  and the coordinator takes the token only for the state it came back with:
  the fleet's key is public, so anybody can seal something to it, but nobody
  can seal it for a sign-in they never saw.
- **A fleet over a cap is told** the cap and when it resets, with a
  `Retry-After`, and the coordinator says both in its log. The caps are per
  fleet: 600 notifications and 1,200 Live Activity updates an hour, 60
  sign-ins. Registering is open, since there is nothing to sign in to, so its
  cap of 100 an hour is across everybody.

### Since 10 December 2026: the push relay is push-apn-relay

push-apn-relay keeps the promises above in `push-relay/` of this repository
for now, where anybody can read the code that keeps them. What there is:

- **Its `TERMS.md`** names, for each promise in this document, the file and the
  test in `push-relay/` that keeps it. When the relay moves to a private
  repository of its own, that table and the code behind it move out of
  sight, and this section says so then, dated.
- **The same caps**: 600 notifications and 1,200 Live Activity updates an
  hour per sender, the same again per sender and scope, and for our
  coordinator's one binding sender a higher pair, 20,000 and 40,000 an hour,
  with a per-scope pair of its own, 6,000 notifications and 12,000 Live
  Activity updates an hour for each fleet it sends for, both set in
  push-apn-relay's `apps.json` (since 10 December 2026, the owner's
  decision); a ceiling on all of an app's HTTPS senders
  together (12,000 notifications and 24,000 Live Activity updates an hour for
  ours), and 100 new senders an hour across everybody, which since contract v2
is counted when a registration finishes, with 3 registrations begun an hour
for any one invite before that. Counters whose hour has
  passed are deleted. A call over either cap is refused whole, with the cap and when it
  resets.
- **Observability is off** in its config and a test there holds it, as one
  here did. No KV, analytics, queue or AI binding: a new binding is a change to
  this document first.
- **What stays checkable here after the move** is what is sent to it. `src/fleet/push.js` builds
  every provider payload and seals it before the request leaves (`relayItem`,
  `relayPusher`); `test/push-relay-contract.test.js` builds every request this
  repository can send, validates each against the published contract, and
  writes them to `test/fixtures/push-apn-relay/v1/`, which push-apn-relay's own
  fixture check must accept. A sealed envelope in those requests is ciphertext the relay has
  no key to.
- **The sign-in relay**, here, keeps a hash per fleet, a counter per window
  and nothing else, as before. Handing a push on keeps nothing there either
  (`test/relay.test.js` reads the store after one).

### Using them

Register once, from anywhere with Node:

```sh
node scripts/relay-register.mjs --relay https://fleet.thetech.network --callback https://your.coordinator
```

With `--relay` and `--callback` it makes a P-256 key on that machine,
registers the public half and your callback with the sign-in relay, and
prints `FLEETWRIGHT_RELAY_URL`, `_FLEET`, `_SECRET` and `_KEY`. Every
`_SECRET` and `_KEY` is a secret. Set them on your coordinator, and
`FLEETWRIGHT_GITHUB_CLIENT_ID` to the App's public client id **with no
client secret**.

Its push half registers nothing, and prints where to read your
coordinator's relay key. Since contract v2 a coordinator sends through
push-apn-relay with a key it makes itself, which push-apn-relay takes only
with an invite its owner signs for that key and your host. Set
`FLEETWRIGHT_PUSH=1`, read the key at
`https://<your host>/.well-known/push-apn-relay`, send it and the host to the
relay's owner, and set `FLEETWRIGHT_PUSH_RELAY_INVITE` to the invite that
comes back. The coordinator registers by itself ([`push.md`](./push.md),
"Your own coordinator: an invite for its key"). Know before you ask that the
run which mints the invite is public and shows your host.

A fleet registered before 10 December 2026 registers nothing again: once the
import has copied its `FLEETWRIGHT_RELAY_FLEET` and `_SECRET` to push-apn-relay
as a sender, it can set `FLEETWRIGHT_PUSH_RELAY_URL=https://push.consultinc.group`
and change nothing else, and until the old address is retired it can change
nothing at all ([`push.md`](./push.md), "The order of the move"). That is v1,
which ends on 10 March 2027; such a fleet asks for an invite as a new one
does, and keeps sending on v1 until the invite has registered.

A coordinator with credentials of its own sends with them rather than through
the relay over HTTPS. Ours is the exception, since 10 December 2026: it sends
through push-apn-relay's binding first, and for a week keeps its own
credentials as the way back and for anything the relay refuses other than its
cap ([`push.md`](./push.md)).

### What is not done, and what is not proven

- **A token through the OAuth relay is not renewable.** Renewing a GitHub App
  token needs the client secret, which the coordinator does not have and its
  hosts are not given, and renewing through the relay would show it the refresh
  token, which this document does not allow. So a connection lasts what GitHub
  gives it, eight hours for a user token, and the person connects again. A
  renewal that keeps the promise needs the refresh token sealed both ways and
  is not built.
- **No PKCE on the relayed sign-in.** The exchange is the relay's and a PKCE
  verifier is the host's, and they never meet.
- **Neither has run against the real services.** Both are exercised end to
  end in this repository, the sign-in through the relay's own code and back
  into a coordinator, and nothing here has delivered through Apple or Google
  or exchanged a real GitHub code via the relay. push-apn-relay has been
  deployed and answering at `https://push.consultinc.group` since 10 December
  2026; what it has delivered is not something this repository's tests can
  see. The relay's callback also has
  to be added to the App's list of callback URLs before the first sign-in.
- **A notification is not authenticated as its coordinator's.** The seal gives
  the relay nothing to read; it gives the phone nothing that says who sealed
  it, and a notification with no seal is drawn as it arrives, buttons included.
  "What the relay can originate" above says what that is worth to an attacker
  and what closes it; `security.md` G15 tracks it. Written 6 November 2026,
  two months after #350 asked for it to be written before the code.

