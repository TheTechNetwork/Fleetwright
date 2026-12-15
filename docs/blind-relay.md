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
end-to-end channel in three implementations, and what happens when a box at
somebody's home is off. That last is the honest cost. A Durable Object is
always up; a keeper is as up as the box it runs on.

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
| Durable Object storage | `fleet-do.js` throughout, keys only: `storage.sql` appears nowhere in `fleet-do.js`, `minter.js` or `tenants-do.js` | the same, on local disk under `workerd`; because it is keys only, a full `storage.list()` is a complete snapshot ([Availability](#3-when-the-keeper-is-away)) |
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
machine ──wss──▶ ├─ relay.fltwrt.com ── spliced ──▶  keeper agent  ── Noise ends here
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
| `PUT`, `GET /v1/snapshot/<fleet>` | the keeper and its followers; a restoring box with a claim an admin's phone made | the encrypted state, in R2, the last three versions |
| `POST /v1/push/<fleet>` | the keeper | an envelope already sealed to a phone's push key, with its device token, handed to push-apn-relay with `scope` set to the fleet |
| `GET /v1/withdrawn` | any keeper | Sign in with Apple withdrawals of the last 30 days, as hashes of the subject |
| `GET /v1/status/<fleet>` | anyone with a pass | whether the keeper is connected, and since when |

**It stores** the fleet id, the keeper's relay public key, the mailbox, the
snapshots, counters, and nothing else. No email, no name, no roster, no
session. **It sees** who connects, when, from which address, and how much;
[section 5](#5-what-the-relay-still-learns) is the list.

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
keeper on Machines, and moving it is a planned takeover
([Failover](#failover)).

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

The keeper has a long-lived **identity key** K, ECDH on P-256, that every
client pins, and a **relay key** R, ECDSA on P-256, that only the relay
knows. A channel is **Noise NK**: the client knows K before it starts,
authenticates the keeper and nothing about itself, and the two derive
forward-secret session keys in one round trip. The client then authenticates
inside the channel exactly as it does today, a device credential for a phone
and the host key's proof for a machine, so no authentication code in the
coordinator changes. The first contact, before a client has K, is **Noise
NNpsk0** with a one-time secret from a line or link the relay never saw; the
keeper sends K inside it and the client pins it. Frames are padded to 1, 4, 16
and 64 KiB, and split below 64 KiB, Noise's limit on one message.

The primitives are the ones `push-crypto.js` and `seal.js` already run in
WebCrypto, CryptoKit and the JCA: P-256, HKDF-SHA-256, AES-256-GCM. Neither
construction fits by itself. Both are one-shot seals to a static key, with no
session and no forward secrecy for the keeper's replies, and building a
channel out of them would be reinventing Noise NK less carefully.
Noise does not list P-256 among its curves, so the name is ours
(`Noise_NK_P256_AESGCM_SHA256`); the handshake state machine is written with
the curve swappable and checked against Noise's published vectors on
Curve25519 in the JavaScript implementation, and the three implementations
are held together with a parity fixture, as `seal.js` is today
(`test/fixtures/parity/`).

| Considered | For | Against |
|---|---|---|
| **Noise NK over a WebSocket on Workers** (recommended) | every party has the primitives; the relay stays on Cloudflare with hibernation; standard pattern | three hand implementations, a curve outside Noise's list |
| TLS 1.3 with a pinned key, inside the WebSocket | a standard everyone audits; Node and Android can run TLS over a byte stream | whether iOS can, with its own TLS, over something that is not a socket, is not established here. Round 0 finds out; if it can, this wins |
| TLS passthrough, routed by SNI on a TCP relay | phones keep `URLSession` and OkHttp, with pinning only | Workers cannot accept raw TCP, so the relay becomes a server the operator runs off Cloudflare |

### Who joins, and how they learn the key

Every path puts K into a client by a route the relay does not carry, or proves
it with a secret the relay never held.

- **The founder.** The operator's page mints a **fleet code** for an invited
  person, with no address recorded in the system. In the app, Start a fleet
  takes the code and asks the relay for a fleet id and a claim. The app then
  shows the keeper's install line, composed on the phone: the installer from
  the GitHub release, its SHA-256 baked into the app's release and checked
  before it runs, and the relay, fleet id, claim, a one-time binding secret
  and `FLEETWRIGHT_FIRST_ADMIN` as environment variables. The box makes K and
  R, spends the claim with R, and connects. The phone opens NNpsk0 with the
  binding secret, receives K, pins it, then signs in with Google or Apple
  through the channel. The relay sees a claim spent and a channel opened.
- **A machine.** The keeper mints the pin or join token as today
  (`enrollment.js:484`, `join-tokens.js:334`) and returns the line over the
  channel, so the relay cannot change it. The line names the GitHub release
  with its hash, and adds `FLEETWRIGHT_RELAY`, `FLEETWRIGHT_FLEET` and
  `FLEETWRIGHT_KEEPER_KEY`. The sidecar pins K. Pins and join tokens commit to
  no key, as before, and need not: the relay never sees them.
- **A runner or a pool's machine.** The same three values ride beside the
  ticket or the token the keeper already hands out. GitHub sees a public key
  in a workflow input.
- **A member.** An admin invites as today, which adds the address to who may
  sign in (`invites.js`: "an invite is not a credential"). What changes is the
  carrier: the admin shares a link from the share sheet,
  `https://fltwrt.com/j#<fleet>.<K>`, by any channel that is not ours. The part
  after `#` is never sent to a server. The app pins K from it and signs in.
- **A second phone.** Another of the person's devices shows the same link as a
  code to scan, or the keeper box prints it: `fleetwright keeper link`.
- **A lost phone.** Nothing to recover. A phone holds a public key it pinned
  and a credential an admin can revoke, and no secret of the fleet's. This is
  the largest single saving over #2157, whose phones hold the keys that open
  the record and so need recovery words, re-wraps and an admin ceremony.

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
sealed to K, and the keeper reads them when it returns, so Activity has no
gap. **Nobody is notified while the keeper is away**, because the keeper
writes the notifications. A later round could let machines seal a "needs you"
to their owners' push keys themselves; it is not in this design.

### How the state survives

The keeper's state is two Durable Objects' keys, the coordinator's and the
minter's. A loopback-only route in each dumps every key with `storage.list()`
and restores them. Because the objects are single-threaded, a dump is
consistent; because they hold keys only, it is complete.

- **Snapshots.** Every five minutes when anything changed, the agent dumps
  both, encrypts them with a **state key** S (AES-256-GCM, the fleet id and
  version as additional data), and puts the result on the relay. S is held by
  the keeper, its followers and every admin's phone (Keychain, Keystore), and
  the keeper can print it once as a recovery code. K and R are inside the
  snapshot, so a restored keeper is the same keeper to every client: nothing
  is pinned again.
- **Restoring on a new box.** An admin's phone shows a restore line. The new
  box connects to a restore slot on the relay; the phone opens NNpsk0 with the
  line's secret, sends S and an epoch certificate (below), and the box fetches
  the newest snapshot, opens it and starts. What was written after that
  snapshot is gone: at most five minutes, and the app says which.
- **A follower.** A second machine that stays on, admitted by an admin like
  any box, receives S, pulls each snapshot and keeps `workerd` stopped. It is
  a warm spare, not a replica.

### Failover

**An admin decides, on a phone; the relay never does.** An **epoch
certificate** is `{ fleet, epoch, keeper instance, time }`, signed by an
admin's device signing key, the Secure Enclave or StrongBox key that already
signs intents. The keeper sends every client the list of admin device keys
inside the channel, where only the holder of K could have written it, and
the client keeps it. Make `<follower>` the keeper signs epoch e+1
for the follower, which starts from the newest snapshot. A planned move is the
same press with the old keeper still up; it snapshots first, so nothing is
lost.

**Split brain.** Every client carries the highest epoch it has seen in its
handshake, and refuses a keeper presenting a lower one; machines remember it
across restarts. An old keeper that comes back and meets a higher epoch stops
serving and becomes a follower. Whatever it wrote while cut off is discarded,
and the app says so. The relay can route to the wrong keeper, but that keeper
is the fleet's own and clients refuse it, so the worst the relay does is deny
service. Automatic failover without a person needs a quorum of at least three
parties that are not the relay; a fleet rarely has them, so it is
[decision 3](#10-decisions-for-eli).

### Compared with today

| | Durable Object (today) | Keeper |
|---|---|---|
| Up | whenever Cloudflare is | whenever the box, its power and its network are |
| A deploy or update | evicts, reconnects in seconds | the same for a `workerd` restart; the OS's own reboots add minutes |
| Hardware lost | nothing lost | at most five minutes, from the snapshot and S, which every admin's phone holds; everything, if no snapshot or no copy of S survives |
| Who notices | nobody needs to | an admin, told by the app, who presses one button |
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
| Sizes and timing of frames | yes, padded | padding (above) blurs sizes for some bandwidth; hiding timing needs cover traffic, which costs phones battery, so no |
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
| **0, spike, nothing merged** | nothing yet; the unknowns below, answered | scratch only | a few days |
| **1, a kept fleet** | make a fleet with a code, a keeper, machines, phones through the relay, sessions, tasks, notifications, the keeper-away screen | relay Worker, coordinator (keeper mode: sealed-only push through the relay, the line with the hash, no mailer), host (keeper agent, `workerd` in the release, the installer's keeper unit, the relay transport), iOS, Android, docs | about 2.5 |
| **2, it survives** | snapshots, S on admins' phones, restore on a new box, a follower, epochs, takeover on both phones | relay, host, iOS, Android, docs | about 1.5 |
| **3, the edges** | runners minted for (the narrow route, or the fleet's App), GitHub and Cloudflare sign-in ending in the app, `fleetwright-mcp` over the channel, the machine mailbox, Apple withdrawals | worker and minter, host, iOS, Android, docs | about 1 |
| **4, the claim** | the privacy page, store text, the app saying how the fleet is kept with each line backed by a check it made; the operator's page makes kept fleets for others | coordinator, iOS, Android, docs | about 0.5 |

About five and a half egress rounds in all. #2157 is seven rounds, each
touching every layer and most changing what the coordinator and both apps
render; by the same measure it is roughly twice this.

**Reused as it is:** `CoordinatorCore` and the rest of
`src/fleet/coordinator/`, `fleet-do.js`, `worker.js`, `minter.js` and
`src/fleet/minter/`, the `workerd` configuration and `container-smoke.sh` as
the keeper's test bed, `push-crypto.js`, `seal.js`, `oidc.js`, the phones'
outbox, the holder join's shape, the sign-in relay, push-apn-relay.

**New:** the relay Worker and its object; Noise in three languages with a
parity fixture; the keeper agent and unit, and `workerd` (about 150 MB
unpacked) in the release; the sidecar's relay transport; each app's channel
at its two choke points, three sockets and the notification answer; the
founder, link, restore and takeover screens; the dump and restore routes;
epoch certificates.

### The riskiest unknowns, retired cheaply first

| Unknown | How Round 0 retires it |
|---|---|
| **The phones' channel.** Every request through a handshake, including an answer pressed on a notification, sent in the few seconds iOS gives an app in the background | the handshake in CryptoKit and the JCA against the JavaScript responder from one fixture; a throwaway build routing `Fleet.swift:5354` through it; and whether iOS can run TLS over the socket instead ([decision 2](#10-decisions-for-eli)) |
| **The keeper on small boxes.** 150 MB on disk, about 110 MB resident idle (measured above), 64-bit only | the same bare `workerd` on a Raspberry Pi 5 and a Mac, then `container-smoke.sh`'s steps against it |
| **Restore really restores.** Alarms, in-memory maps rebuilt from storage, the minter's keys | dump a populated keeper, restore into a fresh `workerd`, and run the container smoke's checks against the copy |
| **The relay on Workers at size.** Message rates through one object, latency added by a hop and a handshake | a Node stand-in for the relay on this machine first, then the Worker under `wrangler dev`, with fifty sidecars |
| **How often a home box is down.** Not knowable from here | after Round 1, a keeper for a shadow fleet on the owner's own box for two weeks, its uptime read from the relay |
| **OAuth that ends in the app.** The hand-back now ends at a coordinator page | Round 3, behind the paste route, which already works |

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
| Build size | small: the Deploy button exists; push needs an invite per tenant | about 5.5 egress rounds | about 11, by the same rough measure |
| Ongoing cost to the operator | almost none; support for deploys we cannot see | a relay at cents a fleet a month; support for boxes we cannot see | today's: an object a fleet, cents a month |

## 10. Decisions for Eli

1. **The blind relay instead of #2157.** *Recommended: yes, once Round 0
   passes.* #2157 is then superseded, and closing it is yours.
2. **The channel.** *Recommended: Noise NK over P-256 inside a WebSocket, the
   relay on Workers, unless Round 0 shows both phones can run TLS 1.3 over the
   socket with their own TLS, in which case TLS.* The other option is TLS
   passthrough on a relay the operator runs off Cloudflare, which leaves the
   phones' networking untouched and adds a server.
3. **Failover.** *Recommended: an admin presses it; nothing automatic.* The
   other option is an admin signing in advance that a follower may take over
   after a set time, which brings back the risk of two keepers writing.
4. **The GitHub App key.** *Recommended: kept fleets may mint through the
   operator's App on a narrow route, named outside the claim on the privacy
   page, and may bring their own App to be wholly outside it.* The other
   option is requiring their own App, which keeps the claim whole and makes
   runners a setup step.
5. **Every new hosted fleet kept.** *Recommended: yes, as you said, with the
   app telling a founder before anything else that a fleet needs one machine
   that stays on; `bbb` unchanged.* The other option is offering hosted fleets
   the operator can read beside kept ones, for people with no such machine.
