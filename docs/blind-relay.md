# A blind relay for hosted fleets

**Status: designed, not built.** Written on 15 December 2026 for the owner's
review. Nothing here is in the code, and no screen, page or store listing may
call a fleet kept until the last round below has shipped.

> Even hosted I would want zero knowledge.

[#2157](https://github.com/TheTechNetwork/Fleetwright/pull/2157) answered that
sentence by sealing the fleet record by record inside a coordinator the
operator still runs. The design holds together, and it costs seven rounds, a
key roster, new join and recovery ceremonies, thirteen open questions, and
four features (`/me`, `/mcp`, Workers AI routing, push text written by the
server). This page tests a different shape: **the operator stops running
the fleet's coordinator at all.** One of the fleet's own machines runs it,
called here the **keeper**, and the operator hosts a **relay** that carries
ciphertext between the keeper, the fleet's phones and its other machines, and holds no
key. If the owner chooses it, this supersedes #2157's approach; #2157 stays
open until he decides.

## The answer

**The keeper idea is sound, and it is smaller than #2157.** The coordinator's
logic is already built to run outside Cloudflare, and more than the idea
assumed: not only does `CoordinatorCore` import nothing from `node:`, the
whole Worker, Durable Object included, already runs under `workerd` on a box
in `worker/Containerfile`, which CI builds and drives on every change to the
bundle. A keeper is that container, made into a service on one of the
fleet's machines, with the minter beside it. Every feature that reads content
keeps working because the code that reads it is the same code, now on the
tenant's box. What is new is transport and operations: the relay, an
end-to-end channel, and what happens when a box at somebody's home is off.
That last is the honest cost. A Durable Object is always up; a keeper is as up
as the box it runs on. [Round 0](#round-0-run-on-15-december-2026) ran what one
Linux machine can run of this, and two things changed with it: the channel is
TLS 1.3, which every party already has, with no cryptography written here; and
no phone holds a key of the fleet's, so removing an admin rotates nothing.

## What was checked

The idea was that `CoordinatorCore` could run under Node. It can: the test
harness does exactly that (`test/helpers/node-coordinator.js`), and
`src/fleet/coordinator/core.js:1-13` says nothing in it imports from `node:`,
which `grep` confirms for `src/fleet/coordinator/`, `protocol/`, `push.js`,
`push-crypto.js`, `seal.js` and `minter/`. **But Node is the wrong runtime for
a keeper.** The harness calls itself "a test helper, not the product" and
lives outside the package boundary on purpose (lines 1-11); it persists its
own JSON file and has none of `worker/src/fleet-do.js`'s 4,207 lines of
storage, alarms, lifecycle and routing. Promoting it would make the second
implementation that `coordinator-deploy.md` says "must never" exist.

The right runtime is the one that already exists for self-hosters:
[`workerd`, as in the container](./coordinator-deploy.md#in-a-container-the-same-worker-on-a-box-you-own).
It runs the bundle `wrangler deploy` ships, with Durable Object storage on a
local disk. **Checked here on 15 December 2026, on a Linux x64 machine,
without a container:** the coordinator bundle and the minter bundle under one
bare `workerd serve`, the minter bound to the coordinator as `MINTER` the way
Cloudflare binds it. `/healthz` answered protocol 31, the minter served its
`/.well-known/fleetwright-minter` keys from its own storage, both wrote their
SQLite to a scratch directory, and the process sat at about 110 MB resident.
One snag: `workerd` takes every named export of a module as an entrypoint, so
the minter needs a two-line entry that re-exports only `default` and
`ClaudeLogins`. Nothing of the spike is committed.

What in the coordinator assumes Cloudflare, and what a keeper uses instead:

| Assumption | Where | On a keeper |
|---|---|---|
| Durable Object storage | `fleet-do.js` throughout, keys only: `storage.sql` appears nowhere in `fleet-do.js`, `minter.js` or `tenants-do.js` | the same, on local disk under `workerd`; because it is keys only, a full `storage.list()`, with the alarm beside it, is a complete snapshot ([Availability](#3-when-the-keeper-is-away)) |
| WebSocket hibernation and the heartbeat auto-response | `fleet-do.js:525-526`, `3735` | the same: `workerd` implements both |
| Alarms | `fleet-do.js:611`, `1035`, `3890` | the same |
| The minter, by service binding | `fleet-do.js:333-348`, `core.js:603` | the minter's own bundle in the same `workerd`, bound the same way (checked above) |
| Workers AI and its rate limit | `fleet-do.js:357`, `377`, `3982` | absent, so decide and routing are off, as on every fork |
| Email | `fleet-do.js:4029` | absent; invitations go by link ([Joining](#who-joins-and-how-they-learn-the-key)) |
| Sign-in rate limits | `worker.js`, guarded | the relay limits per fleet |
| The tenant directory | `tenants-do.js` | unused: a keeper is single mode, one fleet |
| `/install`, `/me`, `/mcp` served on the fleet's address | `worker.js:509-511`, `417`, `661` | served to the channel only ([Every feature](#4-every-feature)) |
| Push through a binding to push-apn-relay | `src/fleet/push.js` | through the relay, already sealed |
| Sentry, Workers Logs | `worker/src/sentry.js`, `fleet-do.js:3764` | the box's own journal; Sentry only with the tenant's own DSN |
| Installer says "no coordinator unit" | `install/install.sh:3972`, held by `test/packaged-installer.test.js:379` | reversed for the keeper, deliberately and only there |

## 1. The shape

```
phone   ──wss──▶ ┐                                   keeper (one of the fleet's machines)
machine ──wss──▶ ├─ relay.fltwrt.com ── spliced ──▶  keeper agent  ── TLS ends here
bridge  ──wss──▶ ┘  (opaque fleet id,                   │ loopback HTTP and WebSocket
                     no key)                             ▼
                                                     workerd: coordinator bundle + minter bundle
```

**The relay** is a Worker with one Durable Object per kept fleet, named by
the fleet's id. It never terminates the channel.

| Route | Who calls it | What it does |
|---|---|---|
| `POST /v1/fleets` | a founder's phone, with a fleet code from the operator's page | makes a fleet id and a one-time claim |
| `GET /v1/k/<fleet>` (WebSocket) | the keeper, signing the relay's challenge with its relay key | the keeper's control socket, hibernating |
| `GET /v1/c/<fleet>` (WebSocket) | a phone, a machine or a local bridge, with a pass the keeper signed | one channel; the relay asks the keeper on its control socket to dial `GET /v1/a/<fleet>/<id>`, and splices the two sockets frame for frame |
| `POST /v1/mail/<fleet>` | a machine, while the keeper is away | ciphertext sealed to the keeper, kept 7 days, 4 MiB a fleet; drained when the keeper returns |
| `PUT`, `GET /v1/snapshot/<fleet>` | the keeper and its followers; a restoring box with a claim the fleet's root signed | the encrypted state, in R2, the last three versions |
| `POST /v1/push/<fleet>` | the keeper | an envelope already sealed to a phone's push key, with its device token, handed to push-apn-relay with `scope` set to the fleet |
| `GET /v1/withdrawn` | any keeper | Sign in with Apple withdrawals of the last 30 days, as hashes of the subject |
| `GET /v1/status/<fleet>` | anyone with a pass | whether the keeper is connected, and since when |

**It stores** the fleet id, the fleet's root public key, the keeper's relay
public key, the mailbox, the snapshots, counters, and nothing else. No email,
no name, no roster, no session. **It sees** who connects, when, from which
address, and how much; [section 5](#5-what-the-relay-still-learns) is the
list.

**Passes** keep strangers from filling a fleet's mailbox or opening channels
in its name. The keeper signs each phone and machine a pass,
`{ fleet, tag, expires }`, with its relay key; the relay checks the signature
and limits channels per tag. Tags rotate daily, so the relay can count but
not follow one device from day to day.

**The keeper** is a machine of the fleet's that stays on: Linux on x64 or
arm64, or macOS, where `workerd` ships binaries (64-bit only, so not a 32-bit
Raspberry Pi OS). It runs two services beside its sidecar: `workerd` with both
bundles, its state under `/var/lib/fleetwright/keeper`, and the **keeper
agent**, a Node process from the host package that holds the relay's control
socket, ends each channel, and forwards what comes out to `workerd` on
loopback as ordinary HTTP and WebSocket requests. The coordinator sees the
same paths, headers and credentials it sees on Cloudflare, less Cloudflare's
own headers. The agent also routes `/.well-known/fleetwright-minter` to the
minter, which on Cloudflare is a route that runs before the coordinator. The
keeper's own sidecar connects on loopback. The agent is its own process, so
updating the sidecar does not drop the fleet.

**Which box** is the founder's choice when the fleet is made: the first line
the app shows installs a keeper. A GitHub runner never can be one (it ends),
and a pool's temporary machine should not be. A lasting machine, on its own
branches now and not on `main`, would make a good one. The app names the
keeper on Machines, and moving it is a planned move
([section 3](#who-the-keeper-is-and-who-may-move-it)).

**Machines and phones reach it** only through the relay by default, so the
path is the same at home and away. A machine's sidecar gains a relay transport
beside `src/fleet/host/transports/websocket.js` (it dials `/host/connect` at
`:144` and `:232`). Each app has one choke point for API calls
(`Fleet.swift:5354`, `Fleet.kt:5876`) and three sockets to the coordinator
(the pool relay, the console tunnel and the browse tunnel), and an answer
pressed on a notification, which the app sends in the background
(`FleetwrightApp.swift:444`); those are what change.

## 2. The channel, and how a client knows the keeper

### The construction

**The channel is TLS 1.3, run inside the WebSocket, with the keeper's key
pinned.** The first draft proposed Noise NK on P-256, a handshake written by
hand in three languages on a curve Noise does not list, and left TLS to Round
0, which [ran it](#round-0-run-on-15-december-2026). No handshake, cipher or
parity fixture is written for this design.

The keeper has an **identity key** K, ECDSA on P-256, in a self-signed
certificate that names nobody, and a **relay key** R that only the relay
knows. A client accepts a channel when the SHA-256 of the certificate's public
key is the one it holds for the fleet, and for no other reason: the Web PKI
says nothing about a keeper. The handshake authenticates the keeper and nothing
about the client, is forward secret, and takes one round trip. The client then
authenticates inside the channel exactly as it does today, a device credential
for a phone and the host key's proof for a machine, so no authentication code
in the coordinator changes. Inside TLS is ordinary HTTP: HTTP/2 where the
client has it, so a phone's API calls share one channel, and HTTP/1.1 for each
WebSocket.

| Party | How it runs TLS over the relay's frames | Run in Round 0 |
|---|---|---|
| Keeper agent, sidecar, bridge (Node) | `http2.createSecureServer({ allowHTTP1 })` and `tls.connect({ socket })`, handed a stream made of frames | yes |
| Android | OkHttp, unchanged, given a `SocketFactory` whose sockets are the relay's frames. OkHttp runs the platform's TLS over them, the pin is a trust manager, and HTTP/2, the pool and its WebSockets stay. About ninety lines, none of them cryptography. `SSLEngine` by hand also works, and is not needed | yes, on a JVM, with the app's OkHttp 5.5.1 |
| iOS | either swift-nio-ssl, Apple's, one package beside the swift-nio the app has, as one more handler in a NIO pipeline (WebSocket codec, a frames-as-bytes handler, `NIOSSLClientHandler` with a verification callback, NIOHTTP1); or no package at all, a loopback listener piped to the relay with `URLSession` doing its own TLS through it and the pin in the session delegate | no: that machine had no Swift toolchain. One macOS job decides |

What TLS costs that Noise did not:

- **A certificate.** K needs a self-signed X.509 wrapper, 379 bytes, made once
  on the box, with its `openssl` or about a hundred lines of DER: `node:crypto`
  cannot write one.
- **Padding moves up a layer.** None of the three stacks exposes TLS 1.3's
  record padding, and the relay can read past padding added outside TLS. So
  the agent and the clients fill the buckets of 1, 4, 16 and 64 KiB: a pad
  header on each request and answer, an envelope on each socket message.
- **One round trip on a new channel.** Noise NK can carry a request in its
  first message. TLS can only with early data, which Node and the JDK do not
  offer and which can be replayed.

What it gains: implementations other people audit and patch, HTTP/2,
resumption, and between two Node 24 ends a post-quantum key agreement
(X25519MLKEM768) nobody asked for.

| Considered | For | Against |
|---|---|---|
| **TLS 1.3 with a pinned key, inside the WebSocket** (recommended) | a standard, in each platform's own implementation; the relay stays on Workers with hibernation | the three costs above; iOS written and not yet compiled |
| Noise NK on P-256, by hand | one round trip fewer for a first request; padding in one place | three implementations of a handshake on a curve outside Noise's list, held equal by a fixture, in a product whose claim is that nobody else can read it |
| SSH inside the WebSocket | both apps ship an SSH client; pinning a host key is what SSH does; no certificate; channels multiplex | seven round trips to a first answer where TLS takes two, ten with a public key, and two for every request after (measured with `ssh2`); HTTP inside it is cleartext to OkHttp, which Android refuses without an exception; what it would buy, HTTP/2 already gives |
| TLS passthrough, routed by SNI on a TCP relay | phones keep `URLSession` and OkHttp, with pinning only | Workers cannot accept raw TCP, so the relay becomes a server the operator runs off Cloudflare |

### Who joins, and how they learn the key

K belongs to one keeper and changes when the keeper moves
([section 3](#who-the-keeper-is-and-who-may-move-it)). What a client is handed
is the hash of the fleet's **root**, which does not, and a client that does
not know a keeper's K asks it for the signed chain from the root before it
sends anything else. Every path puts the root into a client by a route the
relay does not carry, or proves the keeper with a secret the relay never held.

- **The founder.** The operator's page mints a **fleet code** for an invited
  person, with no address recorded in the system. In the app, Start a fleet
  takes the code and asks the relay for a fleet id and a claim. The app then
  shows the keeper's install line, composed on the phone: the installer from
  the GitHub release, its SHA-256 baked into the app's release and checked
  before it runs, and the relay, fleet id, claim, a one-time binding secret
  and `FLEETWRIGHT_FIRST_ADMIN` as environment variables. The box makes the
  root, K and R, spends the claim with R, and connects. The phone opens a
  channel, takes the key it is shown, and before sending anything else asks
  for a proof: an HMAC, keyed by the binding secret, over the fleet, the root
  and the key that channel ended on. A relay that ended the channel with its
  own key cannot make one. The phone pins, then signs in with Google or Apple
  through the channel. TLS 1.3's pre-shared keys are the textbook form of this
  step; swift-nio-ssl has them, and the JDK's and Android's TLS have no way to
  be given one.
- **A machine.** The keeper mints the pin or join token as today
  (`enrollment.js:484`, `join-tokens.js:334`) and returns the line over the
  channel, so the relay cannot change it. The line names the GitHub release
  with its hash, and adds `FLEETWRIGHT_RELAY`, `FLEETWRIGHT_FLEET` and
  `FLEETWRIGHT_FLEET_ROOT`. The sidecar pins the root. Pins and join tokens
  commit to no key, as before, and need not: the relay never sees them.
- **A runner or a pool's machine.** The same three values ride beside the
  ticket or the token the keeper already hands out. GitHub sees the hash of a
  public key in a workflow input.
- **A member.** An admin invites as today, which adds the address to who may
  sign in (`invites.js`: "an invite is not a credential"). What changes is the
  carrier: the admin shares a link from the share sheet,
  `https://fltwrt.com/j#<fleet>.<root>`, by any channel that is not ours. The
  part after `#` is never sent to a server. The app pins the root from it and
  signs in, and an old link still works after the keeper has moved.
- **A second phone.** Another of the person's devices shows the same link as a
  code to scan, or the keeper box prints it: `fleetwright keeper link`.
- **A lost phone.** Nothing to recover. A phone holds public keys it pinned
  and a credential an admin can revoke, and no secret of the fleet's, an
  admin's phone included
  ([section 3](#when-an-admin-is-removed-or-a-device-revoked)). This is the
  largest single saving over #2157, whose phones hold the keys that open the
  record and so need recovery words, re-wraps and an admin ceremony.

The holder join already has this shape: a phone-made secret, an HMAC over the
new party's key, and a coordinator that never had the secret
(`src/fleet/coordinator/holder-joins.js`).

### Signed intents and the minter

Machines learn which device keys are real from the minter
([`signed-intents.md`](./signed-intents.md#the-trust-root-is-the-minter-not-the-enrolment-pin)).
On a keeper the minter is the fleet's own, in the same `workerd`, with its own
signing key, and machines pin that key from the keeper through the channel. A
compromised keeper can therefore forge what a machine takes, which is the
self-hosting bound: the keeper is the tenant's box, and the operator is not in
the path at all.

## 3. When the keeper is away

### What people see

The relay knows only that the keeper's control socket closed, and when. A
phone opening a channel gets that, and the app says: "Your fleet's keeper,
`<machine>`, has been offline since 14:02. Sessions already running keep
running. Nothing new can start until it is back." What it showed last is shown
dimmed with its time, never as current (C-5). Commands wait on the phone, as
[`outbox.md`](./outbox.md) already does when the coordinator is unreachable;
the relay holds no intent, because a session that starts hours after it was
asked for is a surprise. Machines leave their events in the relay's mailbox,
sealed to a key in the keeper's state, and the keeper reads them when it
returns, so Activity has no gap. **Nobody is notified while the keeper is
away**, because the keeper writes the notifications. A later round could let
machines seal a "needs you" to their owners' push keys themselves; it is not
in this design.

### How the state survives

The keeper's state is two Durable Objects' keys, the coordinator's and the
minter's. A loopback-only route in each dumps every key with `storage.list()`,
and the alarm, and restores them. Because the objects are single-threaded, a
dump is consistent; because they hold keys only, it is complete. Round 0
[restored one](#round-0-run-on-15-december-2026).

- **Snapshots.** Every five minutes when anything changed, the agent dumps
  both, encrypts them under a key made for that snapshot alone (AES-256-GCM,
  the fleet id and version as additional data), and puts the result on the
  relay. That key is sealed, as `seal.js` already seals in three languages, to
  each **recipient**: every follower, and the recovery key. The seals ride in
  the snapshot's header. No phone is a recipient and nobody holds a standing
  state key; the first draft kept one, S, on every admin's phone for good.
- **The recovery key** is made on the keeper when the fleet is founded, shown
  once as a recovery code, on the founder's phone through the first channel
  and on the box's terminal, and then deleted from the box. A sealing key and
  a signing key are derived from its 32 bytes, and the signing key's public
  half is the fleet's **root**, the one thing every client pins. The app goes
  on asking until somebody has typed four of its words back.
- **K is not in a snapshot.** Each keeper makes its own and it never leaves
  the box. The first draft put it there, so whoever could open one old
  snapshot could be the keeper.
- **A follower** is a second machine that stays on, admitted by an admin like
  any box. It is a recipient, pulls each snapshot and keeps `workerd` stopped:
  a warm spare with the state and no authority.

### Who the keeper is, and who may move it

A client follows K through **epoch statements**: `{ fleet, epoch, K, R, time }`,
signed by the K of the epoch before or by the root. Nothing else moves a
fleet. The first draft had an admin's device sign them, so a removed admin's
phone could still name a keeper to any client that had not heard of the
removal. The relay holds the root's public half, checks the same statements,
and gives the control socket to the highest epoch. **A person still decides,
and the relay never does.**

- **A planned move.** Make `<machine>` the keeper is an admin's signed intent
  to the keeper, which snapshots, signs epoch e+1 for the new box's key,
  deletes its own and stops. Nothing is lost.
- **The keeper is gone.** Somebody with the recovery code moves the fleet: to
  a follower, which starts from the newest snapshot it holds, or to a new box,
  where `fleetwright keeper restore` fetches and opens it. The code is typed
  on that box or into the app, which signs the next epoch with it and forgets
  it. What was written after the last snapshot is gone: at most five minutes,
  and the app says which. A press alone is not enough, on purpose: a follower
  that took a phone's word would take a removed admin's, from a relay that had
  held back the snapshot saying they were removed.

**Split brain.** Every client carries the highest epoch it has seen, and
refuses a keeper presenting a lower one; machines remember it across restarts.
An old keeper that comes back and meets a higher epoch stops serving and
becomes a follower. Whatever it wrote while cut off is discarded, and the app
says so. The relay can route to the wrong keeper, but that keeper is the
fleet's own and clients refuse it, so the worst the relay does is deny
service. A keeper that was lost and not retired still holds a key that could
sign a rival epoch for a client that has not seen the real one; using it takes
that box's disk, which holds the whole fleet anyway. Automatic failover
without a person needs a quorum of at least three parties that are not the
relay; a fleet rarely has them, so it is [decision 3](#10-decisions-for-eli).

### When an admin is removed, or a device revoked

The case is a removed admin who kept the phone, working with whoever holds the
relay's storage.

- **What rotates: nothing, because a phone holds nothing.** Not a state key,
  not K, not a key that signs for the keeper. The keeper revokes the
  credential and the device key as it does today, and what the relay stores
  is as closed to that phone as it always was. No client pins anything again.
- **Unless they have seen the recovery code.** Then an admin asks the keeper
  for a new one: it makes a new recovery key, names the new root in an epoch
  statement signed by K, seals the next snapshot to it and shows the code
  once. A client that has not connected since still honours the old root, so
  with the relay's help the old code could name it a keeper. Keep the code
  with one person; it is the fleet.
- **What old snapshots become.** They open to the recovery key and the
  followers they were sealed to, and to nobody else for good. A follower that
  is retired is left out of the next one; one that was lost, not wiped, has
  the state as it was, so rotate what the vault holds.
- **Every admin's phone is lost.** With the keeper up, nothing is: admins are
  addresses, so a new phone signs in with the link from `fleetwright keeper
  link` on the box. With the keeper gone, the recovery code. With no code but
  a follower, the fleet is founded again from the follower's copy: a new root,
  and a new link or line for every client. With neither, the state is gone.

### Compared with today

| | Durable Object (today) | Keeper |
|---|---|---|
| Up | whenever Cloudflare is | whenever the box, its power and its network are |
| A deploy or update | evicts, reconnects in seconds | the same for a `workerd` restart; the OS's own reboots add minutes |
| Hardware lost | nothing lost | at most five minutes, from the newest snapshot and the recovery code; everything, if there is no follower and either the code or the snapshots are lost |
| Who notices | nobody needs to | an admin, told by the app, who needs the recovery code to move the fleet |
| Notifications while down | n/a | none |

## 4. Every feature

**Same**: unchanged code, now on the keeper. **Moved**: runs somewhere else.
**Changed**: works, differently. **Lost**: not offered to a kept fleet.

| Feature | Verdict | On a kept fleet |
|---|---|---|
| Sign-in and OIDC, emails, who may sign in | same | the phone's ID token goes through the channel; `oidc.js` fetches Google's and Apple's keys from the box. The operator never sees an address |
| Sign in with Apple withdrawals | changed | Apple posts to the operator's endpoint; the relay publishes hashes of withdrawn subjects and every keeper reads the whole list |
| Devices and signed intents | same | the trust root is the keeper's own minter ([above](#signed-intents-and-the-minter)) |
| Delegations | same | |
| Tasks, approvals, budgets | same | |
| Events and Activity | same | events from machines while the keeper is away arrive from the mailbox |
| Live Activities | same | numbers only already ([`push.md`](./push.md#live-activities)); tokens and updates go by the relay |
| Push composition | same, then changed | the keeper writes the text and seals it as today; a phone with no push key gets only "Something needs you. Open to see." instead of the clear text `push.js:184` sends now |
| Workers AI decide and routing | lost | no AI binding on a box. A model the fleet pays for, by a key in its vault, is a later design ([`decide.md`](./decide.md)) |
| Remote MCP on `/mcp` | changed | `fleetwright-mcp` on a person's computer (stdio, [`mcp.md`](./mcp.md)) gains the relay transport and works as today; an MCP client in somebody's cloud, claude.ai's connectors among them, cannot reach the keeper |
| `/me` in a browser | lost | a page the relay served could be the operator's. A later round could serve it from the keeper to `localhost` through the bridge |
| `/install` and the installer line | changed | the line names the GitHub release and its hash, and is composed on the keeper or the phone ([Joining](#who-joins-and-how-they-learn-the-key)) |
| The minter, the vault, Claude sign-in hand-off | moved | to the keeper, the same code; Claude renewal uses Claude Code's public client and needs no secret |
| The GitHub App key | stays the operator's | the keeper's minter has no App key, and without one mints nothing (`minter.js:966`); runners reach public code only. Either the operator's minter takes `/mint` on a narrow route checked against GitHub's job token, or the fleet brings its own App, which the minter already reads as `FLEETWRIGHT_GITHUB_APP_KEY` ([decision 4](#10-decisions-for-eli)) |
| GitHub and Cloudflare sign-in | changed | through the operator's sign-in relay, which `core.js:611` already supports for a coordinator that is not ours and which sees the token when it exchanges the code; or the paste route, which never leaves the fleet. The hand-back must end in the app, not a coordinator page |
| Invitation email from invites@fltwrt.com | lost | a link the admin shares; an email the operator sent could carry a key of the operator's choosing |
| Runner provisioning on GitHub | same | dispatch as today; mints as the App key row says |
| Hypervisor pools, holder joins, ready machines | same | |
| The operator's view and Look and fix | lost | by design; the operator's list shows a kept fleet as a relay row: its id, when made, whether its keeper is connected |
| Sentry and Workers Logs | changed | the keeper logs to its journal; Sentry only with the tenant's DSN. The operator loses crash reports from kept fleets, a real cost to supporting them |
| Export | same | `GET /api/tenant/export` from the keeper; the snapshot is the full backup |
| Egress (rounds 1 to 4, protocols 30 and 31, on `main`) | same | the machine's proxy and the record of sites; allowing a site stays a signed intent |
| Lasting machines (on branches, not `main`) | same once merged | and a good keeper or follower |
| Zero machines (a fleet of runners only) | lost | a kept fleet needs one machine that stays on |

#2157's inventory of the nine places the coordinator reads content
(`wordsFor`, `branchFor`, `parseOutcome`, size checks, the credential scan,
`told`, `memberBrief`, list rendering, profile summaries) is the list of what
keeps working here only because the keeper reads plaintext. None of it moves.

## 5. What the relay still learns

| What | Visible | Can it be reduced, and at what cost |
|---|---|---|
| That a fleet exists, its id, when it was made | yes | no |
| The keeper's address and when it is connected | yes | not by us; a tenant can put the keeper behind a VPN |
| Each client's address, when it connects, for how long | yes | no |
| How many clients, and which are machines (steady health rhythm) and which phones | yes | daily tags stop it following a device from one day to the next; a tag per connection would hide more, at the cost of limits per fleet rather than per device; the rhythm still shows the count |
| Sizes and timing of frames | yes, padded | padding ([section 2](#the-construction)) blurs sizes for some bandwidth; hiding timing needs cover traffic, which costs phones battery, so no |
| Push: device tokens, platforms, when | yes | no: Apple and Google take only a token, from whoever holds our credentials |
| Snapshot size and how often | yes, padded to whole MiB | no |
| Mailbox volume while the keeper is away | yes | no |
| Runner mints through the operator's minter | repository, GitHub account, job | yes, with the fleet's own App |
| GitHub and Cloudflare tokens at exchange | yes, through the sign-in relay | yes, with the paste route or the fleet's own OAuth apps |
| Emails, names, the roster, sessions, tasks, spend, budgets, approvals, content | **no** | |

#2157's coordinator kept emails, the roster, every session's state, spend,
budgets and work types in the clear, because it routed by them. Here none of
that leaves the keeper.

## 6. The trust bound

**A kept fleet is read by its keeper, its followers, its machines and its
members' apps, and by nobody else, as long as the apps and the host software
are the builds the operator published.** The operator can still publish a
different app or release, for everybody, in public, in a history Apple, Google
and GitHub keep; that is the line #2157 drew too, and nothing cryptographic
moves it. The installer is the one script fetched over the network, so its
hash is in the line and the line never passes through the relay unencrypted.

| The operator can | Option 1: the tenant's Cloudflare account | Option 2: blind relay | Option 3: #2157 |
|---|---|---|---|
| Read content | no; Cloudflare, as the account's platform, can | no | no |
| See emails, roster, session states, spend | no | no | yes |
| See who connects, when, sizes | no | yes | yes |
| Deny service | no, except by push and the sign-in relay | yes: drop, delay, withhold snapshots | yes |
| Serve code that runs at the moment it is used | only what the tenant deploys | no page, no script without a hash | `/me` and the signing page, reduced to metadata |
| Send a notification of its own | yes, as today ([`security.md`](./security.md) §4.10) | yes | yes |
| Reach repositories through the App key | yes | yes, unless the fleet brings its own App | yes |
| See GitHub and Cloudflare tokens at exchange | yes, unless pasted | yes, unless pasted | yes, and holds them |
| Publish different apps and releases | yes | yes | yes |

The relay's code will be in this repository and its address a setting, so a
tenant who will not trust ours can run their own.

## 7. Cost and rounds

One pull request per layer, opened together
([`CONTRIBUTING.md`](../CONTRIBUTING.md)); each round whole across the layers
it touches ([`CLAUDE.md`](../CLAUDE.md), "A feature ships whole"). Sizes are in
**egress rounds**: Egress R4 (#2165 to #2169) was about 3,000 lines across
five pull requests.

| Round | What a person gets | Layers | Size |
|---|---|---|---|
| **0, spike, nothing merged** | nothing yet; the unknowns answered, [the Linux half done](#round-0-run-on-15-december-2026) | scratch only | a few days |
| **1, a kept fleet** | make a fleet with a code, a keeper, machines, phones through the relay, sessions, tasks, notifications, the keeper-away screen | relay Worker, coordinator (keeper mode: sealed-only push through the relay, the line with the hash, no mailer), host (keeper agent, `workerd` in the release, the installer's keeper unit, the relay transport), iOS, Android, docs | about 2 |
| **2, it survives** | sealed snapshots, the recovery code, a follower, restore on a new box, epoch statements, moving the keeper from both phones | relay, host, iOS, Android, docs | about 1.5 |
| **3, the edges** | runners minted for (the narrow route, or the fleet's App), GitHub and Cloudflare sign-in ending in the app, `fleetwright-mcp` over the channel, the machine mailbox, Apple withdrawals | worker and minter, host, iOS, Android, docs | about 1 |
| **4, the claim** | the privacy page, store text, the app saying how the fleet is kept with each line backed by a check it made; the operator's page makes kept fleets for others | coordinator, iOS, Android, docs | about 0.5 |

About five egress rounds in all, half a round less than the first draft
because the channel is no longer written by hand. #2157 is seven rounds, each
touching every layer and most changing what the coordinator and both apps
render; by the same measure it is roughly twice this.

**Reused as it is:** `CoordinatorCore` and the rest of
`src/fleet/coordinator/`, `fleet-do.js`, `worker.js`, `minter.js` and
`src/fleet/minter/`, the `workerd` configuration and `container-smoke.sh` as
the keeper's test bed, `push-crypto.js`, `seal.js`, `oidc.js`, the phones'
outbox, the holder join's shape, the sign-in relay, push-apn-relay.

**New:** the relay Worker and its object; the glue that hands each platform's
own TLS the relay's frames, and the padding above it; the keeper agent and
unit, and `workerd` (about 150 MB unpacked) in the release; the sidecar's
relay transport; each app's channel at its two choke points, three sockets and
the notification answer; the founder, link, recovery-code and move-the-keeper
screens; the dump and restore routes; sealed snapshots and epoch statements.

## Round 0, run on 15 December 2026

What one Linux x64 machine could run, it ran: Node 24.22.3, OpenJDK 21, and
`workerd` from `worker/node_modules`. Nothing is committed. The code, and a
README that runs it again, are in `blind-relay-spike/` in the scratch
directory beside this branch's worktree. Loopback hides the network, so a time
below is what the code costs, and round trips are counted on their own.

| Run | Result |
|---|---|
| **TLS 1.3 through a relay that only splices.** A Node relay with section 1's three socket routes, a Node agent ending TLS with a P-256 key, a loopback server behind it | the handshake is one round trip and the request leaves with the client's Finished, so the first answer comes on the second, resumed or not. A wrong pin is refused before anything is sent. HTTP/1.1, HTTP/2 with twenty calls at once on one channel, and a WebSocket left idle for 20 s ran inside. Over 3,000 requests the channel added 0.7 ms at the median (0.10 ms direct, 0.79 ms through). A new channel cost 4.3 ms, 3.6 ms resumed |
| **Android's side, by hand.** `SSLEngine` on a JVM, over the frames of the JDK's WebSocket, against the Node agent | the same handshake, resumed on its second channel with no second key check, a WebSocket inside. 28 ms to a new channel's first answer, 21 ms resumed |
| **Android's side, as it would ship.** OkHttp 5.5.1 with a `SocketFactory` of frame-backed sockets | HTTP/2 over TLS 1.3, twenty calls on one channel, a 200 kB POST back intact, a WebSocket on a second, resumed channel, a wrong pin refused. 1.35 ms a request at the median |
| **SSH on the same relay.** `ssh2` at both ends, the host key pinned, a direct-tcpip channel to loopback | the first answer on the seventh round trip with no user authentication, on the tenth with a public key, and two for every later request. A stack that pipelined could reach about five, and none of the three promises to |
| **First contact.** Section 2's HMAC proof | accepted from the real agent; refused from one that ended the channel with another key and did not have the secret |
| **A new channel on a slow path.** The relay holding each frame 50 ms on the phone's side and 10 ms on the keeper's | the handshake in 145 ms and the answer 126 ms after: two round trips of 120 ms, and 20 ms for the keeper to dial back. At 150 ms to the relay, 0.66 s for the two |
| **Restore really restores.** Both bundles under one bare `workerd`, dump and restore on loopback sockets of their own. Keeper A given an admin signed in through a stub issuer, a box enrolled with `fleetwright-sidecar`, a pending pin, a pending join token, a task, a held socket; both objects dumped (24 keys and 2, 3.9 kB); the dumps put into a `workerd` with empty storage at the same address | on B the credential from A worked with no sign-in; the box was known by its key and held its socket again without enrolling; the task was there word for word; the pin and the join token spent, and the pin spent on A stayed spent; the minter's keys were byte for byte A's; A's alarm, restored to the millisecond, fired with nobody connected and armed its next pass |
| **The relay stand-in at size.** One keeper, 50 sidecars each sending a 2 KiB health frame every 15 s and a heartbeat every 20 s, five phones asking every 2 s, three minutes | 15 frames a second, 0.2% of one core, 71 MiB resident, 10 more than idle. A heartbeat back in 1.2 ms at the median, 4.3 ms at the 95th percentile; a phone's GET in 3.9 ms through the relay, 0.8 ms direct. The clock run a hundred times fast: 980 frames a second for 7% of a core. 500 sidecars: 97 MiB |

**What the runs found that the design had not said.** A resumed handshake
shows Node no certificate, so a client stores the pin with the ticket. The
alarm is not a key, so a dump of every key loses it. A restored object answers
from what it loaded before the restore, and the same credential got 401, until
`workerd` restarts. The minter stores a value holding `undefined`, which JSON
drops, so the dump needs a tagged encoding. Conscrypt layers TLS over a given
socket with its engine and that socket's streams (`OpenSSLSocketFactoryImpl`),
which is why a phone should do what the JVM did; no device has shown it.

**An answer pressed on a notification** always opens a new channel. TCP, TLS
and the upgrade reach the relay in three round trips, and the handshake and
the request make five, where today is three. Resumption changes neither count.
From the slow-path row, that is about 0.6 s on a good link and 1.6 s on a poor
one, which fits.

**iOS was not run:** that machine has no Swift toolchain. Both shapes are
written from swift-nio-ssl's source and Apple's documentation, and the source
settled two things. The pin callback is never called when verification is set
to none, and nothing in it resumes a client's session, which costs a signature
check and no round trip. The job that proves them: on a macOS runner, start
the Node relay and agent, build both sketches, GET `/healthz` through each,
fail on a wrong pin, and print the stripped binary with and without `NIOSSL`,
a size nobody has measured for this app.

**A Worker will differ from the stand-in, and that run does not say how.**
There every frame is an event that wakes the object, an object has a soft
limit of 1,000 requests a second, and incoming messages are billed at twenty
to one: about $0.30 a month for the fleet above, by Cloudflare's price list.
The heartbeat the runtime answers today without waking the coordinator is,
inside TLS, a frame the relay has to carry. The next check is the relay as a
Worker under local `workerd` with hibernation, for order across a wake and
what a wake costs, and then one deployed, with the owner's say, for the
network.

| Still unknown | What settles it |
|---|---|
| iOS's channel, and the seconds iOS gives an app in the background | the macOS job, then a throwaway build that answers a notification through the channel |
| OkHttp's socket factory on a phone | the same throwaway build on Android 11, the app's floor, and on a current one |
| The relay on Workers | the two checks above |
| The keeper on small boxes: 150 MB on disk, about 110 MB resident, 64-bit only | bare `workerd` on a Raspberry Pi 5 and a Mac, then `container-smoke.sh`'s steps. Not run |
| A snapshot of a large fleet | dump a keeper whose event ring is full, and time it |
| How often a home box is down | after Round 1, a keeper for a shadow fleet on the owner's own box for two weeks, its uptime read from the relay |
| OAuth that ends in the app | Round 3, behind the paste route, which already works |

## 8. `bbb`, and people who host their own

**`bbb` stays as it is**, on the hosted coordinator, with every feature it
has, decide and `/me` included. Unlike #2157, it could become kept later
without becoming a new fleet: the keeper holds the same objects in the same
shape, so its object's keys can be dumped (it is the owner's own fleet, so
the operator reading it changes nothing) and restored into a keeper, and its
clients moved with a signed move, as `relocate` is built to move them to
`fltwrt.com`.
That is possible, not planned.

**Single-fleet self-hosters are untouched.** The container they run is the
keeper's runtime, and the keeper gives them a coordinator with no domain, TLS
proxy or Cloudflare account, through our relay or their own.

## 9. Side by side

| | 1: the tenant's Cloudflare account | 2: blind relay | 3: #2157 |
|---|---|---|---|
| Who can read | the fleet, and Cloudflare as platform | the fleet only | the fleet only |
| Zero signup | lost: a Cloudflare account, a deploy, and updates the tenant applies | kept: a code and a sign-in, plus one machine that stays on | kept |
| Features lost | Look; invitation email without a domain of theirs | decide and routing, `/me`, cloud MCP clients, invitation email, Look, fleets with no permanent machine | decide and routing, `/me`, `/mcp`, server-written push, invitation email reduced |
| Availability | Cloudflare's | the keeper box's, with manual failover | Cloudflare's |
| Build size | small: the Deploy button exists; push needs an invite per tenant | about 5 egress rounds | about 11, by the same rough measure |
| Ongoing cost to the operator | almost none; support for deploys we cannot see | a relay at cents a fleet a month; support for boxes we cannot see | today's: an object a fleet, cents a month |

## 10. Decisions for Eli

1. **The blind relay instead of #2157.** *Recommended: yes.* Round 0's Linux
   half passed; the iOS job and the relay as a Worker are left, and can change
   a detail, not the shape. #2157 is then superseded, and closing it is yours.
2. **The channel.** *Recommended: TLS 1.3 with the keeper's key pinned, inside
   the WebSocket, the relay on Workers. Noise is withdrawn.* Each platform runs
   its own TLS and nothing cryptographic is written here. On iOS, the loopback
   bridge if it holds up in the background, since it adds no package and keeps
   `URLSession`, and swift-nio-ssl if it does not. SSH and TLS passthrough are
   the other options; [section 2](#the-construction) says why not.
3. **Failover.** *Recommended: a person with the recovery code moves the
   fleet, nothing is automatic, and no phone's press is enough by itself.*
   The cost is finding the code on the day the keeper dies. The other options
   are a follower that takes over on an admin's press, which is one button and
   lets a removed admin and the relay together bring back the fleet as it was
   before the removal; or a follower allowed in advance to take over after a
   set time, which brings back the risk of two keepers writing.
4. **The GitHub App key.** *Recommended: kept fleets may mint through the
   operator's App on a narrow route, named outside the claim on the privacy
   page, and may bring their own App to be wholly outside it.* The other
   option is requiring their own App, which keeps the claim whole and makes
   runners a setup step.
5. **Every new hosted fleet kept.** *Recommended: yes, as you said, with the
   app telling a founder before anything else that a fleet needs one machine
   that stays on; `bbb` unchanged.* The other option is offering hosted fleets
   the operator can read beside kept ones, for people with no such machine.
