# Auth and host join, reconsidered

Written after the question "are we doing this backwards, and would some of it
be better done with dependencies". The answer to the first is *mostly no, and
the part that is backwards is not the part it looks like*; the answer to the
second is *yes, in two places, one option held open, and no in the rest*, and
the reason the list is shorter than a first reading suggests is a decision
recorded partway down: **the coordinator runs on Cloudflare, or in a container
of the same Worker, and nowhere else.** This note says which, with the
evidence, and ends with an order to do it in.

It is an assessment before a rework, in the same spirit as
[`identity.md`](./identity.md) and [`trust.md`](./trust.md): a decision written
down so the code that follows can be checked against it.

## What is actually here

Four kinds of credential, each answering a different question, none of them
shared. There was a fifth, a shared admin token for whoever deployed the
coordinator; it was removed on 10 December 2026, and a person with no phone
now signs in at `/me` in a browser:

| who | proves it with | issued by | lives |
|---|---|---|---|
| a person on a phone or in a browser | an Apple or Google **ID token**, once | the provider | spent on exchange (`spent-tokens.js`) |
| that person's **device** afterwards | `fwk_…` bearer credential | `/api/session`, or the MCP `/oauth/token` | until revoked; never expires |
| a **host** | ECDSA P-256 keypair, signs an HMAC nonce per connection | the host itself; admitted by a 6-digit pin | until revoked; 30-day tombstone |
| a **GitHub Actions runner** | GitHub's OIDC job token plus a `fwt_` ticket or `fwr_` token | GitHub, and `provision` | retired on disconnect |

The coordinator holds no password, no refresh token and no session secret. What
it does hold is hashes of the `fwk_` secrets, host public keys, spent ID-token
hashes, pins in plain text for ten minutes, and MCP client registrations.

The shape is right and it is mainstream: federated identity for people, a key
per machine, a short-lived human-carried secret to bind the two, and a public
edge that relays but never reads. Nothing below argues with it.

### What is hand-rolled, by size

| piece | lines | what a library would normally do here |
|---|---|---|
| two route tables, `server.js` + `fleet-do.js` (+ `worker.js` front door) | ~1500 + ~1250 + ~600 | nothing: the answer is one coordinator, not a shared router (see the decision below) |
| MCP OAuth 2.1 authorization server: `mcp/oauth.js`, `mcp/routes.js`, `authorize-page.js` | ~760 | RFC 7591 / 8414 / 9728 / 7636 |
| outbound OAuth client for GitHub and Cloudflare: `coordinator/oauth.js`, `host/pkce.js` | ~500 | RFC 6749 + PKCE + token-response validation |
| ID-token verification: `oidc.js` | ~340 | already `jose`; discovery still by hand |
| WebSocket framing: `ws.js` | ~470 | RFC 6455 client and server — **gone** (round 9): the dial is Node's own `WebSocket`, the accept side is a test harness |
| MCP stdio + HTTP transport: `mcp/server.js`, `mcp/http.js` | ~1100 | JSON-RPC framing, Streamable HTTP |
| host identity and nonces: `crypto.js`, `hosts.js` | ~600 | nothing standard fits; see below |

The single runtime dependency is `jose`, taken for ID tokens because JWT
verification is "the canonical place where being *nearly* right has produced
CVEs for a decade, and its failure mode is silent acceptance"
([`dependencies.md`](./dependencies.md)). That sentence is the test everything
below is held to.

## Is it backwards?

Three places where the ordering *looks* wrong, and what is actually true of each.

### The pin flows from the fleet to the box, not the other way

`agent-fleet-sidecar enrol 123456`: somebody already in the fleet mints a code,
a human carries it to the machine, the machine spends it. The other direction,
where the box shows a code and a signed-in person approves it, is RFC 8628, and
it feels more natural because every CLI does it now.

**Keep the direction.** [`connectors.md`](./connectors.md) already rejected
device flow for the Claude connector on the phishing argument, and it holds
harder here: an approval screen for "a machine called `build-3` wants to join"
is exactly what an attacker's machine would also produce, and the screen is not
lying. A pin the *admitter* generates binds the admission to an action the
admitter started. That is the property [`trust.md`](./trust.md)'s "pin the
first device out-of-band" idea depends on, and reversing the flow would spend
it for a nicer install script.

What *is* backwards is one step earlier, and it is ergonomic rather than
structural:

- The documented first pin is minted with `curl … -H "authorization: Bearer
  $AGENT_FLEET_API_TOKEN"`, so the break-glass token is on the happy path of
  every fresh fleet. Beta finding G1 (#332) is this.
- The installer knows which coordinator it is joining (`/install` sets
  `AGENT_FLEET_COORDINATOR_URL`, and "curling a coordinator IS joining that
  coordinator") and then stops to ask for a pin from somewhere else.
- `ROADMAP.md` §"spin up a box, install, register, go" already has the fix in
  one line: *the pin is the answer; the command could carry it and enrol
  unattended*.

So the order that should be documented and built for is: deploy, set the
allowlist, **sign in on a phone** (first person in is admin, already true),
mint a pin **in the app**, and the app hands back a one-line install command
with the pin in it. The admin token becomes what its own description says it
is, break-glass, and leaves the tutorial.

### Two coordinators, one design, two route tables

`server.js` and `fleet-do.js` each carry the same ~30 routes by hand, and
`openapi.test.js` plus `parity.test.js` exist because five parity bugs reached a
branch before they did. That is the single largest hand-rolled thing in the
repository and the one that costs on every feature: a route is written twice,
its auth gate twice, its body parsing twice, its error shape twice, and the
tests are what keep them from drifting.

This is not what "transport swap" was meant to mean. `core.js` is shared; the
HTTP layer around it is duplicated. The first draft of this note reached for a
router that runs identically on Node and Workers so the table would be written
once. The decision below makes that unnecessary: there is going to be one
coordinator, so there is going to be one table.

## Decision: the coordinator runs on Cloudflare, or in a container of the same thing

**The Node coordinator stops being part of the package.** A fleet's coordinator
is the Worker, deployed to Cloudflare per
[`coordinator-deploy.md`](./coordinator-deploy.md); the one alternative worth
allowing is the *same Worker* run under `workerd` in a container, for whoever
cannot or will not have a Cloudflare account. What is not offered any more is
"run the coordinator on this box" as a plain Node service.

The repository is already most of the way there and says so in its own
comments: a release ships no coordinator (`host-release.yml`, and `install.sh`
retires a leftover local unit on a packaged box), the Worker is what production
runs, and `server.js` describes itself as the design "running somewhere you can
put a breakpoint in". What remains is to stop *offering* it, and then to stop
carrying it.

What goes with it, in order of how much it is used:

| thing | today | after |
|---|---|---|
| `bin/agent-fleet-coordinator`, `install/agent-fleet-coordinator.*`, installer step 5c and the "Run the coordinator on this box?" question | offered on every checkout install | removed; the installer asks for a coordinator URL, full stop |
| `src/fleet/coordinator/server.js` (~1500 lines) | shipped, and the in-process harness for 13 test files | `test/helpers/node-coordinator.js`, outside the package boundary; deleted once those tests drive the Worker under workerd the way `live.test.js` and `parity.test.js` already do |
| `src/fleet/apns-node.js` | Node coordinator only | `test/helpers/apns-node.js`, beside it |
| `src/fleet/ws.js` | the Node coordinator's accept side and the sidecar's dial | **gone.** The accept side is `test/helpers/ws-server.js`, harness-only; the dial is Node's own `WebSocket`, which takes the proof headers, and the ping it lacks is the heartbeat frame in `protocol/heartbeat.js` (round 9) |
| `openapi.test.js`, `parity.test.js` | drift detectors between two implementations | conformance tests of one |
| `docs/coordinator.md` "there are two of it" | the design | history, kept as such |

**The container option needs one proof before it is promised.** `workerd`'s
own config supports disk-backed Durable Object storage (`durableObjectStorage
= localDisk`) and is published as a binary, so a `Containerfile` holding
`workerd` plus the bundled Worker plus a volume is a small thing to write. What
nobody here has done is run this Worker that way for a week: the DO eviction
behaviour `worker.js` works around, the KV-shaped rate limiter bindings, and
Sentry are all Cloudflare-shaped assumptions to check. Until that run exists,
`coordinator-deploy.md` says Cloudflare, and the container is a row on the
roadmap rather than a sentence in the install guide.

**What it costs, stated:** a single-box operator now needs a Cloudflare account
(free tier suffices) or Docker. The deployment story stops having a "Y for a
single-machine setup" row. That is the trade being made on purpose, because the
alternative is two implementations of the most security-sensitive component in
the system held together by tests that exist to catch them disagreeing.

**What it changes in the dependency table below:** the router dependency loses
its reason and is not taken; the Workers-only OAuth provider library stops
being disqualified on parity grounds and becomes a real option, with a
different trade to weigh.

### The MCP authorization server is the JWT argument again

`mcp/oauth.js` is an OAuth 2.1 authorization server with dynamic client
registration, written by hand, on the open internet, taking anonymous
registrations. It is careful, and reading it found the kind of thing the jose
paragraph predicts:

- the PKCE verifier is compared with `!==` (`mcp/oauth.js` `redeem`), while
  every other secret compare in the repo is constant-time;
- `/.well-known/openid-configuration` returns OAuth AS metadata, not an OIDC
  provider document, so a client that asks for OIDC is told something
  well-formed and wrong;
- `state` is never held server-side; the page echoes it back.

None of these is an exploit today. All of them are the failure mode where the
code accepts something it should refuse, and there is no test that speaks the
protocol from the client side to catch the next one. That is the gap to close,
and there are two honest ways to close it, in the dependency table.

## Retention, checked

The retention rules are right and consistent: revoked device rows and revoked
host rows are tombstoned for 30 days so a reconnecting host hears *revoked*
rather than *not enrolled*, then swept so the single Durable Object value stays
under 128 KiB (#351); ephemeral hosts are deleted on disconnect and their key
revoked; a forgotten session sits in a seven-day bin; the event ring is the
audit trail that outlives the rows. Nothing there needs a library.

Reading it end to end did turn up four defects, and they belong in the first
round of whatever follows, before any dependency:

1. **A pin minted `ephemeral` produces a permanent host.** Both
   `/api/enroll/host` handlers pass `readmit` and `boundToThisHost` to
   `hostIds.enrol()` and neither passes `spent.entry.ephemeral`, so the record
   is written with the default `false`, `hostConnected` reads `false` back,
   and `disconnect` keeps the entry. The retirement path the comment in
   `core.js` says was "being dropped one layer below" is still dropped, one
   layer above. `test/enroll-ephemeral.test.js` checks the mint and not the
   record.
2. **The runner enrols under one name and dials under another.** The
   coordinator derives `gha-<owner>-<repo>-<run>-<attempt>`; the action sets
   `AGENT_FLEET_HOST_ID=<prefix>-<run>-<attempt>` (`gha-mac-…`); `enrol-actions`
   writes the coordinator's name into its own `process.env` and exits, and the
   sidecar launched on the next line inherits the workflow's. As read, the
   sidecar is refused as not enrolled. Needs a live run to confirm, and the fix
   is to have `enrol-actions` print the id and the action export it.
3. **Founding admin can be re-granted.** `everHadAdmin()` reads revoked rows to
   decide whether the next sign-in becomes admin; the 30-day sweep removes
   revoked rows with no exemption for admin ones. A fleet whose only admin
   revoked their phones and came back a month later mints a second founding
   admin to whoever signs in first. Keep a one-bit `hadAdmin` beside the rows.
4. **A revoked permanent host stays listed as `offline`** until the process
   restarts, because `snapshot()` lists the registry cache without consulting
   `hostIds`. Cosmetic, and exactly the kind of thing C-5 is about.

## Dependencies: what to take and what not to

The bar in [`dependencies.md`](./dependencies.md) is "would I rather own this
code than audit this package". That bar produced `jose` and refused everything
else, and the reasoning was specific: a *primitive* (sign, verify, hash, frame)
is worth owning; a *protocol with negotiation and a silent failure mode* is
not. Applying the same sentence to the rest of the auth surface gives a
different answer than it gave two years ago, because the surface grew.

Versions are what `npm view` returned on the day this was written; the pin
lands in `package.json`, exact, like `jose`.

| package | version | deps | take? | for |
|---|---|---|---|---|
| **oauth4webapi** | 3.8.8 | 0 | **yes** | the outbound OAuth client: authorization URL, PKCE, code exchange, token-response validation, for GitHub and Cloudflare in one shape instead of "two functions wearing a trench coat". Also OIDC **discovery**, which `oidc.js` promises ("provider-agnostic") and does not do: it hard-codes three JWKS URLs and guesses the rest. Same author as `jose`, same WebCrypto-only constraint, same audit already done |
| **@modelcontextprotocol/sdk** | 1.31.0 | ~15 | **devDependency only** | the conformance oracle. Its *client* speaks RFC 9728 → 8414 → 7591 → PKCE → token against our authorization server in a test, and speaks Streamable HTTP against our transport. That is the test we do not have. Too heavy (express, zod, ajv) to ship in the coordinator, and it does not need to |
| **@cloudflare/workers-oauth-provider** | 1.2.1 | 0 | **option, decide after the oracle runs** | Cloudflare's own OAuth 2.1 server for Workers, written for exactly this MCP case: registration, PKCE, codes, tokens, all in a library that the platform's authors maintain. Once there is one coordinator it is no longer disqualified. What it costs is a KV binding and **a second credential list**: it issues its own opaque tokens, where today an MCP client's access token *is* a `fwk_` device credential revocable from the People screen like any phone. That property is worth keeping. So: run the SDK's client against the hand-rolled server first; if conformance turns up holes that are protocol rather than typo, take this and map its grants onto `clients.js`; if it turns up typos, fix them and keep the ~600 lines |
| hono | 4.13.10 | 0 | **not now** | the case for it was one route table across two runtimes. With one coordinator the table is already written once, in `fleet-do.js`. Worth revisiting only if the Worker's own routing grows past what an `if` chain reads well as |
| @hono/mcp | 0.3.2 | 1 | **not now** | goes with hono. The SSE leg `mcp/http.js` lacks is a known gap, and the SDK-as-oracle test is what will say whether it matters to a real client |
| ws | 8.22.0 | 0 | **no** | the server half of `ws.js` left with the Node coordinator, and the client half is `globalThis.WebSocket` — done in round 9. Nothing left to replace |
| @simplewebauthn/server | 14.0.3 | 8+ | **not yet** | passkeys are `trust.md`'s stated end state for device authentication. CBOR and COSE are exactly "a protocol with a silent failure mode", so when passkeys come this is a take, not a hand-roll. They are not this round |

**And keep owning:** `crypto.js` (one primitive, two calls), the HMAC nonce in
`hosts.js` (there is no standard for "a stateless challenge for a machine that
dials out"), `spent-tokens.js`, `clients.js`, `enrollment.js`. A dependency for
any of those would be carried for a loop and a hash.

The net of it is smaller than the first draft: one new runtime dependency
(`oauth4webapi`), one dev dependency (the MCP SDK), one option held open, and
about two thousand lines deleted by retiring a second implementation rather
than by importing a framework to hold it up.

## Join tokens

The pin is short on purpose (ten minutes, because six digits can be
guessed), and that made provisioning unattended *at the box* but not *in
time*: somebody had to mint within minutes of the machine coming up, one pin
per machine. #357 named the shape to build when that stopped being enough,
option 2: **the pin with entropy in place of a short life.** That is a join
token, and this is what it is and is not.

**What it is.** Under Add a machine, *Set up a machine later*, a person gives
the new machine's name, picks how long the token works (an hour, a day or a
week; a day by default, never more than a week) and, as for a pin, the account
the machine runs as. The fleet answers once with the token,
`fwj_<12 hex>_<48 hex>`, and the two ways to use it:

```sh
curl -fsSL https://fleet.example/install | sudo FLEETWRIGHT_HOST_ID=build-3 FLEETWRIGHT_JOIN_TOKEN=fwj_… /bin/sh
```

```yaml
#cloud-config
runcmd:
  - 'curl -fsSL https://fleet.example/install | FLEETWRIGHT_HOST_ID=build-3 FLEETWRIGHT_JOIN_TOKEN=fwj_… /bin/sh'
```

The token rides in the environment and never in the URL, for the pin's
reason: a query string is in the coordinator's request log. A deb takes it as
`fleetwright/join-token`, and `fleetwright join <fleet> --token fwj_…` hands
it to the installer the same way.

| property | how |
|---|---|
| **one machine** | single use. Spent once; the coordinator remembers the spending until the token would have expired |
| **one name** | bound when it is made to a host id that is new to the fleet, revoked rows included, and not waiting on another token. It cannot re-key, readmit or take over a machine: that is still a pin bound to the name |
| **permanent** | the host it admits is the fleet's, as a pin's is, recorded under whoever made the token |
| **with nobody there** | the coordinator accepts it by itself (`POST /api/enroll/join`, `{ token, publicJwk }`); there is no approval on a phone, because the person approved when they made it for that name |
| **bounded** | an hour, a day or a week. At most 20 waiting per person and 200 per fleet, refused rather than evicted: a token may be the one baked into tonight's image |
| **stored as a hash** | the id names it in a listing, and the secret is kept as its SHA-256 (`src/fleet/coordinator/join-tokens.js`). The mint's reply is the only place it is ever shown |
| **a person's** | made, listed and cancelled under the pin's rules (`/api/join-tokens`), and gone with its maker when they are removed |

**A second spend is seen, and undone.** The real machine always presents its
token, so if anything else holding a copy presents it too, one of the two
presentations comes second. The coordinator refuses it with `token_reused`,
records `host.refused` for the person who made it and the fleet's admins, and
revokes the host the first spend admitted, because nothing here can tell which
of the two was the machine. The same key presented again is the same machine
whose answer was lost on the way back, and is answered as the first time:
the machine-ticket rule (`core.js`, `#vmTicketSpentTwice`), reused.

**On the machine.** The installer checks the token's shape, writes it with the
name to `join.json` beside the host key (`0600`, the sidecar's account), names
the file in `FLEETWRIGHT_JOIN_FILE`, and has the sidecar spend it at once. Any
answer spends it and removes the file. No answer (the first boot's network not
up yet) keeps it, and the sidecar asks again with the machine-ticket backoff
(`ENROL_RETRY`, five seconds doubling to a minute) for as long as it runs,
dialling meanwhile as the name the token was made for (`src/fleet/host/vm-join.js`).
Nothing prints the token: not the installer, not the sidecar, not a refusal.

**What it is not.** A reusable or fleet-wide enrolment secret, which is the
shape of `AGENT_FLEET_HOST_TOKEN` that was removed for being indistinguishable,
unrevocable and replayable. There is no batch token: for Ansible, make N named
tokens over the API, one per machine. There is no MCP tool for it this round.
Cloud instance identity documents and TPM attestation, #357's options 1 and 3,
are not built.

## The order

Rounds, each a stacked PR set by layer per [`CONTRIBUTING.md`](../CONTRIBUTING.md).
The dependency rounds are ordered so each one deletes code the next one would
otherwise have to touch twice.

| round | planned | what shipped, and where it differs |
|---|---|---|
| **0** | the four retention defects above, and the PKCE compare | **shipped**, as five: the read of the code for this round found that a runner's owner was always null too, because a pin's actor is a bare email and `emailOf` wanted `fleet:<email>`. `test/retention-defects.test.js` holds all five, on both coordinators |
| **1** | stop offering the Node coordinator; a `workerd` `Containerfile`, tried | **shipped.** The binary, the units, the installer question, the admin-token generation and the push-credential question are gone; a box that ran its own coordinator finds the unit retired and is told where the fleet meets now. `worker/Containerfile` and `worker/workerd.capnp` run the deployed bundle under raw workerd with disk-backed storage: from a clean tree it answered `/healthz`, `/api/hosts` and minted a pin that was still pending after a restart — and since round 7 `scripts/container-smoke.sh` does that in CI on every change to the bundle, with a real host enrolling through `fleetwright-sidecar`, a restart, and the host and a pre-restart pin both surviving it. Not a week under real hosts, and the ratelimit and send_email bindings have no counterpart, so `coordinator-deploy.md` says what is proven on every commit and still says Cloudflare |
| **2** | `oauth4webapi` for the outbound OAuth client and OIDC discovery; `host/pkce.js` goes | **shipped**, one deviation: `host/pkce.js` stays. Its challenge is one hash and `connect` builds its catalogue synchronously; the *verifier* is the library's. Both exchanges are one function over the library, GitHub's 200-with-an-error is still read as GitHub's sentence, and an issuer nobody wrote down is discovered through its `openid-configuration`. A checkout host needs `npm ci --omit=dev` again, because the sidecar finishes the PKCE exchange; a release bundles it |
| **3** | the MCP SDK as a dev-only oracle; its verdict decides `workers-oauth-provider` | **shipped, verdict in.** The SDK's client went cold through the 401, both metadata documents, registration, the S256 challenge, the token exchange, `initialize`, the 202 for the initialized notification, `tools/list` and `tools/call` without a change to our server. `workers-oauth-provider` is **not taken**; `dependencies.md` records why |
| **4** | the app mints a pin and shows `curl …/install?pin=123456 \| sh`; the installer spends it | **shipped, with the pin moved out of the URL.** `/install?pin=` would put a live credential in the coordinator's request log and make the shim carry a secret, which `worker-routes.test.js` forbids. The line is `curl -fsSL …/install \| sudo FLEETWRIGHT_ENROL_PIN=123456 /bin/sh`: the pin rides as an environment variable through the shell that runs it and nowhere else. `POST /api/enroll` returns it as `install`, both apps show it beside the code, the installer spends it and enrols unattended, and the admin-token curl is a break-glass subsection. Closes the shape of #332. Later the same line learned to carry the account the box runs as: a host pin minted with `runAs` gives `sudo FLEETWRIGHT_USER=<account> FLEETWRIGHT_ENROL_PIN=123456 /bin/sh`, checked by the coordinator when it mints and by the installer again on the machine ([`deployment.md`](./deployment.md#which-account-runs-the-line)) |
| **5** | the 13 in-process tests move to workerd; `server.js` is deleted; the sidecar dials with Node's `WebSocket` | **scoped down, and said so.** `server.js` and `apns-node.js` are `test/helpers/` now — outside `src`, which is the package boundary, so no release, bundle or installer carries them and the product has one coordinator. Deleting them waits on the eight socket-leg tests moving to workerd, at a workerd per file. The sidecar keeps `ws.js`: Node's `WebSocket` has no ping, and the transport's liveness is a client-initiated ping with a pong deadline, so replacing it is a protocol change to make with hosts to test on |
| **6** | — | **this table, brought to what shipped**: the third column above, the deviations with their reasons (#647) |
| **7** | — | **the stack, run for real before it merged.** Not planned, and the reason the table has a row for it: every round above had tests, and the installer paths a person actually types had never been executed end to end. A fresh unattended install with the pin on the command, `fleetwright join --pin` with no systemd, an upgrade of a box carrying a leftover coordinator unit in both URL shapes, and all of it again against the Worker under `workerd` from the container — including a pin minted before the container restarted and spent after it. It all passed, and turned up four things `verify.sh` had not: the wizard asked `/dev/tty` questions nobody could hear when there was no terminal, the closing summary named the host by an env value that is blank on most boxes, a plain `enrol <pin>` did not record the assigned name beside the key, and one test read the real `/var/lib/apt`. Each has a test now. Sign-in through the round-2 client was confirmed by hand against a live provider after the merge |
| **8** | — | **what kept the proofs true.** The container run above was one evening on one machine, so it is a CI job now: `worker.yml`'s `container` job builds `worker/Containerfile` and drives it as an operator and then as a host on every change to the bundle, and `Worker passed` counts it. The MCP server's two discovery paths, which had served one document since the server was written, say why: `openid-configuration` deliberately carries the RFC 8414 document and no OIDC-only claim, because this server mints no id_token, and `test/mcp-discovery.test.js` holds it |
| **9** | — | **the heartbeat, and the framing gone.** Round 5 deferred this as a protocol change on the belief that Node's `WebSocket` could send neither the upgrade headers nor a ping. Half of that was wrong: Node 24's `WebSocket` takes `{ headers }`, so the handshake did not change at all — the proof still rides in two upgrade headers, held against real workerd by the parity tests. The ping became a message, `{"kind":"ping"}` answered `{"kind":"pong"}`, spelled once in `protocol/heartbeat.js` because the Worker answers it with `setWebSocketAutoResponse` and that match is on bytes — so a heartbeat still never wakes the Durable Object. The core answers it too, so the Node harness is identical on the wire. Either side moves first: the runtime still answers an old sidecar's protocol ping, and a new sidecar treats any frame as proof of life, so an old coordinator keeps its hosts. `src/fleet/ws.js` is gone from the package: the dial is the platform socket, the accept side is `test/helpers/ws-server.js`. The refusal reason the platform API hides is asked for over HTTP, the way `doctor` asks. The container smoke holds a real transport against real workerd and counts the pongs |
| **10** | the pin with entropy in place of a short life (#357, option 2) | **join tokens**, the section above: one new machine, one name, an hour to a week, from an install command, a deb preseed or cloud-init, with nobody there, and a second spend revokes the first host. Every layer in one round: the coordinator, the installer and sidecar, both phones, these docs |
| later | passkeys with `@simplewebauthn/server`; signed intents, once the trust root question in `trust.md` is answered; the container's week under real hosts. **One remainder is deferred with a reason, not forgotten:** the eight socket-leg tests onto workerd so `server.js` can leave `test/helpers/` — a multi-day test migration at a workerd boot per file, with no change to the product | |

What this does not change: who may join (the allowlist, and the pin or the
join token a person made for that machine by name), what a host proves (its key), what the coordinator may hold (nothing it can spend),
and the rejection of device flow. Those were the decisions. What changed
between the first draft of this note and this one is where the coordinator is
allowed to run, and that one decision removed the largest dependency from the
list by removing the code it was going to hold up. What changed between the
plan and the build is in the third column above, and each deviation is a
sentence with a reason rather than a row quietly marked done.
