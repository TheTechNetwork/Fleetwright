# Security specification

The document a change is held against. `trust.md`, `design.md` and `intents.md`
argue; this states what must be true, and — for every normative claim — how you
would catch it becoming false. Where those essays assert something the code
contradicts, this document states the true version and names the file to correct.

Read the two things that make it usable before the prose:

- **Property IDs** (`SEC-AREA-n`) are stable. Cite them in tests, code comments
  and findings. Do not renumber; retire with a note.
- **Aspirational is marked.** A property written in the present tense is claimed
  to hold in the code today. Anything not yet built says **ASPIRATIONAL** in the
  statement itself. This project has twice shipped a false present-tense claim
  (§9); the tense is load-bearing.

Keywords MUST / MUST NOT / SHOULD are RFC-2119, used only where genuinely
normative.

---

## 1. Actors and what each is trusted with

| Actor | Is | Trusted to | Explicitly NOT trusted to |
|---|---|---|---|
| **Coordinator** | Cloudflare Worker + Durable Object, internet-facing at `fleet.thetech.network` and, once its routes are deployed, at `<slug>.fltwrt.com`: one Durable Object per fleet, chosen by a directory from the Host ([`tenancy.md`](./tenancy.md)), or one object for the only fleet on a coordinator in single mode | Route intents, hold device-token hashes, host public keys, enrolment pins, the GitHub App **client secret**, and relay OAuth. Authenticate phones and hosts. | Read any session secret; hold a refresh token, a GitHub App private key, or a member's Claude credential. It is **treated as compromised** for custody decisions. |
| **Push relay** | push-apn-relay at `push.consultinc.group`, a Worker of ours, in the coordinator's Cloudflare account, deployed and answering since 10 December 2026, and the push relay for a fleet registered on the sign-in relay below once the owner finishes the move decided that day (until then that one is); its code is `push-relay/` in this repository for now and moves to a private repository of its own later; holds our APNs key and our Firebase service account, and other apps' | Deliver a notification a sender built and sealed, with the named app's credentials and its topic, never the sender's; take our coordinator as sender `fltwrt-central` by its service binding, with no invite and no signature, and every other coordinator as a sender only the owner can admit: since contract v2, a public key the owner signed an invite for (with `PUSH_RELAY_INVITE_KEY`, §3), which for our app also showed that key at the host the invite names, checked by one fetch at registration, and which signs every request; a v1 sender by its secret until 10 March 2027, and no new v1 sender since 10 December 2026; refuse a key the owner lists in `revokedKeys`; count per sender and per sender and scope. Keep per sender a public key (a v1 sender's secret hash until v1 ends) and counters, and the registration, used-invite and nonce rows for their stated lifetimes, and nothing else (`relay-terms.md`). Its code is readable here while it lives here, with its own tests (`push-relay/TERMS.md` maps each promise to one); what it is sent is held to its contract (`test/push-relay-contract.test.js`). | Read a sealed notification; reach any fleet, host, session or person, and call no sender back but once, at registration, to fetch one page under `/.well-known/push-apn-relay/` on the host the owner signed into its invite; know which device belongs to which sender or app; send as a v2 sender, whose private key it never holds. It **can originate** a notification to any device token it is shown, under our app's identity; since G15 a press on one answers nothing, because a phone answers only what its own key opened (§4.10, §9-G15). |
| **Sign-in relay** | `fleetwright-auth` in the docs, the `fleetwright-relay` Worker of ours (`worker/wrangler.relay.toml`, `src/fleet/relay/relay.js`), answering coordinators that are not ours; holds the GitHub App **client secret**, and our APNs key and Firebase service account until the owner deletes them from it (`ci.md`, "The push credentials leave this repository"); until then it is the push relay for fleets registered on it, and §4.10 applies to it in full | Exchange a GitHub code and seal the token to the key that fleet registered, count per fleet; deliver the old push paths itself until its forwarding is switched on after the import, then hand them on to the push relay, unread, until the old address is retired. Keep a hash per fleet and a counter per window and nothing else (`relay-terms.md`). | Read a sealed token or notification; reach any fleet, host, session or person. |
| **Host** | Debian box: fleetwright + sidecar + rootless podman | Be the sole authority on its own tmux, hold its own P-256 key, hold at rest the credentials of members who linked on it. | Speak for any host but itself (a reply is taken only for an intent sent to it); speak for, or be given the work or credentials of, a member it does not act for (`mayActFor`, `hosts.js`); hold a fleet-wide admin credential. |
| **Host on a Mac** | A Mac under launchd: fleetwright, the sidecar and every session as the one account the install line names or was run for (`SIDECAR_USER=$RUN_USER`), with no session container. Homebrew, when the line installs it, comes from Homebrew's installer script pinned to one commit and checked by SHA-256 before it runs as the administrator; brew itself is cloned by that script from upstream, unpinned (`hardening.md`) | The same as a host. | Everything a host is not; and keep a session from what that account holds, since there is no sandbox: only its admins start sessions there (`runsSessionsFor`), and pinned admins do not hold against a session (§4.1). Reach root other than through the update helper, with no arguments, a reset environment, root's `HOME` and Apple's `PATH` (its sudoers file, `install.sh` `write_migrate_sudoers`); have root run a binary it can replace (`root_may_run`); be rebooted or upgraded from the fleet (`platform_unavailable`, `core.js`). |
| **Session** | A Claude Code agent in a container, root inside, reading untrusted input, holding live credentials | Do the work it was asked to. Nothing else. It is the **least trusted component in the system**. | Be believed about who it is (it reports over a bind-mounted socket it cannot forge); hold anything whose leak must outlive it. |
| **Phone app** | iOS/Android, App Store / Play, holds one per-device credential | Act as the member it was issued to, until revoked. | Contain any baked-in fleet secret (an IPA/APK is public). |
| **Member** | A verified email on the allowlist | Drive their own sessions, see their own sessions, mint enrolment pins; administer a box that acts for them alone. | See or act on another member's sessions; link a Claude account for anyone but themselves; change the release channel, image or labels of, update, upgrade or reboot a box that does not act for them alone, since each reaches everybody's work on it and a reboot names and ends every session there (`place`, `scheduler.js`); and on a box that pins its admins, update, upgrade, reboot, change its release channel or image, or restore somebody else's work unless pinned there (`pinned-admins.js`), which binds the admin as well. |
| **Guest** | A member who brings their own Claude/GitHub/Cloudflare and has no shell on any box | Same as a member. Never inherits shared GitHub/Cloudflare credentials. | Inherit anyone's provider tokens; get OS-level isolation from other members on the same host. |
| **Admin** | The person named as a fleet's first admin, once they sign in (`FLEETWRIGHT_FIRST_ADMIN` on a fresh deployment, the address given when a fleet is made on one that holds several), and whoever an admin makes one; the `admin` bit | Remove hosts and other people's devices; see every session; administer any box. | Update, upgrade, reboot, change the release channel or image of, or restore somebody else's work on a box that pins its admins and not them (`pinned-admins.js`): the box's operator, not the fleet, decides who is pinned. Otherwise admin is the ceiling inside a fleet; there is no super-admin, and no admin token (removed 10 December 2026) |
| **Operator** | Whoever deploys the coordinator's Workers and holds the Cloudflare account; on ours, the people on `FLEETWRIGHT_OPERATORS`, signed in at `ops.fltwrt.com` with one Apple or Google ID token that buys a thirty-minute session cookie for that host alone (`__Host-fw_ops`, which no other host under the domain can set; a request that changes something with it and no `Origin` of the ops page is refused), the list read again on every request, in tenant mode only ([`tenancy.md`](./tenancy.md#the-operator)) | Make a fleet naming its first admin; suspend it and lift that; schedule its deletion, seven days out, which any of its admins can cancel, and cancel it; list the fleets from the directory: slug, status, when made and last asked anything, machine and phone counts, operator access, a scheduled or requested deletion, its GitHub organizations. Name a recovery admin for a fleet that has had an admin (`never_had_admin` otherwise). Inside a fleet only while one of its admins has turned operator access on, signed on a phone with a key that admin listed in the minter, for an hour, a day or a week, each grant taken once: at Look, read its machines, session states, events (what happened, never their text), people, budgets, tasks, approvals and the record of what the operator did, at most 120 requests a minute; at Look and fix, also stop a session, check, update, upgrade or reboot a machine, remove one, cancel a pin and send an invitation again. Every one of these is written to the fleet's own record, which its admins read. | Reach inside a fleet with operator access off, or outside the table at either level: what a session says or holds, anybody's sign-ins, a vault or its secrets, starting or resuming a session, people or roles, settings, export, operator access itself, a fleet's GitHub organizations. Be any fleet's admin. Delete the fleet the coordinator was made for. **This is enforced by the coordinator the operator deploys, not by cryptography**: the operator can deploy code that ignores the grant or edits the record, and runs the minter, the trust root of signed intents. What bounds the operator on a box is the box: signed intents with the fleet in the signature; pinned admins, which refuse its `update`, `upgrade` and `reboot` and still take its `stop`; and `FLEETWRIGHT_REQUIRE_SIGNED=all`, under which every operator request is refused like anything else no person signed (§4.1). A box that pins its admins, enforces signatures or keeps its minter's key takes `forgetfleet` only with the minter's signed word that the fleet is gone. |
| **Platform parties** | Cloudflare, Apple, Google, GitHub, Anthropic | Nobody chose them; everybody depends on them. Compromise or coercion of any is out of scope (§10). | — |

**SEC-ACTOR-1** — Every component MUST be designed so that its own compromise
has a written, bounded cost in §4. A component whose compromise cost is "total,
everywhere" is a design error, not a risk to accept.
*Falsify:* find a component in §4 whose bound is "everything" and is not a
platform party, or the operator, whose bound is the deployment it controls
(§1).

---

## 2. Trust boundaries

Five boundaries. A credential or an instruction crossing one is where the
interesting failures live.

```
  phone ──(1)──▶ coordinator ──(2)──▶ host ──(3)──▶ session (container)
                      │                  │
                      │              (4) │ loopback HTTP (fleetwright)
                 (5) issuer                └── unix socket ──▶ session
              (OIDC verify)
```

1. **phone → coordinator.** Authenticated: per-device bearer token, hashed at
   rest, compared timing-safe (`clients.js`).
2. **coordinator → host.** **Carried, not verified.** The host obeys any intent
   that arrives over its authenticated socket. This is the sharpest boundary in
   the system and the one the docs describe wrongly — see §5 and §9.
3. **host → session.** One-directional seeding (credentials in) plus a
   per-session unforgeable socket (uuid out). The session cannot cross back.
   **Only for a sandboxed session.** A box that runs sessions directly
   (`FLEETWRIGHT_SANDBOX` off, which is every Mac and any Linux box installed
   without podman) has no boundary here at all: the session is a tmux pane
   running as the service user, and holds everything that account holds (G8).
   So a member's session goes on such a box only when the box acts for that
   member alone (`runsSessionsFor`, `hosts.js`). A Mac says why as `platform`:
   its operating system has no sandbox here, and nothing an operator sets
   gives it one.
4. **anything-on-host-loopback → fleetwright.** Token-gated (§6.4, §9-G6): a
   token is generated into `${stateDir}/api-token` when none is configured, and
   the check fails closed. The boundary is "any local process that can read
   that file," which in practice means the service user.
5. **coordinator → issuer.** The one place identity is actually established, and
   the coordinator does it correctly (§5.1).

---

## 3. What each store physically holds

Custody in one place, so §4's bounds are checkable against it. "At rest" means
on disk or in durable KV; "in flight" means in a process or on a wire.

| Secret | At rest where | Readable by | Rotation | Revocation | Detection |
|---|---|---|---|---|---|
| **Device token** (`fwk_…`) | phone Keychain/Keystore; **hash only** in the DO | the phone; nobody via the DO | re-issue | `revoke(id)`, per-device | `lastSeenAt`, client list |
| **GitHub App client secret** | Cloudflare secret; on hosts, sidecar **memory only** — delivered on the config frame, never written (§9-G2, fixed) | the Worker; each connected sidecar on a box the operator runs, in memory (and root on that box, via process memory). Not a box a member enrolled, a pool's own machine or a runner (`actsFor`, `hosts.js`), and not a box enrolled by an admin since removed: the tier wants an admin holding a credential that still works, and is decided again when they are removed (`#isOperator`, `core.js`) | change in Cloudflare + redeploy; hosts pick it up on reconnect | none scoped: a box that leaves the operator's tier when its admin is removed keeps it in memory until it restarts, so the removal records `host.demoted` naming the box and saying to rotate, worked out from the enrolments so that a box offline at the time, or missing from the registry after a restart, is named too (`#forgetPerson`, `core.js`) | none |
| **Host private key** (P-256) | `/var/lib/fleetwright-sidecar/host-key.json`, `0600` in `0700`, mode re-checked every load | the sidecar's own account (`fleetwright-sidecar`) only — not the session user, so neither the hub nor a session escape landing as it can read this, **on a packaged Linux box**, where the sidecar runs a root-owned copy of a verified release from `/usr/local/lib/fleetwright-sidecar` that the session user cannot change. On a git checkout, or a box whose node lives in the session user's home, the session user can change what the sidecar runs and so reach this key through it; the installer says so in those words (`hardening.md`) | re-enrol the host | `revoke` at coordinator, per-host | mode check refuses to start if loosened |
| **Host public key** | coordinator DO | anyone who reads the DO (public half; harmless) | with re-enrol | with revoke | host list |
| **Box Claude credential** | **gone as a standing store** — adopted once into `${stateDir}/accounts/<email>.json` and handed to the member it belonged to; a session with no linked account is refused, not given a shared one (`one-account-per-person.md`) | — | — | — | — |
| **Member linked Claude credential** | `${stateDir}/accounts/<email>.json` on hosts where linked | host service user; that member's sessions (a copy, **refresh token included**, SEC-CRED-2) | keepalive / re-link | `/accounts remove`, `unlink`; a removal from the fleet deletes it on each of the fleet's own boxes, asked with `forgetperson` at once or on the box's first report after it returns, and owed until the box itself says it is done (`#forgetOnBoxes`, `core.js`; `forget-person.js`; G13). Not on the person's own boxes, which act for them alone | `/api/state` per-account |
| **Member provider token** (GitHub/CF access token) | `<row>.env` on each reachable host that may hold it: the operator's boxes, and the member's own boxes and runners, never another member's (`mayActFor`, `hosts.js`) | host service user; a session only **per request, via the broker socket** — nothing is seeded into the volume (`credential-broker.md`) | GitHub App: 8h auto-renew; CF/PAT: manual | `unlink` (local), which deletes the renewal material with the token (until G13 it left it, and the next renewal wrote a fresh token back), and which a removal also asks of a box it takes out of the operator's tier, for every other person whose credential was live at the removal and nobody who joined since, then or, for a box away at the time, on its first report after it returns: each request names its person, so a box that put the debt off was otherwise told the emails of everybody who joined meanwhile (`#handBack`). The fleet's own boxes are asked instead to forget the person removed, with `forgetperson`: `<row>.env`, its metadata and `<row>.renewal.json` deleted in one act, asked at once or on the box's first report after it returns, and owed until the box itself says it is done (`#forgetOnBoxes`, `Connections.forget`, G13); not the person's own boxes. A copy held from the person's vault is not a link and `unlink` does not reach it; it stops because the minter serves no grant of somebody no longer in the fleet, and the box deletes it on that ask (`#onHostVault`, [vault.md](./vault.md)), or at once when it is asked to forget them; provider revoke (real) | `verify` verb |
| **Member GitHub refresh token** | `<row>.renewal.json`, `0600` | host service user only; **no session** | rotated on every renewal exchange | `unlink`, which until G13 left this file behind; `forgetperson`, for somebody removed; provider revoke | renewal-failure log |
| **Machine ticket** (`fwt_…` minted for a machine on somebody's pool) | coordinator DO (`runnerTickets`), **hash only**; in flight on the machine's cloud-init drive, and once spent in cloud-init's own copy of it on the machine's disk (`/var/lib/cloud`, root's; [hypervisors.md](./hypervisors.md), "How a clone joins") | the Worker, as a hash; every box holding the pool's token may export the drive until Xen Orchestra destroys it after boot (G14) | single use, 15 minutes (`VM_TICKET_TTL_MS`) | spent at `/api/enroll/vm`; expiry | the spending is remembered until expiry: a second presentation is refused `ticket_reused`, recorded as `vm.ticket-reused` for the owner and the admins, and the host it enrolled revoked (`#vmTicketSpentTwice`, `core.js`) |
| **Claude login on a session machine** | the box that made it: sidecar memory, from the owner's vault; the machine: `${stateDir}/runner-login.token`, `0600`, once handed over. **Not on its cloud-init drive** (G14) | that box; the machine's hub and its owner's sessions; and, at Xen Orchestra's check, every box holding the pool's token, which may export the machine's disk (G14, not measured whether XAPI serves it) | the person's (`claude setup-token`) | gone with the machine; the box hands it to a machine once (`XoPools#handLogin`) | `vm.claude` / `vm.claude-refused` events; `vm.ticket-reused` says when a revoked copy had been handed it |
| **Engine sign-in made on a machine** (Codex's `auth.json`, OpenCode's GitHub Copilot token; `enginesignin`, [engines.md](./engines.md)) | the **engine home** of whoever it is for, on the box it was made on: a Podman volume, `fw-engine-<member id>` for an agent, `fw-engine-person.<tag>` for a member filed as a person, and since protocol 25 `fw-engine-own.<tag>` for a person's own sign-ins, which is kept apart from the member's home under the same address so that whoever may start a session as that member never runs on the person's own. Never in the vault, a record, a frame or an answer | that member's sessions, or for a person's own home that person's sessions started with no member, on an engine other than Claude Code; the short container a sign-in runs in; and root on the box | the engine renews it in place, as on a person's computer | `enginesignin signout` on that machine; signing out at the provider; `podman volume rm`. A removed agent member's volume is removed when each machine next takes the vault's list without it, and a removed person's two (`fw-engine-person.<tag>` and `fw-engine-own.<tag>`) when the machine forgets them (`keepMembers` and `forget-person.js`; [engines.md](./engines.md), "What it does not stop"), and an operator removes it sooner with `podman volume rm` | `health.engineSignins` (who is signed in where, to who may act for the member; a person's own sign-in is an entry `{ owner: "person.<tag>", engine, since }`, shown only to that person, an admin not included, the tag worked out by the coordinator from their address and no address on the wire), the `engine.signin` push to the member's custodians, and a session's TurnEnded with reason `auth` |
| **Member's or person's pasted `codex` / `copilot` item** (the fallback where device code is off; a person's own since protocol 25) | sealed at rest in the minter, in the member's vault, or the person's own; on a box approved for that vault that says it runs the engine, in `vault/<account>.json`, `0600` (a `codex` item on one machine only) | the minter; the box's service user; that member's or that person's own session, through its own socket, only when its engine home holds no sign-in | never from the vault: the engine renews the copy on the box | forget it in the member's Credentials; the box drops it on its next vault answer | the vault's list (`heldBy`); TurnEnded `auth` |
| **API key for an engine** (`apikey:openrouter`, `apikey:ai-gateway`; a member's, or since protocol 25 a person's own; [api-engines.md](./api-engines.md)) | sealed at rest in the minter, in the vault it was kept in; on a box approved for that vault that asks for keys (`accepts` names `apikeys`, which it says while it offers a provider), with that vault's other items. Never in the engine home | the minter; the box's service user; the session it is for, through its own socket, for an engine that session names on that provider, and then only in that one process's environment | at the provider | forget it in Credentials; turn the provider off on the box (`boxengines`, or `FLEETWRIGHT_API_PROVIDERS`), after which the box hands it to no session; revoke it at the provider | the vault's list; TurnEnded `auth` when the provider no longer knows it. A person's own key is counted by no budget and asked about by nobody |
| **Enrolment pin** | coordinator DO, **plaintext**, 10-min TTL. A host pin may carry the account the box will run as (`runAs`): letters, digits and `._-`, starting with a letter or `_`, at most 32, never `root`, `toor` or `fleetwright-sidecar`. The coordinator enforces that when it mints, the installer checks it again with the account's existence, uid and home on the machine, and the person who pastes the line is the point of consent: the account is in plain sight after `sudo` | the Worker | single-use, expires | expiry; `DELETE /api/enroll/{id}` by its minter or an admin; dropped when its minter is removed (`#forgetPerson`) | `outstanding()` (masked) |
| **Join token** (`fwj_<12 hex>_<48 hex>`, made under Add a machine, Set up a machine later; [auth-and-join.md](./auth-and-join.md#join-tokens)) | coordinator DO (`joinTokens`), **hash only**: the id names it in a listing, the secret is held as its SHA-256; in flight in the mint's reply, once, and then wherever the person puts it: an install command, a deb preseed (`fleetwright/join-token`, cleared from debconf when read), a cloud-init document; on the machine, `join.json` beside the host key, `0600`, until the first answer spends it | the Worker, as a hash; whoever holds the copy the person made | none: single use, an hour, a day or a week (never more) | expiry; `DELETE /api/join-tokens/{id}` by its maker or an admin; dropped when its maker is removed (`#forgetPerson`) | `GET /api/join-tokens`; a second spend is refused, recorded as `host.refused` for its maker and the admins, and revokes the host the first spend admitted |
| **Telegram bot token** (archived) | host env (`FLEETWRIGHT_TELEGRAM_TOKEN`), **read by nothing** | host service user | manual | delete the line | `fleetwright doctor` names it |
| **GitHub App private key** | **nowhere in this system** (ASPIRATIONAL: waits for the broker) | — | regenerate at first use | delete in GitHub | — |
| **APNs key, Firebase service account** (push) | push-apn-relay's Worker secrets, put there from this repository's Actions secrets by the deploy job, only while the variable `FLEETWRIGHT_PUSH_RELAY` is `1`; **leaving the coordinator**: its copies (`FLEETWRIGHT_APNS_*`, `FLEETWRIGHT_FCM_SERVICE_ACCOUNT`) are the fallback for the week after the move and are then deleted, from the Worker and from this repository's Actions secrets (`ci.md`). A fork's coordinator with apps of its own holds its own | push-apn-relay; until the deletion, the coordinator Worker too | a new key in the Apple Developer account or the Firebase console, put on push-apn-relay | revoke the old one at Apple or Google | none here; push-apn-relay keeps no delivery history |
| **Relay invite key** (`PUSH_RELAY_INVITE_KEY`, P-256, PKCS#8 PEM): the owner's, signs every push-apn-relay invite | a GitHub Actions secret of the **`production` environment**, not of the repository, on both `TheTechNetwork/Fleetwright` and `TheTechNetwork/push-apn-relay`, the same key, set 2026-12-10. Fleetwright's copy is the one in use until the relay moves to its own repository, when the owner deletes it so the key is in one place again. Its public half is not stored: each relay deploy derives it and passes it to the Worker as the variable `RELAY_INVITE_KEY` | jobs in `production`, which run from `main` only and wait for the owner: "Derive push-apn-relay's invite key" (`worker.yml`), the one step of the deploy job it reaches, which hands only the public half on to the relay's deploy, and "Mint relay invite" (`relay-invite.yml`), each through `env:` and never on a command line. Not a repository-level secret, which any workflow anyone with write access runs from any branch could read | replace the secret in both repositories and let the next deploy run (`ci.md`, "Invites to push-apn-relay"). Unused invites signed with the old key stop verifying; registered senders are not affected, since their own keys prove them | the same as rotation, and a lost key is the same again. Deleting the secret turns invites off at the next deploy, and every registration is then refused `invites_not_configured` | each deploy's notice names the owner kid, and `GET https://push.consultinc.group/v2/status` shows it under `invites`; every mint is a public Actions run, so an invite nobody asked for is visible there |
| **Coordinator's relay sender key** (P-256, a self-hosted coordinator's; contract v2) | that coordinator's Durable Object, one row, `pushRelay`, made on its first start with push on and no credentials of its own | its Worker; whoever controls its deployment. Its public half is public, at `/.well-known/push-apn-relay`; no request it answers returns the private half | `FLEETWRIGHT_PUSH_RELAY_RESET` set to a new value for one deploy: the relay is asked to forget the sender, a new key is made, and it needs a new invite (`push.md`) | the relay's owner lists the public key in `revokedKeys` in push-apn-relay's `apps.json`; refused from the deploy that follows | the relay keeps no delivery history; the coordinator's log names its sender id when it registers |

**SEC-CRED-1** — The coordinator MUST NOT hold, at rest or in flight, any secret
from which a session credential can be derived: no refresh token, no App private
key, no member Claude credential. The client secret is the single deliberate
exception, and only because it is inert without a refresh token (§7).
*Falsify:* grep the Worker and `coordinator/` for a store of refresh tokens,
`.pem`, or `accounts/*.json`. Test `test/oidc.test.js` and the DO storage schema
should show device hashes, host public keys, pins, pending-OAuth states — and
nothing else secret.

**SEC-CRED-2** — A provider's refresh token (GitHub's, Cloudflare's) MUST NOT
travel to any session. It lives in `<row>.renewal.json`, mounted into no
container. **The Claude login is the stated exception.** A session's Claude Code
keeps its own sign-in in its conversation volume: from a linked account, or a
vault sign-in made with `setuptoken --login`, that is the whole
`.credentials.json`, `refreshToken` included (`seedCredentials`,
`src/core/podman.js`), because Claude Code renews its own token and Remote
Control registers again with it; from a vault `setup-token` it is a token with
no refresh token that lives about a year (`seedVaultToken`). Closing it is the
experiment in recommendations-review.md §2, not the proxy (egress.md, "What is
not injected"). Until Round 1 of the egress work this said "a refresh token",
with no exception, which was false for Claude (G19).
*Falsify:* `renewalPathFor` never in `sandboxArgv`'s mounts nor `<row>.env`; the
broker's answer carries no `refresh`; the seeded Claude file is what §3 says.

**SEC-CRED-3** — Any file holding a live credential MUST be `0600` in a `0700`
directory, and permissions SHOULD be re-checked on load, not only set on write.
*Falsify:* `host/identity.js` re-checks and refuses, and so does the credential
store now — `Connections` re-checks mode on every read, tightens, and warns
(§9-G5, fixed; `test/connectors.test.js`).

**SEC-CRED-4** — The coordinator Worker MUST read each secret under exactly one
name. A deleted or blank secret is absent, and no other name stands in for it,
least of all one from before the rename: a coordinator migrated off
`AGENT_FLEET_*` still holds those copies, and when the Worker fell back to them,
deleting the admin token's secret brought the token it replaced back as admin.
Removing or rotating a credential is only real if nothing else can supply it. A
removed credential is the same case: the admin token was removed on 10 December
2026, and a value still set on a Worker, under its current name or its old one,
MUST open nothing.
*Falsify:* give the Worker the old admin token's value under both its names,
set, deleted or blank, with and without sign-in configured, and present it to
`/api/hosts`, `/api/enroll`, `/api/intent` and `/mcp`; every one must be
refused, 401 with sign-in and 503 without (`test/no-admin-token.test.js`). The Durable Object must not read its
sign-in settings or allowlist under an old name either (`test/fleet-do.test.js`),
and the deploy's secret sync reads no `AGENT_FLEET_*` name
(`.github/workflows/worker.yml`).

A **lasting machine's join token** (`docs/hypervisors.md`, "A lasting
machine") is minted by the coordinator itself, after the person's signed
request was checked, for the name they signed, for an hour, and marked with
the hypervisor it was made on (`madeOn`). It reaches the machine in its
cloud-init drive on Xen Orchestra, which the machine wipes, and in `smbios1`
on Proxmox VE, which root in the guest and anybody holding the cluster's
token can read: the box that made it clears it on its first look after the
hour. **On Xen Orchestra it also stays in cloud-init's own copy** of the
user-data, on the machine's disk under `/var/lib/cloud`, for root there and
whoever can read that disk, for as long as the machine lasts
(`docs/hypervisors.md`, "How a clone joins"). A copy spent second is refused
and takes out the host the first spend admitted, as below, which costs a
remake and not a stranger in the fleet; that is for the hour the spend is
remembered, and after it the token is one the fleet does not know.

**SEC-CRED-5** — A join token MUST admit at most one machine, under the one
new name it was made for, before it is spent or expires, and MUST NOT be able
to re-key, readmit or take over a machine already in the fleet. **What a leaked
one costs:** whoever reads it before the machine does can add that one machine,
by that name, as the person who made it, until the machine spends it or it
expires (a week at most). Not another name, not a second machine, not an
existing host, never the fleet. And it is noticed: the real machine always
presents it too, so a second presentation is refused, recorded for the person
who made it and the fleet's admins (`host.refused`), and the host the first
spend admitted is revoked, because nothing can tell which of the two was the
machine. The same key presented again is the same machine whose answer was
lost, and is answered as the first time. A reusable or fleet-wide enrolment
secret is refused by design (#357): Ansible gets N named tokens, never one for
N machines.
*Falsify:* `test/join-tokens.test.js` (one name, one spend, a second spend
revokes, nothing stored holds the secret, a week at most, 20 per person and
200 per fleet), `test/fleet-do.test.js` and `worker/test/live.test.js` (the
spend needs no credential, the mint needs one, both survive an eviction), and
`test/join-token-host.test.js` (the installer never prints it).

---

## 4. Threat model — the real bound for each compromise

Each row states what is reachable and for how long. "Signed intents" appears in
several as the control that would tighten the bound; it is **ASPIRATIONAL and not
built** (`trust.md` concedes this; `intents.md` implies otherwise — §9-G1).

### 4.1 Compromised coordinator (the one the docs get wrong)

**Published bound (WRONG):** "can do no more than start and stop some sessions"
— `design.md:233`, `intents.md:29`, `trust.md:72`, `coordinator.md:86`,
`intents.js:13`.

**Real bound:** a compromised coordinator can drive **every verb**, including the
credential-writing ones (`link`, `renew`, `connect`, `unlink`) that the fixed set
gained in v2. Concretely it can:

- write an **attacker-controlled** provider token into any member's row (`link`
  with a chosen `secret` and a chosen `actor`), which is then seeded into that
  member's sessions — the victim's agent operates as the attacker's token;
- deposit renewal material (`renew`), and forge the `actor` on any intent, so
  attribution is worthless under this compromise;
- `start` a dangerous session as any member and `peek` its pane, reading the
  member's seeded Claude/provider credentials out of it — on a box whose
  operator left `FLEETWRIGHT_SKIP_PERMISSIONS` on. On a box set to ask, the hub
  refuses a fleet start that asks to bypass (SEC-INJECT-4), though a coordinator
  can still write the session's own `.claude/settings.json` with `writefile`,
  or send `answer` to say yes to each of its prompts;
- **write that session's instructions** (`start.task`, protocol 7), on any host,
  permanent boxes included. Until v7 it could only name a profile a person
  with a shell had put on the box, so what an unattended session was told to
  do was bounded by files the box's owner had written. The owner decided on
  4 Oct 2026 to let a start carry its task everywhere, because a runner has no
  profiles and every session started on one came up idle. What a session so
  instructed can reach is whatever that member's session can reach: their
  linked Claude account or a runner's kept login, their seeded provider
  tokens, the per-repository GitHub tokens the App mints for a runner, for
  the job's life;
- **type into a session that is already running** (`send`, protocol 34,
  decided by the owner on 19 Dec 2026), on a machine that takes unsigned
  work. Until 34 a compromised coordinator could write a session's first
  instructions and no later ones. Now it can add to them, in the name of the
  session's own person, because on such a machine the sender's name is the
  coordinator's word. Two things it still cannot do there: type into a
  session as somebody the machine's own record does not name as its person
  (the machine checks, SEC-PROTO-3.1a), or put anything into a question,
  which is still answered by ordinal. A machine that takes only signed work
  refuses a send its person did not sign or delegate, so there this is not
  open at all;
- `unlink` any member (denial), `stop`/`forget`/`purge` sessions, `reboot` hosts.

**What it still cannot do:** read a refresh token or App private key (it never
receives them — SEC-CRED-1/2), or forge an OIDC identity to a host that verified
one (for every verb but `mint` no host does — the host trusts the
coordinator-supplied `actor`, so this is moot under this compromise, not a
protection; `mint` is the exception, below).

**`mint`, which produces a credential, and what it adds to this bound.** It is
the verb that makes a runner a GitHub installation token for one repository
(`runner-central.md`, "Private code on a runner"), and SEC-COORD-1 requires it
be accounted for here. The coordinator does not mint: it relays the ask to the
**minting Worker**, a separate script holding the App key with no public route,
or to a permanent box holding it. A compromised coordinator can drop the ask,
delay it, or send it to the wrong minter — denial, bounded per runner at thirty
asks in ten minutes. What it cannot do is get a token it can use:

- the reply is **sealed** to a P-256 key the runner generated for that one
  request, so what the coordinator relays is ciphertext;
- the key and the repository are bound into the **audience of a GitHub Actions
  job token**, which the minter verifies against GitHub's own keys — so
  substituting its own key, or a different repository, fails GitHub's
  signature rather than the coordinator's word;
- that job token must come from one of the four **runner workflows, started by
  a dispatch**, and the token is no wider than **what GitHub says the account
  that started the job can do** in that repository — asked by account id, by
  the minting Worker with a metadata-only probe token, or by a box with that
  person's own connection. Nothing the coordinator claims about the owner is
  read;
- and the job must have run in **that account's own repository or one on
  `FLEETWRIGHT_GITHUB_MINT_OWNERS`**, as the Claude hand-out below requires.
  The job's code chose the repository and the key, so without this a
  `runner-linux.yml` in a stranger's repository that the person was got to
  dispatch would be minted their push on a fleet repository, sealed to a key
  that stranger holds.

To obtain such a job token it would need code of its choosing running inside a
runner the person started. `provision` cannot express one — no workflow file,
no ref, no inputs, and the host code the job runs is the published default —
and a session on a runner runs only what a person or a profile gives it, and a
runner has no profiles. This is the one place something verifies an identity
the coordinator relayed rather than trusting it, which is why it holds here when
nothing else in this section does.

**Whose reach a runner is given is the coordinator's word**, because only it
knows whose a runner is. The minting Worker mints for the account that started
the job, so the coordinator asks it only for a runner the fleet dispatched
with a ticket, with a job token naming the account that started it at
enrolment, and sends one admitted with a reusable runner token to a box as its
owner, which mints only when the job was started by the GitHub account
connected for that person there. The two accounts differ when one member's
runner token is a shared repository's secret and another member presses Run
workflow; that runner was minted the starter's push for the token owner's
sessions. Under this compromise the check can be skipped, which hands such a
runner the starter's reach again; the minter's own checks still hold it to what
GitHub says the starter can do, for a runner job the starter started.

**A person's Claude login on their runner, and what it adds.** Not a verb: a
`claude-login` frame a runner sends, and `PUT /api/claude-login`, which a
person's own computer calls to deposit their `claude setup-token` with the
minting Worker (`runner-central.md`, "Your Claude login on a runner"). Both
carry a credential through the coordinator, so both are accounted for here.

- **The deposit** is sealed on the person's computer to the minter's deposit
  key, and the tool refuses to seal unless that key is the **pin** the person
  was given by their operator, by a route that is not the fleet. A coordinator
  offering its own key is caught there, before anything is sent. Inside the
  seal is a GitHub token of theirs: the minter asks GitHub whose it is and keeps
  the login for that account id, so the coordinator's word about the person is
  never read, and the GitHub token is not kept. Each deposit carries its time;
  one older than ten minutes, or not newer than the one held, is refused, so a
  captured envelope cannot be replayed to put back a login its owner forgot.
- **The hand-out** is `mint`'s construction without the repository: sealed to a
  one-request key, bound into the audience of the runner's job token, verified
  against GitHub's keys, a runner workflow started by a dispatch — and the
  login goes to the account that **started the job**, and only from a job in
  that account's own repository or one on `FLEETWRIGHT_GITHUB_MINT_OWNERS`.
  **And only to its depositor's own runner**: the minter keeps the fleet
  account that sent each deposit, and refuses a hand-out to a runner enrolled
  for anybody else. The job's starter and the runner's owner differ when a
  member's reusable runner token is a shared repository's secret and somebody
  else presses Run workflow; that runner was handed the starter's login for
  the token owner's sessions. A login kept before deposits named their fleet
  account is refused until it is deposited again.
- **What it can still do** is deny: drop a deposit or a hand-out, and the
  runner uses its repository's API key. Both fleet accounts above are its
  word, the only part of the hand-out that is, because only it knows whose a
  runner is; it names the runner's owner in the reply too, and the runner runs
  that person's sessions on the login. A lie there changes whose sessions on
  *that one runner* use it, which is no more than forging the `actor` on a
  `start` already gives it, and the minter's check can only refuse what
  GitHub's half would have allowed. It can start sessions on
  the runner, which then run on the person's subscription; a runner has no
  profiles and no verb carries free text, so such a session sits at an empty
  prompt. The login never leaves the runner through the fleet: the file verbs
  reach podman volumes only, and a runner has none.
- **A token made on a machine** (`setuptoken`) is in the clear on that
  machine for the seconds between the CLI printing it and the seal: on its
  pane, and in the hub's memory. The machine is one that may hold the person's
  credentials, an operator's box, one they enrolled or their own runner
  (`mayActFor`), which already holds their linked login if they have one, and
  never a box or runner another member controls. It keeps nothing: the
  pane and its config directory are removed before the reply, the code is
  masked in the journal, and the token is in no reply text. The coordinator
  relays the sign-in page and a ciphertext sealed to the phone's one-answer
  key. What it can do is the usual: refuse, or send the phone's request to a
  different machine of the fleet, which then makes the token instead. It still
  cannot read it, and only whoever started a flow can finish it.
- **What it cannot narrow** is the credential itself: a setup-token is the
  person's whole subscription for a year. At rest in the minter it is sealed
  to the deposit key under the account id; on the runner it is a 0600 file for
  the length of the job, and the session running there can read it. That is
  the reach a session on their permanent box already has with their login.

**A hypervisor's admin sign-in** (`xoprobe`, `xosetup`, `docs/hypervisors.md`).
Onboarding a Xen Orchestra pool carries its admin sign-in from a phone to one
machine of the fleet, through the coordinator.

- **It relays ciphertext.** The phone seals the sign-in to a key the machine
  made for that one job, under a binding of the job and the address, so a
  sealed sign-in cannot be replayed into another job or pointed at another
  Xen Orchestra. The machine opens it, uses it for the steps, wipes it on
  every way out and writes it nowhere.
- **It cannot substitute the key.** The machine signs the job's key with its
  enrolment key, over the job, the address, the pin and the key together; the
  phone checks that signature against the fingerprint it approved for the
  vault, or has the person compare it with `fleetwright-sidecar identity` on
  that machine. A coordinator that swaps the key cannot sign the swap.
- **It cannot redirect the connection.** The machine connects only to a server
  presenting the certificate the person accepted (its SHA-256, from the probe),
  and sends nothing to any other. What a compromised coordinator can still do
  is refuse, or send the request to a different machine of the fleet, which
  then runs the setup; the phone's signature check names the machine it
  verified.
- **Except over plain HTTP, which a person chose.** A Xen Orchestra with no
  certificate has nothing to pin, and setting it up there means the admin
  sign-in, and every later call with the fleet's token, crosses the network
  between that machine and Xen Orchestra as it is. Anything on that path can
  read and redirect it. The phone says so in those words and `begin` carries
  `plain: accepted` only after the person says send it anyway; the sign-in is
  still sealed from the phone to the machine, so the coordinator never sees
  it. The bound is the network between the machine and Xen Orchestra, which
  for the common case is one LAN the person owns.
- **A certificate nothing vouches for is accepted by a person, not by
  default.** The probe reports what is wrong with the certificate as well as
  its fingerprint; the phone shows it, and `begin` carries `trust: accepted`
  only after the person says they checked it. The machine refuses to connect
  to a certificate that does not check out without it. This is not what keeps
  the password from another server — the pin is — and a coordinator could set
  the flag itself; what it would gain is a setup the phone then has to seal a
  sign-in for, which the phone does only after asking.
- **The probe is a port scan, one address at a time.** `xoprobe` asks every
  permanent machine of the fleet's own to reach an address on its network
  (`begin` goes only to one of them too, by name or as the only one; a box a
  member enrolled acts only for them, `mayActFor`), and answers with
  whether something did, whether it looks like Xen Orchestra and its
  certificate. Admin only, checked here, which a compromised coordinator does
  not respect; the reach is "does this address answer HTTPS from that box",
  and, from a box that can install Xen Orchestra, "does it answer SSH on
  22, and with which host key", which is all `ssh-keyscan` learns.
- **Through the phone, the bytes are TLS the machine opened**
  (`/api/xosetup/relay`, `docs/hypervisors.md`, "Through the phone"). When
  no machine reaches a pool, the phone adding it carries bytes between one
  machine and the address on the phone's own network. The machine opens TLS
  over them and holds it to the pin. The phone and the coordinator carry
  ciphertext: neither reads the sign-in, the token, or anything Xen
  Orchestra answers. Plain HTTP is refused through a phone, by the
  coordinator and by the machine. So is installing Xen Orchestra, which is
  SSH to the pool master: the machine refuses it, and the probe through a
  phone looks only for HTTPS, never for SSH.
- **The pin comes from the phone's own look.** Over a relay the coordinator
  is on the probe's path. It could answer the machine's handshake itself,
  and a person used to self-signed certificates might accept that one. So
  the phone reads the certificate at the address directly, and offers the
  machine only when its probe through the relay saw the same one. A
  compromised coordinator can make the two disagree, which stops the setup.
  It cannot make them agree on a certificate of its own, because it is not
  on the phone's own path.
- **What a compromised coordinator can do with a relay:** open TCP
  connections from inside the phone's network to the one address the person
  typed, at most eight, for at most fifteen minutes and 64 MiB, carrying
  what it likes. That reaches Xen Orchestra's unauthenticated surface (its
  sign-in page and the API's handshake) from the person's network for that
  window, and nothing else: no frame carries an address, so it cannot point
  the phone at another host or port. It can also drop, delay or corrupt
  bytes, which TLS turns into a failed step. **What it cannot do:** read or
  change anything inside the TLS, open a relay without an admin's phone, use
  one from another phone or for another person, or keep one past the job.
- **What a compromised phone can do with a relay:** nothing it could not
  already. It is where the person types the admin password, so it could read
  that without a relay. Through the relay it sees TLS records. It can
  withhold or corrupt bytes, which fails the job, or connect the machine to
  another server, which the pin refuses before a byte of the sign-in is
  sent.
- **What a compromised machine can do with a relay:** what it could do with
  the sign-in sealed to it, which it already holds. The relay adds a TCP
  path to the one address, only while its probe or its job runs.
- **A page through a machine** (`/api/browse`, [browse.md](./browse.md))
  carries a phone's web view connections from a box. The box decides every
  connection from its own env file and the hub's record, never from a frame.
  **What a compromised coordinator can do with it:** open connections from
  that box to the names and ranges its owner listed, and to public addresses
  on 80 and 443 where the owner turned the web on, and to the ports of
  every running, contained session on the box: it names whose a socket is,
  unsigned, and it sees who started each session, so the hub's check that
  the session is that person's holds against a mistake and not against it.
  On a box that takes only signed work that is a way into sessions the
  signature does not cover ([signed-intents.md](./signed-intents.md)). It
  can read and change plain-HTTP pages on the way, and nothing inside an
  https page. **What it cannot do:** reach the box itself (its loopback,
  its own addresses in any spelling, the unspecified addresses), a private
  address or a neighbour on the box's own network the owner did not list
  (the box resolves a name once and connects to that address), a stopped
  or uncontained session, or a box that turned none of it on. Its own rules apply only for people the
  coordinator says administer the box, and on a box that pins its admins,
  only for them.
- **Progress on a Lock Screen is not sealed.** A Live Activity's content goes
  to the widget with no hook that could decrypt it first, so it carries step
  and part numbers and keys from fixed lists (the step, and what is being
  built), never an address or a name. The words
  travel in the ordinary notification, which is sealed.
- **Changing what the fleet may use needs the admin sign-in again**, sealed
  the same way. The pool's inventory goes back sealed to the phone, the
  person's choice comes back sealed to the job's key, and the machine
  checks it against what it showed before applying it as the resource set,
  which is what bounds the fleet's token. A compromised coordinator can drop
  or delay either message; it cannot read the pool's storage and networks
  or change what was chosen. The machine holds the signed-in session, not
  the password, for at most ten minutes while the person chooses.
- **The admin sign-in can be kept on the phone, when the person asks.**
  *Keep on this phone* puts the admin email and password, and the
  fingerprint of the certificate they accepted, in a Keychain item that
  opens to Face ID or Touch ID only (this device only, gone with the
  passcode), or under an Android Keystore key that needs a strong
  biometric check for every use and is retired by a new enrolment. That is
  an admin credential at rest on a phone. The bound is the phone's own
  biometric unlock, and what is kept never leaves it: the fleet still
  receives only the sign-in sealed to one job's key. It is written only
  after the machine signed in with it, and is off unless turned on.
- **Reconnecting a pool's servers uses the admin sign-in once, for one job**
  (`docs/hypervisors.md`, "When a pool goes missing"). The phone opens the
  kept sign-in with Face ID, Touch ID or a strong fingerprint or face check
  (or the person types it) and seals it to one job's key on one machine,
  saying `purpose: reconnect` inside the seal, where a coordinator cannot
  change it, under a binding of its own,
  `fleetwright-xosetup-reconnect-signin/v1:<job>:<address>`, and only to a
  machine whose `begin` lists `reconnect-signin`. A machine older than that
  binding cannot open it, where under the setup's binding an older one
  opened it and ran a whole setup. `can` is not signed, so a compromised
  coordinator can add the word to an older machine's `begin`; all that gets
  it is a seal that machine cannot open. The machine opens anything under
  that binding only as a reconnect, and refuses, before it reaches Xen
  Orchestra, any purpose it does not know rather than run a setup for it.
  The machine holds the signed-in session, not the password, for at most ten
  minutes. It calls `server.enable` and `server.disable` and nothing else
  that changes anything: only on servers that are not connected, or are
  connected with an error Xen Orchestra recorded; never on a server a person
  turned off, which stays off; and it keeps nothing afterwards. A server it
  disables to cycle is asked to turn on again before the session closes: the
  ten minutes do not cut a cycle in the middle, and one is begun only with
  room for the longest it can take, every call waiting the minute the
  connection allows. A server left off all the same, because Xen Orchestra
  refused or the connection to it ended (which a relay can cause), is said
  on the phone to be off, or to have been turned off by this job and maybe
  left so, never to have been left as it was. A later reconnect cannot tell
  that server from one a person turned off, and leaves it off. That is every
  server Xen Orchestra lists, including pools outside the fleet's resource
  set, which is what a person reconnecting by hand would touch. Which
  servers there are, their addresses and what became of each is sealed to
  the phone under `fleetwright-xosetup-reconnect/v1:<job>:<address>`; the
  coordinator relays counts and the address. Only an admin can run it.
- **A lost pool's push is bounded by whose pool it is.** It goes to the
  owner's and the admins' phones only, once per pool per hour plus one
  recovery, and to at most eight addresses per person in an hour, since the
  addresses are a box's word; the event is the owner's, and other members do
  not see it. Only a box that may act for the owner is listened to, and only
  a look that reached Xen Orchestra. **A compromised coordinator can push a
  "pool lost" that is not true**, as it can push anything, with a Reconnect
  button for any address it likes. The worst that follows is a reconnect the
  person approved with their face or their password: the phone opens a kept
  sign-in only for the address it was kept for, the machine still holds the
  sign-in to that address's pinned certificate, and the job only reconnects
  servers that were not connected or carried an error. The category
  `fleet.pool.reconnect` is in the clear to Apple and Google, as the prompt
  categories are (`docs/push.md`): on a sealed push it says that a pool went
  missing, never which.
- **The edge router is built from a pinned image, with nobody's login.**
  The machine downloads this repository's own edge router image, built in CI
  from OPNsense's published nano image and published as a GitHub release with
  a provenance attestation (`edge-image.yml`), refuses it unless its SHA-256
  is the one pinned in the source, and replaces only the default
  configuration's bytes, after checking those against their own pinned hash.
  The offsets it writes at are copied from the release's manifest by a script
  that checks the manifest against the release's checksums; nothing is
  measured by hand or at run time.
  The disk goes to Xen Orchestra over the job's pinned connection. The image
  as published is kept on the pool as a template so a rebuild can copy it
  and write only the configuration's blocks into the copy, checked the same
  way first; that template is not tagged for the fleet and is outside its
  resource set, so the fleet's token cannot clone it (`vm.clone` asks
  `administrate` on the template, measured refused) and no box offers it for
  sessions. The token can see it: Xen Orchestra 5.211.0 shows a user who is
  not an admin every object (`docs/hypervisors.md`, "What Xen Orchestra lets
  whom do"), so its being kept is no secret, only its use. The router
  has no account anyone can sign in to (root's password is `*`) and no
  anti-lockout rule, so a lab, the only thing on its LAN side, cannot change
  the rules that keep it off the person's LAN. It is not tagged `fleetwright`,
  so the fleet's limited token cannot stop, move or delete it. Its WAN may go
  on any network the pool lists, including one outside the fleet's resource
  set, and that is the safer place: a network the fleet's VMs cannot attach
  to is one no lab can use to leave without passing through the router.
  Putting the WAN on a network the fleet may also use is still allowed, and
  leaves that way around the router open.
- **The edge filters names and watches traffic** (`docs/hypervisors.md`,
  "What the edge filters"). Names on two threat blocklists resolve to
  0.0.0.0, and DNS to any resolver but the edge is blocked; DNS over HTTPS
  to a resolver by address is not, so this stops malware that uses the
  network's resolver, not a session determined to get around it. Suricata
  detects and logs, and drops what its rules match when the policy says so,
  failing closed: an edge set to drop whose Suricata has stopped lets nothing
  out. Both are in the edge's own
  configuration, which no fleet credential can change, and both are fetched
  by the edge itself from their publishers over HTTPS: a compromised
  blocklist publisher could make names fail to resolve, not reach anything.
- **A pool master's root password** (`docs/hypervisors.md`, "A pool without
  Xen Orchestra"). Installing Xen Orchestra on a pool that has none carries the
  pool master's root password and a new admin password from the phone to one
  machine, sealed to the job's key under its own binding
  (`fleetwright-xodeploy/v1:<job>:<address>`), with the job's key signed under
  its own context over the pool master's SSH host key, which the person
  compared with the pool master's console. The machine refuses a server
  answering with any other host key before the password is offered (its own
  `known_hosts`, `StrictHostKeyChecking=yes`), types the password once into one
  OpenSSH master through `SSH_ASKPASS` from a socket only its process can reach,
  and wipes it when the master is up; nothing the installer runs can ask for
  it (`BatchMode=yes` on every client, riding the master). Root on the pool
  master is everything on the pool, for as long as the master connection is
  open: the length of the install, half an hour or so. What a compromised
  coordinator can do is what it can with a setup: refuse, delay, or send the
  request to another machine of the fleet, whose signature the phone checks
  against the one it approved. The installer it runs as root on the pool
  master and in the VM is pinned by commit and SHA-256 per file; Debian's
  image is checked against Debian's own published checksum, fetched over
  HTTPS by the pool master; Xen Orchestra's sources are the installer's
  default, `master`, unpinned.
- **Xen Orchestra's default admin password is a window.** The installer
  leaves `admin@admin.net` / `admin`; until it is changed, anything on the
  management network can sign in as admin. The machine changes it to the
  person's the moment the script says Xen Orchestra is up, over a certificate
  it made itself before the VM existed (so the pin is known and no first-use
  trust is involved), and stops rather than going on if the default no longer
  works. The certificate's key is 0644 inside that VM, whose only accounts are
  root and `xo` (with sudo, by a key nobody holds).
- **A kept acceptance is the person's earlier word, for that certificate
  only.** With it the phone sends `trust: accepted` without asking again,
  but only for a probe or a remembered path carrying the same fingerprint.
  A different certificate is asked about in full. The remembered machine
  changes nothing about where the sign-in can go: `begin` names it, the
  coordinator can still route elsewhere or refuse, and the key check names
  the machine that signed.
- **What is kept** is the limited user's token, and only on the phone that
  asked. The phone puts a key of its own inside the sealed sign-in; the
  machine seals the token to it under a binding of its own
  (`fleetwright-xosetup-handoff/v1:<job>:<address>`) and writes nothing. The
  coordinator relays that ciphertext too, and cannot swap the key, which
  came inside a seal it cannot open. The phone keeps the token in the
  Keychain (this device only) or under the Android Keystore key. What it can
  do is bounded in Xen Orchestra by the resource set. The machine that ran
  the setup holds nothing after the job; until the job is forgotten (six
  hours) it holds the sealed copy in memory, which only the phone can
  open.
- **The same token, kept in the fleet** so a session can start on a machine
  from the pool (`docs/hypervisors.md`, "Machines from your pool"). The phone
  puts the record in the person's vault as `hypervisor:<address>`: sealed at
  rest in the minting Worker, changed only by that person, handed only to a
  box whose key they approved. The coordinator relays it sealed. A box takes
  it out of the vault's answer before its hub sees it and **holds it in its
  sidecar's memory only**, so no session can read it and no disk holds it;
  a box removed from the vault stops being given it on the next pass. What
  a compromised approved box can do with it is what the resource set allows:
  clone the images in the set onto the storage and networks in the set,
  within its limits. That is the bound the token always had, now reachable
  from every box the person approved instead of from their phone alone.
  Measured on Xen Orchestra 5.211.0, the bound is wider in two ways
  (`docs/hypervisors.md`, "What Xen Orchestra lets whom do"): the token reads
  every object on the Xen Orchestra, not only the set's, and it can snapshot
  a machine it made and `vm.copyToTemplate` the snapshot, which Xen
  Orchestra counts against no limit (allowed with the set's limits
  exhausted) and leaves the token unable to delete. Filling the pool's
  storage with such copies is within its reach; an admin removes them.
- **A machine from the pool is admitted by a ticket alone.** There is no
  GitHub token beside it, so a VM ticket admits a machine: single use, at
  most fifteen minutes, bound to the person who asked, and spendable only
  at `/api/enroll/vm` (a runner's ticket is refused there, and a VM's at
  `/api/enroll/actions`). The name is derived from the ticket, never chosen.
  It travels on the machine's cloud-init drive; the machine wipes the
  drive as its first act, saying so only when the write took, spends the
  ticket after, and Xen Orchestra is asked to destroy the drive after boot.
  cloud-init's own copy of it stays on the machine's disk, for root, spent
  (`docs/hypervisors.md`, "How a clone joins"). Somebody who read the drive before
  then (a pool admin, anything that can read that storage, or any box holding
  the pool's token, G14) and spent the ticket first could enrol a machine of
  their own as that person's temporary host, be started the session asked
  for with it, and be handed their Claude login if it asked before the
  machine presented the ticket; when the machine does, it is refused, the
  fleet records `vm.ticket-reused` for the owner and the admins, and the
  host that spent it is revoked. **The Claude login is not on the drive**:
  the machine asks for it once enrolled, and the box that made it seals it
  to that machine (`vmlogin`). Reading the machine's own disk, where the hub
  keeps it, is the reach the hypervisor always had, and every box holding
  the token passes Xen Orchestra's check for it too (G14). The box checks the image it clones is one it saw tagged
  `fleetwright-image` on that person's pool, and a network one it saw on
  that pool, so the coordinator can name which of the person's images and
  which of the networks the policy allows, and nothing else.
- **A machine image's build VM reports its install** at `/api/xosetup/report`,
  without a fleet credential, because its token is one: minted by the
  coordinator only for the box running that policy job (`image-reporter`),
  one live token per job and three per job at most, kept as a SHA-256 hash,
  gone when the job ends or after an hour, and good for 140 reports (the
  session image's pull every 15 seconds through the install's 25 minutes).
  What it admits is a word from a fixed list of steps, passed to that box
  and no other; only a failure carries text, the end of the install log,
  stripped of control and direction characters and cut to 2000, and only the
  pull carries numbers, two whole byte counts up to 64 GiB, dropped when
  they are anything else. The token is written into
  the build VM's cloud-init drive, which the build deletes, and the script
  that holds it deletes itself and runs `cloud-init clean` before the VM
  becomes the template, so no clone carries it. Somebody who read the drive
  while the build ran could report a step or a count that is not true, or end the build
  early with a made-up failure, and nothing more. Every refusal is the same
  403.
- **The pool's own machine is admitted by a pin** (`docs/hypervisors.md`,
  "A machine of its own"). The coordinator gives the pin only to the box
  running that person's policy job, at most three times a job, while the
  job runs, the box may act for that person and that person still holds a
  credential that works: removing them ends the jobs they began
  (`#forgetPerson`), as it takes back their pins. "The box" is the enrolment
  that began the job, its key and when it was let in, not its name: a
  re-key, readmission or revocation of the name ends the job, so a member
  who replaces a box's key with a pin bound to its name inherits none of
  its setup, and the same binding holds for the build VM's token and for
  progress pushed to the owner's phones. The pin is
  bound to a name the coordinator chose and no host had, so it cannot
  replace an existing host's key. It is single use and lasts ten minutes. It
  travels on the machine's cloud-init drive, which the machine wipes
  first and Xen Orchestra destroys after boot, and stays in cloud-init's own
  copy of it on the machine's disk, for root, spent. Somebody who read the drive in
  those minutes could enrol a machine of their own under that name. That
  machine would be a member of the fleet with **nothing to hold**: a box is
  handed the pool's token only once the person approves its key on the
  phone, which shows its fingerprint, and nothing the coordinator or the
  box does can approve it. The machine is made with the admin sign-in,
  outside the resource set, so the limited token cannot remove it. Being
  asked first (`xo[].holder` in its health) only reorders boxes the person
  already gave the token to.
- **Or it asks to join, and the phone checks it.** From a box that says
  `holder-ask`, the person's phone makes a 32-byte secret, keeps it behind
  its owner, and seals it to the policy job; it reaches the machine on the
  same cloud-init drive as the pin. The machine asks at `/api/holder/join`
  with its key and an HMAC of the name, the pool and the key's whole hash
  under the secret. The route is open, and bounded: only a name the
  coordinator holds for somebody, for a day, three requests a name, and a
  name nobody asked for is refused (`src/fleet/coordinator/holder-joins.js`).
  **The coordinator never has the secret**, so it cannot make a proof, and
  a coordinator that listed a key of its own under the holder's name is
  refused by the phone, which checks the proof before anything is let in.
  Somebody who read the drive in the window it exists could make a proof
  for a key of their own; that is the same reach as reading the pin, and
  it ends the same way: one approval, given only to a machine the person
  just made, and which holds **one item**, the vault grant being scoped to
  `hypervisor:<address>` (`only`, `docs/vault.md`), never the person's other
  credentials. **The phone that made the machine gives that approval by
  itself** when the proof checks, with nobody present: the secret is kept
  as the fleet credential is (after the first unlock, this device only, not
  in a backup; on Android, sealed to a Keystore key that needs nobody), and
  no longer behind the owner's face. The face stood between a process
  running as the app and the approval, and that process already holds the
  fleet credential and the signing key that approve any box's key in the
  vault with no face, so it guarded nothing the rest of the phone did not
  give away. What a reader of the drive gains is unchanged: a proof for a
  key of their own, which the phone would let in to hold that one item,
  exactly as the person's tap would have, since the tap checked the same
  proof and nothing else. A secret from before stays behind the face and is
  read only from a tap.
- **Working a machine** (`vmctl`, `docs/hypervisors.md`, "Working a
  machine"). The box works only a machine it tagged as made for the person
  asking, under that person's pool token: restart, a size within the
  resource set, an end no later than 350 minutes from when it was made, or
  an end now. A compromised coordinator can do to a person's machines what
  that person could, and nothing to anybody else's. The console is Xen
  Orchestra's own page, signed in to there; the phone never holds the pool's
  token for it.
- **What a pool's machines may do from chat** (`docs/hypervisors.md`,
  "Machines made here"). The two grants, updates and reboot, are applied by
  the machine's own join script, as root, on its first boot, from the file
  the box that made it wrote, and never by a running service. The answer is
  the owner's: sealed in the policy for the pool's own machine, and kept in
  the pool's record in their vault for the rest, which the coordinator
  cannot write. A box that makes the machine already writes its whole first
  boot with the pool's sign-in, so the answer gives it nothing it did not
  have. A compromised coordinator cannot turn either grant on.
- **The edge routers' key** (`docs/hypervisors.md`, "Watching the edge
  routers"). Each router has one API user with no password and a key whose
  privileges are the CARP, Unbound, gateway and dnsmasq status pages, plus
  `user-config-readonly`. OPNsense has no read-only form of those pages, so
  **the key can stop or start Unbound and dnsmasq, and put CARP into
  maintenance**: machines behind the routers would lose names or their
  gateway until it is undone. It cannot change the configuration, so the
  firewall's rules stay as built, and it cannot read or clear the logs. The
  API answers only HTTPS to the WAN address from private addresses, with a
  certificate the job made and the box pins, so the key is sent to nothing
  else. The key lives in Xen Orchestra where only its admins read it (the
  preferences of a user made for it, `fleetwright-edge-keys`, beside the
  pair's CARP password; the routers carry only the certificate's pin and a
  hash of the password), in the person's vault beside the pool's token, and
  in the memory of the boxes they approved for the pool. Until G14 it was in
  the routers' `xenStoreData`, which every user signed in to that Xen
  Orchestra reads. A compromised coordinator sees none of it: the key reaches
  the phone sealed, and the vault keeps it sealed. **On Proxmox VE**
  (`docs/proxmox.md`, "Watching it") the same key, with the same privileges
  and the same pinned certificate, is made on the node by its setup and kept
  in `/etc/pve/priv`, which only root reads; it reaches the phone in the
  setup's line beside the cluster's token, which is held to the same care,
  and the boxes from the vault. The cluster's token gains `VM.Audit` and
  `VM.GuestAgent.Audit` on the router alone, to find its address.
- **A pool's page from away** (`xolook`, `xoact`, `docs/manage.md`, "From
  away"). A box that holds a person's pool token reads the page for their
  phone and seals it to a key the phone made for that one look, so the
  coordinator relays a map of the pool it cannot read. An action names a
  method from the page's own list and an object id, held to that method's
  shape by the coordinator and the box, and runs under that person's token:
  what a compromised coordinator gains is what it already has by starting a
  session on that box, and the box picks the token by the person asked for,
  never another's.
- **Machines kept ready** (`/api/vm-standby`) are made exactly as one asked
  for by hand: a single-use ticket bound to the person, a box holding their
  pool, inside the resource set's limits. What changes is time: a kept
  machine holds the person's Claude login, and its cloud-init drive's ticket
  is spent, for up to 350 minutes before any session uses it. A machine a
  session has used is never handed to another. Keeping none, or fewer, ends
  the rest.
- **Machines behind the edge router are fenced from each other**
  (`install/fleetwright-net`, `docs/hypervisors.md`, "Machines that work
  together"): at every boot each drops connections opened to it from the
  uplink except by the router, and powers off if it cannot. The fence is in
  the machine, so it holds against the other machines and not against its
  own root, which can only expose itself; it does not stop forged frames on
  the uplink, which the router's rules and a lab of its own are for. A
  **group network** has no interface off the pool and is made by the policy
  job with the admin sign-in, so a group is reachable only by the machines
  put in it. **A group is the pool's, not a person's**: two people who keep
  tokens for the same pool share its group networks, and machines either of
  them puts in group 1 reach each other. A compromised coordinator can put a
  person's new machine in one of their pool's groups, and so beside whatever
  else is in that group.
- **A session's archive** (`start.archive`, `docs/linked-repos.md`) is a
  repository name the coordinator sets from the starter's link, so a
  compromised coordinator can change where a session's work is pushed. Two
  things bound it, both on the host. The push is made with the **starter's
  own** GitHub credential (their connection, or on a runner a token minted
  for them), so it lands only where they could already push. And the host
  asks GitHub, with that credential, whether the repository is **private**
  immediately before every push and refuses a public one, so a session's work
  cannot be aimed at a world-readable repository from here. What it can still
  do is send a session's work to a different private repository the starter
  can push to, or name none, which loses a copy and nothing else. The
  minting Worker's role and runner-repository checks answer for a private
  repository only inside `FLEETWRIGHT_GITHUB_MINT_OWNERS` (outside it, a
  runner check is answered for a public repository and nothing else), so the
  App's key is not an oracle over which private repositories exist elsewhere.
- **A session's checkpoints** (`start.checkpointBranch`,
  [checkpoints.md](./checkpoints.md)) are **not** the coordinator's to set,
  unlike the archive: the branch, the interval and whether a public
  repository is allowed are three parameters of the start, signed with it.
  On a box that takes only what a person signed, a compromised coordinator
  that adds one, or turns `checkpointPublic` to `yes`, breaks the signature
  and the start is refused; a grant covers a checkpoint only when it names
  each checkpoint parameter the start carries, and a session's own grant
  covers none (`delegationGap`). On a box that takes unsigned work it can add
  them, as it can add anything. What bounds it there is the host's: the push
  is made with the session owner's own credential, to the origin of the
  checkout the session itself cloned, pinned at first sight, never to
  `main`, `master`, `gh-pages` or the default branch, never forced, and
  never to a public repository unless the start said so. So the most it
  gains is a branch of the session's own work in a repository its owner can
  already push to; and with `checkpointPublic` forged on an unsigning box,
  that work published where the session's checkout already came from. It
  cannot aim a checkpoint at a repository of its choosing: no parameter
  names one.
- **A lab is an interface on the edge router, and its session holds no key**
  (`docs/hypervisors.md`, "Labs"). Lab networks are made by the policy job
  with the admin sign-in, attached to the edge, and given rules in its
  configuration, which nothing in the fleet can change: nothing private,
  names only from the edge, then the internet (open) or HTTPS to the
  coordinator and Claude's required hosts and nothing else (closed). A
  closed lab resolves only those same hosts and the names under them, and
  is refused every other name, so it cannot carry data out in its lookups
  (an edge built before that was written keeps answering it any name until
  the edge is rebuilt). One machine is put on a lab at a time, by a box
  that saw it empty and looks again after; the coordinator holds a lab from
  the ask until the box sees the machine there. A compromised coordinator can
  put a person's new machine in a free lab of their pool, open or closed,
  which is what they could ask for themselves; it cannot change a lab's
  rules. The admin's limit on how many labs one person may hold is the
  coordinator's to keep, so a compromised one can ignore it: that costs
  other people a free lab, not anyone's isolation. Seeing inside a lab would
  need a way into the edge, and the one that exists is the routers' watch key
  (the edge key bullet above): status pages and `user-config-readonly`, no
  log pages, held by the boxes the person approved for the pool and never by
  a session. So it cannot read a lab's firewall log, and nothing a session
  holds reaches the router at all. Handing a lab's log to its session is
  designed and not built (`docs/hypervisors.md`, "Seeing what crossed a
  lab").
- **SSH keys** are public keys, kept as the named secret
  `SSH_AUTHORIZED_KEYS` and checked on the phone and on the box to be public
  keys and nothing else. They go on the machine's cloud-init drive beside
  the ticket, and give their holder the `fleetwright` account with sudo on
  machines made for that person. A machine on the uplink is reachable only
  from behind the edge router; one started on a network of the person's own
  is beside their own machines, which is why that is a choice and never the
  default.

**A device's own GitHub sign-in, and the dispatch it makes.** Starting a
runner no longer needs a permanent box (`runner-central.md`, "Without a
permanent box"), so two more routes carry something through the coordinator.

- **`POST /api/runners/dispatch`** gives the signed-in person what `provision`
  would have sent a box: the repository, the workflow and a ticket. Nothing
  new is minted; the ticket is the same single-use one. A compromised
  coordinator can name a different repository or workflow, and the device then
  dispatches there with the person's own token, which is a dispatch the person
  could have made themselves and one the device's own screen names. It cannot
  make the device send it the token: the dispatch goes to `api.github.com`.
- **`POST /api/runners/cancel`** gives the signed-in person which Actions run
  a runner of theirs is, so a device holding its own GitHub sign-in can end it
  early (`endrunner` does the same through a box). Only the runner's owner is
  answered, admins included, and somebody else's runner, a name that is not a
  runner and one that has gone get the same refusal, so it says nothing about
  which runners exist. Nothing in it is a credential. A compromised
  coordinator can name another run, and the device then cancels a run the
  person's own token can cancel, which is something the person could have
  done themselves; it cannot make the device send it the token.
- **`/api/github/device`** relays a phone's GitHub sign-in to the minting
  Worker. The code GitHub sends back passes through the coordinator's callback,
  and is useless without the PKCE verifier, which is only on the phone and in
  the sealed request. The request is sealed to the minter's key, which the
  phone takes from the minter itself (below), and the answer to a key the
  phone made for that request; the minter
  makes the exchange with the client secret, which is now in the minter as
  well as the coordinator. What the coordinator can do is deny (drop either
  message) or, holding the secret already, run a sign-in of its own through a
  page it serves, which is no more than it could do before this route existed.
  It cannot read a token a phone was given.
- **`POST /api/github/orgs`**, an admin adding a GitHub organization to a
  fleet of its own, carries a fresh GitHub sign-in **sealed to the minter**
  (`fleetwright-org-proof/v1`, `src/fleet/minter/org-proof.js`): the code, its
  PKCE verifier, the redirect, the organization, the fleet's id and the time.
  The coordinator relays the blob and cannot open it. The minter checks the
  fleet named inside is the one the coordinator named and the proof is at most
  ten minutes old, exchanges the code with the App's client secret, asks
  GitHub with that user-to-server token whether the account is an active
  admin of the organization and whether the App is installed there, revokes
  the token at once, and writes the organization to the fleet's list itself,
  answering the coordinator only the organization and the GitHub login. So
  the coordinator, and on our coordinator the operator, never holds the
  admin's token, which carries the App's write permissions on everything the
  person can reach for eight hours, and cannot add an organization nobody
  proved: the minter's own add route refuses an unproven add for a fleet of
  its own (`unproven`). A refresh token, where the App issues expiring tokens,
  is dropped unsent: GitHub revokes one only with the person's whole
  authorization, which would sign their phone out of GitHub too. What a
  dishonest coordinator can do is deny (drop the request), or relay one
  fleet's proof to another, which the fleet id inside the seal refuses.
- **On the phone** the token is in the Keychain or under the Keystore key that
  already guards the fleet credential, and starts that person's runners from
  their repository. It is the person's own user token, so it reaches what they
  can reach on github.com through the App's permissions, for eight hours, and
  is renewed with a refresh token kept the same way.

**Each person's vault, and what it adds.** `POST /api/vault` and the `vault`
frame carry every person's GitHub, Cloudflare and Claude credentials and named
secrets through the coordinator, so they are accounted for here
([vault.md](./vault.md)).

- **A person's request** is sealed on their phone to the minter's key,
  with their GitHub token inside, and the minter decides whose vault it is
  from GitHub. The coordinator adds which signed-in account sent it, and the
  minter refuses unless that matches the account named inside the seal, so an
  honest coordinator stops one member filing credentials under another's name.
  A dishonest one can at most file a person's *own* credentials under the
  wrong fleet account, which is no more than forging an intent's actor.
- **A box is approved by its key**, which the phone takes from the
  coordinator's list and fingerprints itself, for the person to compare with
  `fleetwright-sidecar identity` on the box. **This is the one place a
  compromised coordinator can gain credentials:** by listing a key of its own
  under a real box's name, to a person who approves without comparing. The
  phone puts the comparison beside the button, and nothing else in this design
  rests on the coordinator's word for a key.
- **A box's request** is signed by that key and answered sealed to a key the
  box made for it, **and the answer is signed by the minter**. The coordinator
  checks the key is the one the box enrolled with, and the minter checks the
  signature and the approval; a replay gets an answer only the box can open.
  What the coordinator can do is deny: drop the request, and the box keeps
  what it holds until it runs out.

  *Until the second outside review this said less than it claimed.* The
  answer was sealed and not signed, and a box's request carries the key the
  answer is sealed to in the clear, so the coordinator could write the answer
  itself: sealing to a public key says who can read, never who wrote. The
  review did it twice against the merged code. A box nobody had approved for
  a member's vault was told it was approved, and took a custodian's
  `enginesignin start`; and a box was handed a `codex` item for a member that
  no custodian had kept, which that member's next Codex session there would
  have run on. So "deny" was wrong by the whole of a vault: a compromised
  coordinator could put credentials of its own choosing on any box that asks
  the vault, for any person or member, and make any box believe any
  approval. **Now** the minter signs each answer with the signing key a box
  pins from the fleet's own address (the key the signed key list is checked
  with, [signed-intents.md](./signed-intents.md)), over the box's key id, the
  request's `at` and `reply`, and a digest of the sealed part
  (`src/fleet/protocol/vault-answer.js`), and a box
  sets no approval, hands its hub nothing and forgets nothing on an answer
  whose signature does not hold (`sidecar.js`, `#askVault`;
  `test/vault.test.js`). **Still open:** a box from before the check opens
  whatever is sealed to it, until it is updated; and the coordinator's own
  `not_this_box` still makes a box forget what it holds, which only takes
  away.
- **What a box holds** is access tokens, a Claude setup-token and named
  secrets, never a refresh token, in 0600 files the box's own sessions are
  given through the broker. That is less than a box holding a linked
  connection, which keeps the refresh token.
- **A person removed from the fleet** is served to no box. A removal is the
  coordinator's, so beside each box's request it lists every fleet account
  with a credential that still works, and the minter gives nothing for a
  grant whose account is not on it: no item, no Claude login, and no renewal
  of their refresh token. Until the eighth audit the minter never heard of a
  removal, and every box the person had approved went on being given their
  sign-ins, renewed on each ask, while the hand-back's `unlink` cleared only
  the box's own links (r8-leads-1). The list can only take away: a dishonest
  coordinator that lists somebody removed gets what every box got before the
  list existed, and one that leaves a member off denies, which dropping the
  request already could. A coordinator from before the list sends none and
  is served as before. Grants are filtered, not deleted, so a person who
  signs in again is served again, and their refresh token stays sealed in the
  minter, renewed by nothing, until then; revoking it at the provider is the
  person's, or the operator's.

**Where the minter's key comes from.** Every phone request and every Claude
deposit is sealed to the minter's deposit key, which the minter makes and
keeps in its own Durable Object. Phones and `fleetwright-claude-login` ask the
minter for it at `/.well-known/fleetwright-minter` on the fleet's hostname, a
path the deploy routes to the minting Worker; a route runs before the
coordinator's Custom Domain, so the coordinator's code is never asked and
cannot answer with a key of its own. The deposit tool also refuses when the
coordinator names a different key. On a fleet whose deploy gave the minter no
route, that path reaches the coordinator, which has no such path, so the
lookup fails and the person is asked for a pin; coordinator code changed to
answer it would be believed, and changing that code takes the same deploy
access that could replace the minter's, which is the bound below. A phone uses
a saved key only when the lookup fails, so a rotated key cannot leave it
sealing to the old one; `fleetwright-claude-login` takes `FLEETWRIGHT_MINTER_KEY`
over the lookup, for a person who wants a check outside that bound and sets it
for the one run.

**The minter's copies outside it** (`docs/vault.md`, "Kept a second time,
outside the minter") add two places within the same account bound. The R2
copy is sealed to the deposit key, so read access to the bucket gives
ciphertext and the fingerprint of the key it is sealed to. The keys in Secrets
Store can be read only by a Worker the account binds them to, which is the
deploy access the bound already names. The one-time export is answered at the
public address only while the operator has set `FLEETWRIGHT_MINTER_EXPORT_TO`,
and only sealed to that key. Setting it takes the same deploy access. Left
set, it hands out only ciphertext for the holder of that key.

**The minting Worker's own bound, which is a different compromise.** Whoever
can deploy to the Cloudflare account can replace the minter's code and capture
every token it signs from then on — for every repository of every account on
`FLEETWRIGHT_GITHUB_MINT_OWNERS` the App is installed on, and, by editing that
list or ignoring it, every installation — and open every Claude login the
minter keeps, since new code runs with the deposit key, and every phone
sign-in it finishes from then on, and every vault, refresh tokens included. Secrets cannot be read
back out of Cloudflare; code can be swapped. So the account and the API token
that deploys to it are the boundary for both keys, not the coordinator.
Rotating the App key on github.com ends the first. For the second, a new
deposit key makes every kept login unreadable, but a token already captured
lasts its year: Anthropic's documentation does not say where a person revokes
a setup-token, and this page will not guess.

**Duration:** until redeploy / secret rotation. There is no per-intent signature
to expire.

**SEC-COORD-1** — The set of verbs a compromised coordinator can drive MUST be
kept in sync with the stated blast-radius sentence, or the sentence removed.
Adding a verb that reads or writes a credential widens the real bound and MUST
update §4.1 in the same change.
*Falsify:* diff the `VERBS` table (`intents.js`) against §4.1's capability list;
any verb here that is not accounted for above is an unreconciled widening.

**SEC-COORD-2** (PER BOX; ON BY DEFAULT, `signers`) — Device-signed intents,
verified host-side against a key the coordinator did not vouch for, reduce
this bound to "deny service" for everyone who signs. For a person who has
listed no key, and on a box whose operator set the switch to `off`, no
document may claim the coordinator cannot forge an instruction. Designed in
[`signed-intents.md`](signed-intents.md): the
minter, which already decides who a person is from a GitHub sign-in the
coordinator cannot make, becomes the directory of phone keys, and a box pins
the minter's own key from an address the coordinator never serves. Phase 1 is
built: a box checks every intent's signature against that list and counts what
it found in its health (`intent-keys.js`), and refuses nothing for it. Phase 2
is built for the phones: they sign each intent that names its box, with a key
the minter lists, and the coordinator carries a signature only with what it was
made over. Phase 3's switch is built, and `signers` is its default: a box run with
`FLEETWRIGHT_REQUIRE_SIGNED=all` refuses whatever a person did not sign or
delegate, so on that box the bound narrows to denial of service, plus what the
people on it delegated (each delegation names its verbs, boxes, parameters and
a window of at most a month, and is revocable at the minter), plus the three
verbs the coordinator says alone (`forgetperson`, `vmlogin`, `mint`), each
checked or harmless as `signed-intents.md` argues. `signers` gives the same
bound for every person who has listed a key and for anything with nobody named,
and leaves a person with no key where they were: a coordinator can act as them
on that box, which it can only because they sign nothing. So on a box left at
the default, the bound above still holds whole for people with no key and for a
box whose operator set `off`. A member with no phone lists a key from a browser
through the minter's signing page, on a hostname the coordinator does not serve
(`sign-page.js`), which signs only a Claude sign-in made on one machine
(`setuptoken`), in intents it builds from what the person did on it; the
coordinator still serves `/me`, which carries what that page sends, so it can
drop it, or offer a machine's key of its own to approve, which the page shows
by a fingerprint to compare with what the machine prints. A key from either is listed by whoever
finishes a GitHub sign-in as the person, so a coordinator that phishes that
authorization gets a key listed, phone or browser alike.
Who is an admin stays the coordinator's word, and so does who is a member,
which is worse than it sounds: the minter lists keys for whoever the
coordinator says is in the fleet, so a throwaway account it lists signs as
itself. A box can therefore **pin its own admins** (`pinned-admins.js`,
`signed-intents.md` "Pinned admins"): once it pins anybody, `reboot`,
`upgrade apply` or `held`, `update`, a new `channel` or `sandbox` image and a `restore`
of somebody else's work need one of their signatures or delegations, whatever
the coordinator says. The first pin is set on the box by its operator
(`FLEETWRIGHT_ADMINS`, `fleetwright-sidecar pin-admin` as the sidecar's own
account; root is refused wherever another account could change the way to
the record, per G10), never over the wire, and over the wire only a pinned
admin's own signature adds or removes one, and a removal always keeps somebody
who can sign. A box
that pins nobody is where it was: the coordinator's word decides those verbs.
Pins hold only where the sidecar's account is not the session user's: on a
Mac (`SIDECAR_USER=$RUN_USER`, sessions outside containers), on a Linux box
where the installer fell back to the session user for the sidecar, and on a
git checkout, a session runs as the account that owns `pinned-admins.json`
and can reset or rewrite it. And a box that is itself a virtual machine can
still be rebooted or deleted through the hypervisor's token (`vmctl`,
`xoact`), which never reaches its sidecar.

**What the upgrades grant reaches now includes held-back packages.** The same
sudoers rule that starts the system upgrade also starts
`fleetwright-upgrade-held.service` (protocol 24), which upgrades what
`apt-get upgrade` keeps back and so may install new dependencies and remove
packages. The service user chooses only which held-back packages to name and
which plan id to send: root takes every name from apt's own answer of what is
held back, refuses anything else, and works the plan out again, so the
request cannot add a package apt was not already offering, an option, or a
plan other than the one a person was shown and confirmed on a phone
(`install/fleetwright-upgrade-held`, `test/upgrade-held.test.js`). A box whose
operator wants none of this answers no to the upgrades grant, as before.
*Falsify:* on a box with the switch set, send it an unsigned `start`, one signed
by a key the minter does not list, one carrying a delegation that covers another
session, or one carrying a delegation its maker revoked; `sidecar.js` must refuse
each with `signature_required` (`test/vault.test.js` does). With `signers`, an
unsigned `start` naming nobody must be refused, and one naming a person whose key
the box has seen must stay refused after a restart and after a key list that
leaves them out. On a box without the switch, nothing is refused for a
signature. On the signing host, every POST route of the minter must 404 and the
page must sign no verb outside the five (`test/sign-page.test.js`). On a box
that pins nobody, a signed `pinadmin` naming its own signer must be refused and
write nothing; on one that pins somebody, a delegated `pinadmin` and an
unpinned person's `reboot` must be refused, and a `forgetperson` for the last
admin must leave them pinned and the box refusing everybody, as must one for
the last admin who can sign beside an admin who left or an address no key is
listed for; a signed removal that would leave only such an address must be
refused; a box holding a key list past its age must report `unchecked`; a
waiter that found a dead lock must not remove the live one another waiter took
in its place; and `pin-admin` run as root must refuse and write nothing in the
sidecar's directory, nor through a link that account owns, nor in a directory
of root's under one another account can change (`test/pinned-admins.test.js`
does).

**`enginesignin`, which puts a sign-in on a box, and what it adds to this
bound.** Protocol 22 lets a custodian have a machine sign Codex or OpenCode
in for a member with the engine's own device code
([engines.md](./engines.md), "Signing in on the machine"). The sign-in is
made on the machine and stays in that member's engine home there; what
crosses the fleet is a page and a short code that a person enters under
their own account. That code is the thing to protect: a coordinator that
could read it could enter it first under an account of its own, and one
that could put a code of its own in front of the person would have them
sign the coordinator's machine in as themselves.

- **The coordinator cannot ask.** A box takes all four actions, `status`
  included, only with a custodian's signature over the request or a
  delegation that names the member, checked against the minter's signed
  list, whatever the box's signature mode (`sidecar.js`, `#signInAs`). No
  delegation a phone makes carries the verb.
- **It cannot read the answer.** A phone sends a key of its own inside what
  it signs (`reply`), and the box seals the page, the code and the account
  to it. Swapping or dropping `reply` breaks the phone's signature.
- **It cannot write the answer.** The box signs what it seals with the key a
  custodian approved for the member's vault, over the request's own id, and
  the phone holds that key to the grants in the vault's own answer to the
  phone, which the coordinator cannot write because a phone's `reply` to
  the vault travels inside a request sealed to the minter.
- **Nor the sentence beside it.** Where the sign-in stands, the engine's
  sentence for a failure and when the code runs out are inside the seal and
  signed (`state`, `detail`, `expiresAt`), and a phone draws nothing in the
  sign-in sheet that came from outside it: a refusal is the phone's own
  sentence for the refusal's code.

  *The second outside review found the last point false as first built.*
  Those three were only beside the seal, in the clear, and both phones drew
  a refusal's `text` and a failed attempt's `detail` as they came. So a
  coordinator could answer a custodian's request with a sentence naming a
  code of its own, next to the page button that had passed every check.
  The box now signs them, and the phones stopped drawing what is not
  signed.
- **Nor tell a box it is approved.** A `start` is taken only by a box
  approved for the member's vault, and the box knows that from the vault's
  answer, which the minter now signs (the vault bullets below). Before
  that the coordinator could write that answer too.
- **Nor sign a person in for themselves.** Since protocol 25 a request
  with no `member` is a person's sign-in of their own engines, into their
  own engine home (`fw-engine-own.<tag>`, never the home of a member filed
  under their address). The box takes it only over that person's own signature,
  or a delegation they made that carries `enginesignin`, and refuses one
  that somebody else signed or nobody did, so naming a person as the actor
  is not enough. It is approved, signed and sealed exactly as a member's
  sign-in is, against the person's own vault.

**A start that names no member runs on what the person signed, or on
Claude Code.** `memberEngines` is set by the fleet (`setBy: 'fleet'`) and is
in nothing a person signs. On a member's start that is right: it is cut
from the member's record. On a start with no member it would have been the
coordinator alone choosing which of the person's own sign-ins, or which of
their paid API keys, their session runs on. So the box takes a person's own
engines only from the signed `engines`, and drops `memberEngines` from a
start that names neither a member nor `engines`, which then runs Claude
Code (`src/fleet/host/sidecar.js`). What the box leaves out of a signed list
it says, in the reply's text and as `enginesLeftOut`, and when it cannot
tell what it runs it refuses a list beyond Claude Code (`cannot_tell`)
rather than guess. And `boxengines`, which decides what every next session
on a box may run, a paid provider among it, is box-wide on a box that pins
its admins: a write is taken only from a pinned admin (`isBoxWide`).

**What is still the coordinator's here:** to drop, delay and refuse; the
unsigned clear copies of `state` and the times, which decide nothing a
person relies on; who is shown `health.engineSignins`, and so who learns
that a member is signed in to an engine on a machine since when (never the
account), and, for a person's own sign-in, that the entry tagged with that
person's `ownerTag` reaches only them, which is the coordinator's filter and
the coordinator's to break. **And outside it:** the MCP tool, which has no key to seal to and
no vault answer to hold a machine's key against, so its answers are clear,
the coordinator reads the code and can enter it first, and the tool says
all of that after every answer (`src/mcp/server.js`); a phone or a box from
before this round, which draws or takes what the newer ones refuse; and a
pasted item, which is a vault item like any other.

**Sessions that start sessions (protocol 26), and what they add to this
bound** ([session-trees.md](./session-trees.md); §9-G17). A person may let
one session start sessions of its own: the phone signs the start with a
`tree` and a **spawn grant**, a delegation whose signed `spawn` names that
tree, a depth of at most three, a count a day of at most fifty, a mode and
the engines its children may run on (the fleet's setting as the phone read
it, `""` for Claude Code alone), for seven days at most. The session asks its own box over its hook socket,
and the coordinator starts each child under the grant.

**Who enforces what, said plainly: the coordinator enforces depth, the
fleet-wide daily count and the model; the box enforces seven days, mode,
its own daily count, members and tree scope.** The coordinator checks no
signature: it holds the request to the shape of a grant in the person's
name for the tree, and keeps grants it never verified. The model it
enforces is a placement rule, inside the line the person signed; the box
holds a child to that line itself. So the box's checks
are the guarantee, and a box makes them **whatever its signature mode**,
`off` included: a start that carries a tree, a depth or a parent is taken
only over the person's own signature, or the spawn grant for that tree
(for a root, also a placed grant that signs `tree`), verified against the
minter's list, holding for seven days, in its tree and mode, as exactly
the grant's member or as nobody's where it names none, and no deeper than
it says; only where sessions are contained with their own hook sockets;
and within the box's own count of that grant's children today, kept on
disk under the signer and the grant's id, so a restart is not a new day. A
`peek` or `stop` under the grant reaches only a session the box's own
record puts in that tree below its root, never the root itself. What a
child runs on is the grant's signed line, narrowed by the machine's own
admins' setting where they set one, which the box applies itself over
whatever engines arrived. The fleet-wide setting reaches a child only
through the phone that read it into the grant: a later change can narrow a
grant's children, through the coordinator, and never widen them. On the
box, a session's asks are collected only by the sidecar with its own token
and never by anything that sends a browser's headers, a session is put in
a tree only by the sidecar, and one session asks at most six times a
minute.

- **What a lying coordinator can do**, under a live spawn grant: start up
  to the grant's `perDay` sessions on each box a UTC day; at any depth the
  grant allows, because `treeDepth` and `treeParent` are its to write; with
  any task and title, which the grant does not sign; on any engines inside
  the grant's signed line, narrowed by a machine's own setting; as the
  grant's member, or as the person where it names none; and read or stop
  any child of that tree on a box, because the box checks the tree and only
  the coordinator checks that the target is below the asker, though never
  the root. It cannot use the grant in another tree, in another mode, as
  another member or as the person where it names a member, on an engine or
  model the line does not name, past seven days, after the minter lists it
  revoked, or on a box whose sessions are not contained; and it cannot head
  a new tree, which needs the person's own signature or a placed grant that
  signs the tree.
- **What a lying box can do:** under-report its own session's depth, which
  makes a deeper tree, never a bigger one, because the day's count is held
  by the coordinator and by every other box. The coordinator takes the
  deeper of what an ask says and what the box last reported. It believes a
  box's session to be a person's only where that box may speak for that
  person at all (`believedCreator`), and answers an ask only from a box
  that speaks 26 and says its sessions are contained.
- **A replayed ask.** The coordinator does not tell a repeated ask id from
  the same box apart, and answers it again. Sending one needs that box's own
  authenticated connection, and what it starts is held to the grant's day
  and to 30 asks a minute from a box.
- **A person's own fleet MCP connection inside a session is outside all of
  this** (the owner's answer to Q1: left as it is, and said here and in
  [mcp.md](./mcp.md)). Nothing puts the fleet's MCP into a session, but a
  person can put their own credential into one, and that session can then
  `fleet_start` and `fleet_delegate` as them, with their rights: no depth,
  no daily count, any engines and model, and on a box that takes only what
  a person signed, under the MCP client's grant of up to a week. The
  coordinator cannot tell that client is inside a session. The in-session
  tool this round adds is not that connection: it holds no credential, and
  reaches only its own box's socket.

**MCP tasks (protocol 36), and what they add to this bound**
([mcp.md](./mcp.md), "MCP tasks"). An MCP client that declares them is answered
a handle for a message that has to wait, a start or a delegation that went to
work, and an await still going, and follows it with `tasks/get` until the
coordinator has an outcome. The coordinator keeps each one
(`src/fleet/coordinator/mcp-tasks.js`, a row each in the Durable Object) under
the person the credential acts for, and nothing else is a key to it.

- **Whose it is.** One is made only over a session the registry lists on that
  box that the person may act on (`mayActOn`, now), and a box's event ends one
  only when its person may act on the session the event is about, by the
  registry's claim then. A name nobody holds and a session somebody else does
  are refused in one sentence. Before this, a name the registry did not list
  was taken as the person's own, so anybody could follow a name before it was
  taken and be handed, in the result, the question of whoever took it.
- **Who may poll.** `GET /api/mcp/tasks/:id` and its `cancel` answer only the
  credential's own person, on every request, whichever of their credentials
  made it. Whether they can still see the session is asked again at each poll
  (`#mayStillFollow`), so a revoked credential, a lost membership or a session
  no longer theirs reads the same as an id that never existed: one sentence,
  `-32602` on the wire, `404` on the route, so it says nothing about which. An
  id is 128 random bits and is not the authority. `test/mcp-tasks.test.js`
  holds a second person's poll to that answer.
- **What a result carries.** The fleet's own sentence about the session or the
  message, as `fleet_await` and the feed already say it to the same person: a
  message's MCP task never holds the message's words, which the coordinator
  never had. Cancelling one stops following it and touches nothing on any box.
- **What a lying coordinator can do:** what it already could with
  `fleet_await` and the feed: finish an MCP task early or late, or with words
  that are false. It cannot use one to act: a task is followed, never obeyed.
- **What a lying box can do:** say of its own session or its own message that
  it came back, ended, or was typed, which ends the MCP tasks that follow that
  session or that message id **on that box**, and no other box's; a
  message's only where the box names that MCP task's person as its sender. A box under
  36 sends no message id, and no MCP task is made for a message to it. The
  outcome is what the box reported, as `fleet_await` reports it, and the
  coordinator checks the status itself once a poll interval where no event
  came, rather than taking silence as an answer.
- **Over HTTP**, a request that carries an `Origin` is refused before
  anything is read unless that `Origin` is this coordinator's own address or
  exactly one of Anthropic's own clients (`https://claude.ai`,
  `https://claude.com`, `https://www.claude.com`), which are allowed; a
  request with no `Origin`, which is every client that is not a browser, is
  not refused for it. A modern request whose
  `MCP-Protocol-Version`, `Mcp-Method` or `Mcp-Name` disagrees with its body is
  refused, so a page cannot make a logged-in browser's request look like
  another method; `Mcp-Name` is read only as SEP-2243 writes it, so what reads
  the header in front of this server and what reads the body cannot disagree.

### 4.2 Compromised host (root on the box)

**Bound:** total for that host and everyone who linked on it. Root reads every
member's linked credentials and `<row>.env`, and — because the refresh token is
on disk and the client secret sits in the sidecar's memory, which root can read
(§9-G2 moved it off disk, not off the box) — can mint fresh GitHub tokens for
those members **for as long as the refresh chain lives**, re-minting after each
provider revocation. It cannot reach other hosts (it holds only its
own P-256 key) and cannot forge the coordinator.
*This is the intended bound* — `trust.md`'s "spread minting keys across hosts so
a host compromise costs that host's access." SEC-HOST-1 makes it a rule.

**SEC-HOST-1** — A host MUST hold credentials for no principal but itself and the
members who chose it. No host may hold a fleet-wide credential.
*Falsify:* `fleet-identity.js` refuses coordinator operations; assert no host
code reads another host's key. There is no fleet-wide admin credential left to
read: the admin token was removed on 10 December 2026.

### 4.3 Local process on a host reaching loopback (NEW — see §6.4)

**Bound:** full fleetwright authority, including the credential verbs, for any
local process that can present the token — which since §9-G6 means any process
that can **read `${stateDir}/api-token`**, not any process that can reach
`127.0.0.1:8790`. A token is generated whenever none is configured and the
check fails closed, so a non-service local uid is refused rather than served.
The old justification — "reaching it means shell, which is game over" — no
longer has to carry the credential verbs on its own.

**SEC-HOST-2** — The loopback API MUST be token-gated, with the token generated
when none is configured and the check failing closed — never open because
configuration was skipped.
*Falsify:* `test/api-token.test.js` asserts a caller without the token is
refused, including when token generation itself failed.

### 4.4 Malicious or hijacked session

**On a box that runs sessions directly, the bound is §4.2's, not this one.** The
session runs as the service user, so it reads `${stateDir}/api-token` and drives
the hub as any actor it names, reads every person's direct config, linked Claude
credential and `<row>.env`, and types into any other session's pane (G8). What it
does not reach is the host key, which the sidecar's own account holds. A member
cannot start or resume a session on such a box unless it acts for them alone:
placement runs a member's session only on a box that reports `sandboxed: true`
or that they administer (`runsSessionsFor`, `hosts.js`), so on an operator's
direct box this bound is held by the admins' sessions and nobody else's, bar a
member's session already running there before the change (G8). The rest of
this section is the sandboxed case.

**Bound (sandboxed):** whatever the credentials it holds can do, for as long as they live
(GitHub access token: 8h, fetched per request over the broker socket; the
member's Claude credential: as long as its refresh token renews it, since the
session holds that too, SEC-CRED-2), plus anything reachable over
**open egress** (§8), or only the sites on its person's list on a box with the
allowlist on (SEC-INJECT-2). Escape from the container
lands as the host's unprivileged user **if podman is rootless** — which is the
correct posture and **UNVERIFIED**: `design.md:§10` records that all hardware
tests ran as root, so container-root → host-root is the state actually proven.
See §8 and §9-G4.

**A session its person let start sessions** can also start them, for as
long as its grant lives: up to the grant's count a day, with tasks of its
own choosing, as its person or their member, three deep at most, in its
own mode and on the engines its grant was signed with, and read or stop
the sessions below it, at most six asks a minute
([session-trees.md](./session-trees.md)). That is what the person turned
on, and each child holds the same bound as its parent. A session nobody
let start sessions is answered that it was not, by its hook socket, which
judges by the session's record and not by anything it says.

**A session with checkpoints cannot make the machine run its code, read
its token, or push somewhere else** (SEC-CKPT-1,
[checkpoints.md](./checkpoints.md)). The machine reads the session's
checkout to commit it, and the session wrote every byte of that checkout,
its `.git` included. So the commit is built in a git directory the machine
owns, which borrows the session's objects and never reads its `.git/config`
as configuration: a hook, an alias, `core.fsmonitor`, `core.sshCommand`, a
clean or smudge filter and an `include` run nothing. In a container that
build has the workspace read-only, no network, no capability and no token,
and a `PATH` the session's files are not on; the token stays in the hub,
which uploads the pack itself. What the session does control is what is in
the checkout, and so what is pushed: it can put a secret it holds into a
file, and on a start that allowed a public repository that file is
published. It cannot turn that switch on (it is signed with the start), it
cannot change which repository (the origin is pinned at first sight, and a
changed one is refused), and it cannot reach `main` or the default branch.
It can fill the branch with junk, 100MB a push at most. **What is not
closed:** git still parses objects and an index the session wrote, in a
container with nothing to reach and nothing to steal, or on a machine that
runs sessions directly as the same user the session already is.

**A session that rewrites its own container gains nothing from the hub by
it.** No hub action runs a program from a session's container: a phone's page
into one of its ports is carried by a helper container made from the image,
not by anything the session could have replaced (SEC-SESSION-7).

### 4.5 Stolen phone

**Bound:** the member's full authority until the credential is revoked. If the
phone is locked, the credential is behind the OS lock; today it is a bearer token
in the Keychain/Keystore, **not** an enclave-backed key (that is ASPIRATIONAL,
`trust.md`). So a bearer token extracted from an unlocked device or a backup
works off-device.
**SEC-ID-4** — Losing one device MUST be one revocation, never a fleet rotation.
*Falsify:* `clients.revoke(id)` leaves other rows live; `test/` should assert a
revoked token 401s and a sibling still verifies.

### 4.6 Stolen host disk / backup

**Bound:** the host private key (`0600` — but a backup copies bytes, not modes),
every `<row>.env`, every `<row>.renewal.json` (refresh tokens — the client
secret is no longer on disk, §9-G2), and every linked Claude credential under
`accounts/`. A refresh token without the client secret cannot be exchanged,
which is what the G2 fix bought: the stolen-disk case is now the inert one
`github-app.md` always described. TPM sealing (`trust.md`) is the intended
mitigation for the rest and is **ASPIRATIONAL**.

### 4.7 Malicious guest

**Bound:** a normal member's authority, plus co-tenancy on any shared host: guest
sessions run as the **same OS user** as everyone else's, isolated by container
filesystem, not by uid (`accounts.md`). A container escape crosses that, and on
a box that runs sessions directly there is no container to escape, which is why
a guest's session is not placed on one unless it acts for them alone (G8).
**SEC-SESSION-3** — The system MUST NOT be presented as isolating mutually
distrusting people on one host. People who need isolation from each other need
different hosts.
*Falsify:* `accounts.md` says this; ensure no UI/marketing surface claims
per-user isolation.

### 4.8 Network attacker

**Bound:** TLS to the coordinator and to providers; the host dials out and signs
a fresh nonce per connection, so a captured connection replays nothing
(`hosts.js`, `crypto.js`). Nonces carry a MAC proving the coordinator issued them,
so probing for a nonce is not an enrolment oracle.
**SEC-ID-5** — Host authentication MUST put nothing replayable on the wire.
*Falsify:* `test/oidc.test.js` and host-enrol tests; assert the signed value is a
coordinator-issued, single-use nonce.

**SEC-NET-1** — A phone MUST NOT send its device credential over cleartext to
anything but loopback. The coordinator URL is typed by a person, so "TLS to the
coordinator" above is an assumption about a *setting*, not a property of the
code — and an assumption is where this one went wrong.

*Found by CodeQL* (`swift/cleartext-transmission`) and true on exactly one of
the two phones. iOS had been refusing plain `http` all along because App
Transport Security defaults to off; Android shipped
`usesCleartextTraffic="true"` and permitted it anywhere. Every request carries a
Bearer credential and the replies carry session names, prompts and the signed-in
email, so a listener on the path needs to break nothing — only be present.

Both apps now refuse a non-`https` coordinator unless the host is loopback or
`.local`, and each is backed by the platform's own enforcement one layer down
(`NSAllowsLocalNetworking`, `network_security_config.xml`) so the app's rule and
the platform's rule cannot drift apart. A tailnet address is deliberately NOT
exempt: WireGuard is a good argument at the wrong layer, the app cannot
distinguish a tailnet IP from any other, and Tailscale issues real certificates
for `ts.net` names.

*Falsify:* `Fleet.isLocal` / `isLocal` in `Fleet.kt`; grep for
`NSAllowsArbitraryLoads` and `usesCleartextTraffic`, which must not appear.

**SEC-NET-2** — A credential presented as `?token=` MUST be understood as one
that has been written down. Both coordinators accept it (`credential.js`), and
so does fleetwright's own HTTP adapter, deliberately: a Shortcut's "Get Contents
of URL" cannot set a header, and §7 wanted a Shortcut to work. But a URL is
copied into shell history, proxy and CDN access logs, and a browser's history,
none of which a `Bearer` header touches — and it is the SAME credential, not a
weaker one. Neither phone builds such a URL; the exposure is the operator's
curl and the Shortcut. So: the header is the form to reach for, `?token=` is
for the one client that cannot, and a credential that has travelled in a URL
is one to revoke when the Shortcut is retired rather than one to keep.
*Falsify:* grep the two apps for `queryItems` and `?token` — they must build
none; `credentialFrom` in `credential.js` is the only reader.

**No page a browser is handed may be framed by another site.** The MCP sign-in
page, `/me`, the provider callback pages, `/privacy` and the demo Worker's
pages all carry `X-Frame-Options: DENY` and `frame-ancestors 'none'`, one value
in `worker/src/pages.js` (`NOT_FRAMED`); the relay's sign-in page carries the
same pair itself. A framed page whose button means something is a click the
framer chose.
*Falsify:* `test/worker-routes.test.js` ("no page either Worker hands a browser
can be framed"), `test/fleet-do.test.js` ("a provider callback’s page cannot
be framed").

### 4.9 Malicious contributor / compromised dependency

**Bound:** high, and mostly out of band. A malicious change to `intents.js`,
`connectors.js`, the sidecar, or the Worker can defeat any property here. The
defences are review (this document as the checklist, §11), pinned dependencies,
and the OIDC verifier being delegated to an audited library rather than
hand-rolled (`oidc.js` uses `jose`). A compromised dependency in the session
image is inside §4.4's bound already.
**SEC-BUILD-1** — Security-relevant dependencies (`jose`, the WebCrypto usage,
the sandbox base image) MUST be pinned and MUST NOT float.
*Falsify:* `renovate.json` / lockfiles; `jose` pinned per `oidc.js` comment.


### 4.10 Compromised relay

Two relays since 10 December 2026: push-apn-relay holds what delivers to our
apps, and the sign-in relay what exchanges a GitHub code. The bound below is
both together, which is the worst case and was the one Worker before then,
and it is still the sign-in relay's alone until the owner deletes the push
credentials from it; after that each has its half. push-apn-relay's code is
in `push-relay/` here for now, so what it holds and keeps can be read and is
held by its own tests (`push-relay/TERMS.md`); once it moves to a private
repository of its own, only what is sent to it
(`test/push-relay-contract.test.js`) and its terms (`relay-terms.md`) will be.

**Bound:** send, not read. The relay holds what delivers to our apps (the APNs
key, the Firebase service account) and what exchanges a GitHub code (the
client secret), so a party holding it can: deliver a notification of its own
to any device token it has been shown, carrying any words, under our app's
identity, and the phone renders it (on iOS `push.js` sends the fallback alert
in the clear beside the envelope, and a push sent without `mutable-content`
never runs the extension, so iOS draws it with its clear category, buttons
included); keep a GitHub token it exchanged instead of sealing it, for
sign-ins made through it while it is compromised; refuse or drop anything it
is asked to deliver; and see, per request, a device token, a fleet id, and
whatever a coordinator sent in the clear for a device with no key: a prompt's
question, and since G15 not its `promptId`, its digits or its answer category.
It cannot open a sealed envelope or a sealed token (it never holds a phone's
or a fleet's public key, and the coordinator seals before posting); cannot
make an envelope that opens, which is what a press answers on: on both phones
an answer goes only for a notification that opened under the phone's own key,
in the words it holds, with every field the answer acts on read from inside it
(`NotificationAnswers.decide` on both, Android's buttons drawn only then), and
a press on anything else is refused with a notice that says so; cannot speak
to any coordinator, host or session (it is posted to and never calls back);
and cannot find the devices of a fleet it was not shown, since it keeps no
token. A replayed genuine envelope is the genuine question again: refused on
iOS when its alert's words are not the envelope's, drawn in its own words on
Android, and answered only within its hour and while the host still shows that
prompt. `promptId` is a fingerprint of the screen (`prompt.js`), not a secret;
it was never what stopped a forgery. Detection: a refused press says so on the
phone, and on Android a notification asking for answers that did not open is
posted saying so; nothing marks any other forged notification, and the relay
keeps no delivery history by design, so a forged question is noticed by the
person it reaches or not at all. Revocation: rotate the APNs key, the Firebase
service account and the client secret, which the coordinator shares with it
(the push credentials only until the coordinator's copies are deleted), and
every fleet's and v1 sender's relay secret, which each request shows it in the
clear. A v2 sender has no secret to rotate: a request shows the relay a
signature good for that request once, within five minutes, and the private
key never leaves the sender's coordinator. Raised in #350 before it
was built; built without the sender authentication that issue asked for; G15.
**SEC-RELAY-1** — The relay MUST be able to deny and to originate and never to
read: nothing it holds opens a notification or a token. A phone MUST answer
only a notification that opened under its own key, in the words that envelope
holds, with everything the answer acts on read from inside it, and MUST say so
when it refuses a press; it SHOULD draw no buttons for a notification it could
not open. Both clauses hold, the second since G15, except that iOS draws the
buttons of a forged push that skips the extension and refuses the press
(§9-G15).
*Falsify:* `test/relay.test.js` reads the sign-in relay's store after a
sign-in and after a push handed on and finds a hash and a counter;
`test/push-relay-contract.test.js` shows that every request push-apn-relay is
sent carries a sealed envelope where the phone has a key; show a sealed
envelope either relay opens. push-apn-relay's own store is held by its tests,
which are not readable here. For the
second clause, send a phone that registered a key a notification with no
envelope and watch it draw the buttons — today it does.

---

## 5. Identity and authorisation — which hops verify, which carry

The distinction `intents.md` blurs. A hop **verifies** if it independently
checks a cryptographic fact; it **carries** if it forwards a claim it took on
trust.

| Hop | Verifies or carries | Mechanism |
|---|---|---|
| phone → coordinator (enrolment) | **verifies** | OIDC ID token: `jose`, issuer checked *before* key fetch, `aud`/`exp`/`email_verified`, allowlist; spent on exchange. An MCP client's sign-in asks the allowlist and invites again when its code is spent, and a removal drops the code |
| phone → coordinator (per request) | **verifies** | device token, SHA-256 hash compared timing-safe |
| host → coordinator | **verifies** | P-256 signature over a coordinator-issued nonce |
| provider redirect → coordinator (GitHub, Cloudflare) | **carries**, so it finishes nothing | the `state` names a flow and proves only who started it; the finish is a separate request that **verifies** (SEC-ID-8) |
| coordinator → host (the `actor`) | **carries** | the host trusts `fleet:<email>` because it arrived |
| host → fleetwright (`/api/command`) | **carries** | fleetwright records the actor a trusted caller states; it cannot verify |
| session → host (uuid) | **verifies** | the bind-mounted socket *is* the proof of which session |

**SEC-ID-1** — Enrolment MUST verify a real OIDC token and MUST check the issuer
against the configured allowlist **before** fetching any signing key. Deferring
the issuer check until after key fetch is an algorithm/issuer-confusion hole.
*Falsify:* `oidc.js:verifyIdToken` parses and checks `iss` before `keysFor`;
`test/oidc.test.js` covers `alg:none`, tampered payload, unlisted issuer.

**SEC-ID-2** — `email_verified` MUST be present and true (boolean or `"true"`),
and an Apple private-relay address MUST be refused with a remediating message,
not silently rejected.
*Falsify:* `oidc.js` checks both; `identity.md` documents the relay refusal.

**SEC-ID-3** — The `actor` on an intent is a **carried claim**, never a verified
fact host-side, and MUST NOT be treated as authorisation for anything the host
decides locally. The single check that is genuine — `scope: host` is admin-only
— is enforced **at the coordinator** against a device the coordinator
authenticated, and is worth exactly that and no more (it stops a *member*, not a
compromised coordinator).
*Falsify:* `core.js` gates `scope:host` on `requester.admin`; the host does not
re-check. Note the correction to `intents.md`'s "the aiming is impossible by
construction" in §9-G1.

**SEC-ID-6** — The `fleet:` prefix is the marker that the coordinator resolved an
identity against an ID token. A bare actor from `/api/command` is a claim.
Anything host-side that resolves an actor to a credential row MUST require the
prefix and MUST fail to *no* row (not to the shared box row) when it cannot.
*Falsify:* `emailFromActor` returns null without `fleet:`; `rowForActor`
null-fails; `sidecar.js` prepends `fleet:` from `intent.actor`. A length or
parsing bug that degrades a verified member into the box row is the failure
`http.js` guards at limit 134 — keep that test.

**SEC-ID-7** — An ID token MUST buy at most one credential. Its hash is kept
until verification would stop taking it, its `exp` plus the 60 seconds every
verification allows for a clock that is out (`CLOCK_TOLERANCE_S`, `oidc.js`),
on both coordinators and across a restart or an eviction, and a second
presentation is refused as `token_reused`. An operator's token at the ops host,
which buys one thirty-minute session there, is kept the same way. A hash is kept for a day at most
(`SPENT_TOKEN_MEMORY_MS`, `oidc.js`), so a token whose `exp`, with those 60
seconds, is more than a day away MUST be refused at verification: kept, a
token from an issuer whose tokens live thirty hours could be spent again
after twenty-four. A token with no `exp` MUST be refused too: it never stops
verifying, and a missing `exp` passed that comparison as false, so it was
taken and could be spent again once forgotten. Every verification in
`oidc.js` requires `exp`. The token is spent only after every other check has
passed, so a refusal does not burn it. This is not the OIDC nonce — it does
not stop a token intercepted before its first presentation — and
`identity.md` records why the nonce waits.
*Falsify:* `spent-tokens.js` is consulted last in `identity.js:identify`; the
Node state file and the Durable Object both persist `spentTokens`;
`test/identity.test.js` drives the same token twice across a restart;
`verifyIdToken` refuses a token that would outlive the table's memory of it,
and one with no `exp` at all (`test/oidc.test.js`).

**SEC-ID-8** — A provider sign-in a person starts MUST be finished only by
that person's own verified credential. The callback a provider redirects to
carries no fleet credential, so it MUST NOT exchange, link or renew: it hands
the code and state to the app, or to `/me` on the same origin, and
`POST /api/oauth/finish` behind the credential gate redeems the state only when
the requester's email is the one it was minted for. The state alone used to be the proof, and a member who
forwarded the authorize URL from their own Connect had whoever completed it
connected under the member's name, on a box the member enrolled. What remains:
on Android a custom scheme can be claimed by another installed app, so an app
that has taken `fleetwright://` on the victim's phone and is signed in as the
person who started the flow could finish it. iOS hands the redirect only to the
session that opened it, and `/me` never lets the code leave the origin. Each
person also holds a bounded share of the pending flows, so another member's
connects cannot evict a sign-in somebody is in the middle of.
*Falsify:* `PendingAuthorizations.redeem` takes the requester and refuses a
mismatch; `githubCallback`, `relayedGithubCallback` and `cloudflareCallback`
in `core.js` dispatch nothing; `test/fleet-do.test.js` forwards a link through
the routes and asserts nothing is stored until the starter finishes.

**SEC-ID-9** — A withdrawal at Apple (`consent-revoked`, `account-delete`,
and `account-deleted`, the spelling Apple's developer support says is sent)
MUST sign the person out of every fleet on the coordinator, and a fleet MUST
revoke on nothing but Apple's verified word. Apple takes one server-to-server
endpoint per App ID, so on a coordinator that holds several fleets it is the
auth host's, `https://auth.<domain>/apple/notifications`, answered by the
front door in tenant mode on `auth.<domain>` and on no other name, so a
`FLEETWRIGHT_AUTH_HOST` mistyped as a fleet's own address never makes that
fleet's path the fan-out. It checks the JWT once, against Apple's keys, the
same audiences and the same `isWithdrawal` rule a fleet uses. These carry
`iat` and `jti` and no `exp`, so `iat` is required and one older than a day
is refused, and each `jti` is written down in the directory once every fleet
took it, until it would stop verifying: the same notification sent again
acts on nobody. A payload that does not verify spends the no-fleet
rate-limit bucket, as the auth host's other refusals do. Then it tells each
fleet in the directory
that is not deleted, suspended ones included, who withdrew. BY APPLE'S USER
ID: a withdrawal carries `type`, `sub` and `event_time` and no email (Apple,
"Processing changes for Sign in with Apple accounts"), so a sign-in Apple
signed keeps that `sub` on the credential it buys, an MCP client's included,
and a fleet revokes every address whose credentials that id bought, and an
email only where Apple sent one. It signs out the address, not only what
Apple's sign-in bought: where that person also holds credentials bought by
a Google sign-in to the same address, those are revoked too, as the subject
is the person. WHAT A WITHDRAWAL CANNOT REACH: a person
whose credentials in a fleet were all bought before ids were kept, or through
Google, is not found there, and stays signed in until they sign in with Apple
again, which records the id, or an admin removes them; and a person whose
every credential there was revoked more than thirty days ago, when the
revoked row is cleared, which leaves nothing to sign out. A fleet that knows
nobody by the id answers 200, so Apple is never shown an error for a person
it has no reason to think we lack, and the `jti` is spent: sent again it would
match nobody either. What a
fleet is told is the verified result, in `x-fleetwright-apple-withdrawal` on
an internal path; the front door deletes that header from every request that
arrives from outside, as it does the fleet and operator headers, so the body
Apple sent never reaches a fleet and nobody outside can ask one to revoke. A
fleet that does not take it is asked again, up to three times; revoking is the
same the second time. Nothing counts on Apple sending the notification again:
Apple documents retries for App Store Server Notifications and promises none
for these. WHAT IS LOST when a fleet still does not take it: in that fleet,
and only there, the person stays signed in until an admin removes them or
another notification arrives. The fleet is named in the coordinator's log at
error level, and the answer is 502. No row holds a person's address waiting
for a retry. WHAT IT COSTS, in one request: the directory's list, then a
row and a telling for each fleet, and the directory asked twice about the
`jti`, 2N+3 subrequests, 2N+4 when Apple's keys are not already held and
are fetched to verify it, and more for a fleet asked again. Cloudflare counts each against the Worker's subrequest limit,
1,000 to its own services on the free plan, about 500 fleets, and 10,000 by
default on a paid one, about 5,000, raised with `[limits] subrequests` in
the Wrangler file. Past it the fan-out stops part way, and the fleets it did
not reach keep the person signed in as above. Each fleet's own `/apple/notifications`
still verifies and revokes for that fleet alone, so nothing breaks while the
endpoint is moved. Single mode is unchanged.
*Falsify:* `worker/src/apple.js`, `src/fleet/coordinator/apple-notify.js`,
`worker.js` `toObject`; `test/apple-notifications.test.js` signs a person out of
two fleets with one notification, signs nobody out on a forged one or on the
internal path from outside with a credential, never asks a deleted fleet,
asks a failing fleet again, answers 502 when one fails three times, acts on
the same notification once, refuses one a day old, takes `account-deleted`,
does not answer a fleet's own path as the fan-out, and finds the person by
Apple's user id from a notification that carries no email, as Apple's do,
through the fan-out and a fleet's own path, while one signed in before ids
were kept is not reached.

---

## 6. The protocol surface — what a host will do, and what makes a verb safe

### 6.1 The line is built, never received

**SEC-PROTO-1** — The command line fleetwright executes MUST be assembled from
literals in the sidecar's own source plus values already charset-checked by
`validateIntent`. No coordinator-supplied string may reach a shell, a tmux argv,
or fleetwright's parser as anything but a single pre-validated token.
*Falsify:* `toCommandLine` in `sidecar.js`; `intents.js` param regexes
(`NAME_RE` anchored at `[A-Za-z0-9]`, `secret` rejects whitespace/quotes/leading
dash). `test/bin-verbs.test.js`, protocol tests.

### 6.2 The verb set is the only gate

**SEC-PROTO-2** — The verb allowlist is **the** defence, not defence in depth:
`/api/command` runs any line including `/login`, and the sidecar holds its token.
The allowlist MUST validate on arrival at the host (re-validation), independently
of whatever the coordinator claims to have checked.
*Falsify:* `Sidecar` calls `validateIntent` on every message; a test feeds a
malformed/unknown-verb envelope and asserts refusal, not execution.

### 6.3 What makes a verb safe to add

This is the rule your future self needs. A new verb is safe to add **only if all
of these hold**; if any fails, it widens §4.1 and the change MUST say so.

**SEC-PROTO-3** — A verb is safe to add when:
1. it takes **no free text that reaches a terminal or a model's context** — an
   ordinal, an enum, a charset-checked name, or a `secret` typed for handling,
   never a `text`/`say`/`reply` that a `--dangerously-skip-permissions` session
   would execute (`plan.md §4`). **Two verbs do, each by the owner's
   decision and each with its bound written down:** `start.task` (v7) and
   `send.text` (v34, decided 2026-12-19; SEC-PROTO-3.1a below). Neither is a
   precedent for a third;
2. it takes **no identity-shaped parameter** (`email`/`owner`/`account`/`user`)
   — aiming is by `scope`, resolved from the verified actor, never named;
3. it takes **no path** — the coordinator cannot express a working directory;
4. it **reads or writes no credential**, OR, if it must (`link`/`renew`/
   `connect`/`unlink`), the change explicitly updates §4.1's compromised-
   coordinator bound rather than repeating the "start and stop" sentence;
5. it is a **new verb, not a new parameter** on an existing verb — a new param
   is a flag day (`bad_params` arrives after the version handshake agreed); a new
   verb degrades cleanly to `unknown_verb` on an old host.
*Falsify:* a test refuses any identity-shaped param name on any verb; `NAME_RE`
anchoring; the `secret` type's charset. Point (4) is checkable only by a reviewer
holding this list — that is what §11 is for.

**SEC-PROTO-3.1a** — `send` (protocol 34) types a person's words into a
running session's prompt. It is the one verb that carries free text to a
session that already exists, and these MUST all hold, or the change that
breaks one widens §4.1 and says so:

1. **Only the session's own person.** The coordinator places a send by whose
   session it is, with no admin bypass (`scheduler.js`, `OWNER_ONLY`), and for
   a member's session by who may *start as* the member, not who manages it.
   The machine MUST check again against the hub's own record of the session
   (`sidecar.js`, `#heldToOwner`), in every signing mode, and MUST refuse when
   the hub cannot say whose it is.
2. **Signed as a plain start is, and no more loosely.** A machine that takes
   only signed work takes a send only signed or under a grant.
3. **An MCP client under a grant of its own.** `send` is in no standing
   grant; the grant that covers it names that verb and nothing else
   (`MCP_OWN_GRANT_VERBS`).
4. **The words are never on a command line.** They travel as a field beside
   the hub's `/send <name>` line; nothing of them is read to build the line.
5. **Typed only at a resting prompt, never into a question.** A digit typed
   into a permission dialog is an answer to it. The screen is read before the
   first key and again before Enter, and Esc is never pressed at a dialog.
6. **Words, not keys.** A tab, a carriage return or an escape is refused; for
   Claude Code so is a first character of `/` or `!` and a last of a
   backslash, each of which is a command and not a message. Asked again as
   a waiting message is typed, of the engine the pane is on then: a session
   handed to its member's next engine keeps what waits, and a `!` that was
   words to Codex is a shell command to Claude Code. One the new engine
   would not read as the words sent is dropped, and said to be, and never
   typed. And only an engine runner collects its messages over its
   session's socket: a Claude Code session is refused that route, so code
   in its sandbox cannot take its person's words off the line untyped and
   have them counted as delivered.
7. **Never recorded.** No event, record, log line or notification carries a
   word of a message. What is recorded is who sent it, how many bytes, and
   what became of it.
8. **Never typed late or twice.** A waiting message is held in memory only,
   dropped after twenty-four hours, and reported dropped when the hub
   restarts. The line is read after the two-second look at a prompt and
   not before it, so a message whose day ran out meanwhile is not typed,
   and one that was typed is not left waiting. Keys that went in and never
   showed, so that Enter was not pressed, are taken back out of the prompt;
   where that cannot be seen to work, the answer and the event say the
   words may still be there.

*Falsify:* `test/send-coordinator.test.js` (1 to 3 and 7 at the coordinator),
`test/vault.test.js` "a box types a message only into…" (1 to 4 at the
machine, with real signatures), `test/send-pane.test.js` on a real terminal
and `scripts/claude-send-check.mjs` on the pinned Claude Code (4 to 6),
`test/send-queue.test.js` (6 between engines, 7 and 8),
`test/hook-socket.test.js` (6, the socket).

*What it does not close, said here and not hidden.* A person at the machine,
or on Remote Control, can type into the same prompt in the instant a message
goes in; the window is narrowed to the time between the last read of the
screen and Enter, and is not zero. A message is instructions to an agent
that may be running with its permission prompts off, so whoever may send one
may do whatever that session may do; that is why the rule is the session's
own person and nobody wider. And on a machine that takes unsigned work, a
compromised coordinator can name anybody as the sender: the machine's own
record stops it typing into a session as the wrong person, and does not stop
it typing into a session as the right one (§4.1).

**SEC-PROTO-4** — `answer` MUST remain an ordinal into a host-published option
list, and its `promptId` guard MUST keep folding in a digest of the dialog body
for the kinds that recur (§9-G3, fixed): a late tap against a same-shaped but
different question is refused, not typed into whatever is on screen.
*Falsify:* construct two permission prompts with identical labels and different
bodies and assert their ids differ (`test/prompt.test.js`).

### 6.4 The host's local API

**SEC-PROTO-5** — fleetwright's loopback API is token-gated: a token is generated
into `${stateDir}/api-token` whenever none is configured and the check fails
closed (§9-G6). The `/internal/session-start` hook endpoint is deliberately
untokened and MUST stay loopback/socket-only; its authentication is the
bind-mount, not a token (SEC-SESSION-1).

`GET /api/session-port` is the one HTTP upgrade the API answers: a byte stream
into one port of one session's container, for a phone's page through the box
([browse.md](./browse.md)). It takes the operator's or the sidecar's token,
refuses a box whose sessions are not contained (on such a box a session's
`localhost` is the box's own), and opens only a running session the hub's own
record says the named person started. The container is derived from the
session name, never taken from the caller (`src/core/session-port.js`). The
connection inside is made by a helper container the hub starts, never by a
program in the session's container (SEC-SESSION-7).

---

## 7. Prompt injection and the autonomous session

Nobody had written this down. A session is the product working as intended: an
agent that **reads untrusted content** (repository files, issue and PR text, web
pages, tool output, dependency READMEs) while holding a **live GitHub token**, a
**root shell inside its container**, **open egress**, and — by default —
`--dangerously-skip-permissions` (`src/config.js`, `FLEETWRIGHT_SKIP_PERMISSIONS`
defaults **true**).

**What this means concretely.** Injected text in any content the agent reads can
direct it to run commands, and in dangerous mode those commands run without a
human gate. The agent will faithfully use the credentials it holds. So the honest
statement is:

**SEC-INJECT-1** — The system provides **no defence against a session being
induced to misuse the credentials and access it legitimately holds.** Moving
credentials out of the session (the broker/proxy, §7 of `trust.md`) bounds
*theft* — what survives the session — not *misuse*. Any claim that containment
makes a session safe to point at untrusted input is false.
*Falsify:* there is nothing to test that would pass; this is a stated non-defence.
The test that would matter is the *absence* of egress control — see SEC-INJECT-2.

**What actually bounds it, today:**

- **Time.** A GitHub App installation/user token expires (8h). A leaked or
  misused token stops mattering on its own — *only* for providers that expire.
- **Scope.** A user-to-server GitHub token cannot exceed the installation's
  repositories (real, and free — `github-app.md`), *if* the install is on "Only
  select repositories." On "All repositories" this bound is absent.
- **Reach off-box.** Container escape lands as an unprivileged host user **iff
  rootless** (measured on rootless podman in a lab, not yet on a deployed box,
  §9-G4).

**What does NOT bound it, today:**

- **Egress.** It is open by default (§8), and SEC-INJECT-2 is the opt-in that
  narrows it. On an open box a session can POST the working tree, the seeded
  credentials, or anything it reads to any host on the internet.
- **The permission mode.** Dangerous is the default; the "safe mode" that several
  arguments lean on is not shipped as the default and MUST NOT be assumed active.

**SEC-INJECT-2** (BUILT, OPT-IN; MEASURED IN CI ON ROOTLESS PODMAN, NOT YET ON A BOX) — Default-deny egress
through a named allowlist is the control that bounds misuse to a set of
destinations. It is built as `FLEETWRIGHT_SANDBOX_EGRESS=allowlist`
(`src/core/egress.js`): each person's sessions join that person's own podman
`--internal` network, which has no route out, and a proxy container of that
person's own, on their network and the default one, is the only path (one
proxy for every person until G16); the allowlist lives in the proxy because
the network cannot express one, and so it is each person's own. Since Round
2 of the egress work the proxy is Fleetwright's own
(`sandbox/egress/proxy.mjs`, egress.md "The proxy"): `CONNECT` to port 443
for a host on the person's list, matched exactly, never to an address, and
never to a listed name that answers loopback, link-local, unspecified,
multicast, podman's own network or any person's egress subnet; plain HTTP
only to a site the box lists in `FLEETWRIGHT_SANDBOX_EGRESS_ALLOW_HTTP`,
which is empty by default; and a JSON line on its stdout for every refusal. It is **off by default**. The network half is measured:
`fleetwright doctor --egress` makes two throwaway people's networks, proxies
and session containers on a box and checks the limit from inside them
([egress.md](./egress.md)), and CI runs the same probe on rootless Podman
(G9's status row quotes it). What is not yet seen is a box doing it with a
person's session on it: `claude` signing in and answering through the proxy,
and Remote Control opening (egress.md, "On a box"). Until then it is measured
in CI and not on a box. Three things are true of it today that a reader should
know: **plain HTTP is refused unless a box lists the site for it**, where
until Round 2 tinyproxy forwarded a plain request to any listed site, since
its `ConnectPort 443` limited `CONNECT` and nothing else (a probe `warn`
then, and a `FAIL` now if it is forwarded); a listed one is sent in the
clear, to port 80, one request per connection with its `Host` set to the
site that was checked; **a session keeps a link-local IPv6 address**,
over which the other end of its network is on its link (rootless podman's
own namespace, or the machine under rootful podman), and the probe warns
that this was not tried rather than turning IPv6 off, which no one setting
does safely on every box (egress.md, "IPv6"); and every box tells the fleet which mode
it runs (`egress` in health), and refuses to start rather than report a limit
that its own `FLEETWRIGHT_SANDBOX_ARGS` would route around (G18). Off, the
posture of a session on untrusted input is still "trusted to the extent of
everything it can reach." Not a credential-terminating proxy: the tunnel is
bytes in, bytes out, and the CLI needs `HTTPS_PROXY` and no CA bundle.
Until the seventh audit it could not have been measured at all: the config said
`FilterType fixed`, which tinyproxy 1.11 rejects as a syntax error, so the
proxy never started and an allowlisted box had no way out. It is ERE now, one
anchored line per host. It still did not start until it was first run on real
podman: conf.c reads `Filter` as a double-quoted string, the path was written
bare, and tinyproxy 1.11.3 said `Syntax error on line 16` and was restarted
forever. The path is quoted now, and the test reads every line against
tinyproxy's own grammar. Until the eighth audit every session on such a box
shared one internal network, so each could reach the ports the others listened
on (G9). Now a person's sessions share only their own, and the proxy, the one
container on all of them, is started with forwarding off and filters by
hostname, so it joins none of them to another. Since G16 there is a proxy
for each person, so not even the proxy is shared. Measuring it on rootless
Podman found two more ways it gave no way out at all, both fixed: a proxy that
died a moment after starting was reported up, and a launch now fails with the
proxy's own words instead; and on Ubuntu 26.04 the host's AppArmor profile for
`/usr/bin/tinyproxy` confined the container's tinyproxy, so the image runs it
from `/opt/agent-egress/tinyproxy` (egress.md, "Three things measuring found"),
and the proxy that replaced it runs its `node` from `/opt/agent-egress/node`
for the same reason. Off any profile's path, the proxy is held by its own
flags instead: since Round 2 it runs as `nobody` (65534) from the start with
**no capability at all** (`--cap-drop=all`, no `--cap-add`), a read-only
filesystem and `no-new-privileges`, and the probe reads that from the host
(`the egress proxy holds no capability`). Round 1 had dropped every
capability but SETUID and SETGID, which tinyproxy needed to become `nobody`
once its port was open; before that it ran as container root, which under
rootless podman is the service account. A proxy on an image built before,
or with lists written before, is replaced at its person's next launch at
the same address, which drops that person's open tunnels once; the image is
rebuilt when its Containerfile or `proxy.mjs` changes, and a failed rebuild
keeps the old image and is not tried again for an hour. A box that cannot
build Round 2's image keeps tinyproxy's, which cannot run from the new line,
so its launches are refused, not opened, until the build succeeds.

Round 3 (protocol 30) added `FLEETWRIGHT_SANDBOX_EGRESS=observe`, which is
**not a limit and does not bound misuse**: sessions go through the same
per-person network and proxy, and the proxy lets through what a list would
refuse, writing down why. What it still refuses under observe is every
address refusal above: loopback, link-local, unspecified, multicast,
podman's own network and any person's egress subnet, whether asked for by
name or by address, so a session watched is still kept off another person's
sessions and off the machine. A box reports `observe` as itself, never as
Limited, and both phones say "Watched". A proxy that cannot watch (Round 2's
image, on a box that cannot build Round 3's) refuses an observe launch
rather than opening it. A changed list is now read by the running proxy
(SIGHUP, with the files renamed into place) instead of replacing it, and,
under the allowlist, a tunnel to a site taken off the list is closed when the list is read, so an
added engine's sites no longer drop a person's open tunnels. What the
proxies record of the sites sessions asked for, and who sees it, is G20.
Since protocol 31 a person can widen their own list from the phone, and
whoever runs a machine everybody's there (`egressallow`, egress.md
"Allowing a site from the phone"): a name, never an address, and still
refused where it answers any address above. It is the one change a prompt
injection would ask for first, so it is taken only with the asking
person's own signature for that request, never under a delegation, never
unsigned whatever the box's mode, and never from a tool; that is G21.
Since protocol 33 the proxy also refuses the machine's own network (its
private ranges, carrier-grade NAT and Tailscale addresses, IPv6 unique local
addresses), which it let through before for a registry on the LAN, unless
whoever runs the machine turns it on, signed, on their phone; that is G22.
*Falsify:* `egressArgs` in `egress.js` empty under `allowlist`; `sandboxArgv`
in `claude.js` not spreading it; `ensureEgress` giving two people one network;
`judge` or `refusedAddress` in `sandbox/egress/proxy.mjs` letting through a
name off the list, an address, or a name that answers a refused address;
`test/egress.test.js`, `test/egress-proxy.test.js`; `fleetwright doctor
--egress` on the box; the same probe in CI (`scripts/egress-smoke.mjs`).

**SEC-INJECT-3** — Starting a session in dangerous mode on a repository the
operator did not write is accepting that injected content in that repository may
execute arbitrary commands as the agent, using the seeded credentials, exfiltrable
over open egress. Any surface that offers "start a session" on an arbitrary repo
MUST make that mode legible (`psychology.md §5`: word + symbol, not colour), and
SHOULD make safe mode reachable without editing host config.
*Falsify:* `start` carries `mode`; the apps render it. Check that a per-session
`--safe` is offered, since the box default is dangerous. Both phones' New
session offers "Permission prompts on" beside a "Box default" choice that
sends no mode and is named from the box's own `permissions` health field, and
never claims which way the default goes when the box has not said
(`test/permission-mode-in-apps.test.js`). A start made in words (chat, a
text, Siri) is answered with the mode it took, the box default named as
such, and `/list` labels every session the same way
(`test/permission-mode-said.test.js`).

**SEC-INJECT-4** — An operator's `FLEETWRIGHT_SKIP_PERMISSIONS`, turned off, is
a ceiling on the bypass flag for every start that arrives from the fleet.
Phones, Siri, agents over MCP and held runner starts all reach the box as
`start` intents, and `mode` has been a v1 enum, so before this a fleet start asking `dangerous` ran
`--dangerously-skip-permissions` on a box whose operator had turned it off —
and #1408, which made both start sheets always send `safe` or `dangerous`
starting on bypass, would have done it for every phone start. The hub now
refuses such a start, naming the setting, rather than downgrading it to a
session that hangs at its first tool unwatched (`permissionCeiling` in
`src/adapters/commands.js`). A line is the fleet's when it carries the
sidecar's token, when the sidecar marks it `via: fleet` (for a box whose
sidecar still holds the operator's token, and an intent with no actor), or
when its actor is `fleet:`. It is checked on the box, so a compromised
coordinator cannot get `--dangerously-skip-permissions` past it, but that flag
is all it holds; it is not a boundary on what a session may do. New session
on the phones offers "Permissions bypassed" only where every machine a start
could land on reports `bypassed`, so an older box set to ask, which has no
ceiling, is not handed one from there. A Siri or launcher start still sends a
kind's saved mode, and no editor can save one as bypass now, but a kind saved
that way before would reach such a box. The operator's own `/new --dangerous`
at the box still works. What it does not cover:
- `resume`: a session's recorded mode is kept, so one started with bypass (by
  the operator, or before the box was set to ask) resumes with bypass from a
  phone too.
- The session's own settings. `writefile` and `copyfile` can put a
  `.claude/settings.json` into a session's workspace (sessions run with
  `-w /work`, `src/core/claude.js`) holding allow-all permission rules or
  `defaultMode: bypassPermissions`, and Claude Code reads it without asking,
  because the workspace's trust is answered ahead of time (the image
  for a sandboxed session, `direct-config.js` for a direct one). On a direct
  box the working directory may be shared, so one such file reaches every
  session started there. Refusing `writefile` and `copyfile` under `.claude/`
  on a box set to ask is a possible follow-up; nothing does it today.
- `answer`, which can say yes to each prompt a session that asks puts up
  (SEC-PROTO-4).

*Falsify:* `test/fleet-permission-ceiling.test.js` drives the real sidecar,
hub client, HTTP adapter, dispatch and `buildCommand`: a fleet `start` with
`mode: dangerous` on a box with `skipPermissions: false` must reach no session
manager, on the sidecar's token and on the operator's, with an actor and with
none, and a `via` other than `fleet` or absent must be refused.
`test/permission-mode-in-apps.test.js` holds both phones to drawing the bypass
choice only when every machine reports `bypassed`.

**What a box says reaches an agent as the box's, never as the fleet's.** The
other direction of the same problem: an agent holding an admin's credential
reads text a member's box wrote, and a box is a machine somebody else has root
on. `list`, a nameless `status` and `profiles` asked by an admin go to every
box, members' included (`scheduler.js`). A box's listing is rewritten from its
records by the coordinator for every caller, with whose each session is as the
fleet believes it, and anything else a fan-out reply says is quoted on one line
under the box's name, `deb13 said: “…”` (`describeSessions`, `boxSaid`,
`core.js`). A box's labels are held to the hub's label rule where its frame
comes in (`attributed`, `registry.js`), so `fleet_health` prints tags and
nothing else. In `fleet_events`, every event the box is the author of, by the
coordinator's own test (`hostReported`: its session events, `host.degraded`
and `host.recovered`, the pool events), is quoted and attributed to the box,
and a hub reason is cut to one line by the same rule as everything else a box
sends (`oneLine`, `src/core/text.js`), line separators and bidirectional
overrides included. An event's link is a Remote Control link, the shape the
hub finds one in (`RC_URL_RE`), or nothing (`rcLink`, `core.js`): it is the
link a phone opens. The question a waiting session asks, in `fleet_await` and
the MCP server's notification, is quoted on one line as its box's report, and
when it went up is a timestamp or nothing (`askingFrom`, `awaitingSince`,
`src/mcp/server.js`). None of this stops a box saying something false about
itself; it stops one saying it in somebody else's voice.
*Falsify:* `test/ownership.test.js` ("a member’s box writes no line of an
admin’s list"), `test/mcp.test.js` ("a box’s labels reach fleet_health", "a
box’s hub reason reaches fleet_events", "a session event’s link", "a box’s
question is quoted as its own").

---

## 8. Isolation and the sandbox

**SEC-SESSION-1** — A session reports its conversation uuid over a **per-session
unix socket** bind-mounted into that container and no other. Identity is the
socket, not the payload; the container names nothing and cannot reach another
session's socket.
*Falsify:* `hook-socket.js`; `test/hook-socket.test.js` (19 tests over real
sockets, incl. the stale-socket-hijack and `listen()`→`chmod` race the design
turned up).

**SEC-SESSION-2** — State is split by lifetime: conversation and workspace
survive a stop in named volumes; everything root did to the container filesystem
is destroyed on every stop: a stop removes the container, reconcile removes one
that ended on its own once the end of what it printed is kept, and every start
removes any left over first (`--rm` did this until a session that died at
startup needed its output kept). `forget` deletes the volumes; nothing else
does.
*Falsify:* `podman.js` / `sandboxArgv`; a test that a stopped-and-resumed session
keeps `/work` and loses `/etc` changes.

**SEC-SESSION-4** — Egress from a session is **open** by default
(`design.md §2`, confirmed: `sandboxArgv` sets no network restriction unless
`FLEETWRIGHT_SANDBOX_EGRESS=allowlist`, SEC-INJECT-2). This MUST be stated
wherever containment is described, so nobody reads "sandbox" as "contained
network" on a box that has not turned the allowlist on.
Every box now says which it is: `egress` in its health is `open`, `allowlist`
or `none`, and both phones show it on the machine's page and each session's
([egress.md](./egress.md)); a box too old to say reads Unknown, never open.
*Falsify:* grep `claude.js` `sandboxArgv` for `egressArgs` (through
`sessionReachArgs`); `test/egress.test.js` pins that it is empty when open;
`fleetwright doctor --egress` on the box; the same probe in CI
(`scripts/egress-smoke.mjs`).

**SEC-SESSION-5** (MEASURED IN A LAB, NOT ON A DEPLOYED BOX) — Rootless podman
maps container-root to an unprivileged host user, so an escape is unprivileged on
the host. Under `--userns=nomap` that user is the first subordinate uid, not the
service uid; measured on rootless podman 4.9.3 (§9-G4). `design.md §10` records
every hardware test ran as root, so a deployed non-root box has still not been
seen, and a box whose service runs as root falls back to `host`, where container
root IS that uid.
*Falsify:* read `/proc/<pid>/uid_map` of a session from the host: a line
`0 <service uid> 1` means container root is the service user.

**SEC-SESSION-7** — No hub action runs a program from a session's container. A
session's port is reached by a helper container started from the image,
joined to the session's network namespace and nothing else; nothing `podman
exec`s into a session. The image is the one the session's container was made
from, never pulled; a helper does not outlive its connection, and none is
started for a session whose container is not running. It was a `podman exec`,
which ran the session's own `node` from a root filesystem the session can
write, so a session that replaced it was handed every connection a phone made
into it; exec is also the path runtime escapes have come through, and under a
runtime that gives a session a virtual machine an exec'd process runs outside
it. The helper has a read-only root, no capabilities, no new privileges,
nothing mounted, the session's user namespace, tini in front of `node`, and no
log ([browse.md](./browse.md), "A session's port has more checks").
*Falsify:* `session-port.js` `dialArgv` and `answerSessionPort`;
`test/browse.test.js`: the recorded podman line (a `run` with
`--network container:`, never an `exec`), a helper whose caller has gone
removed by name and counted until it is, a caller that leaves before the
connection inside is made, a stop that lands while podman is asked starting no
helper, and a stop that removes a dependent the list did not show;
`scripts/runtime-smoke.mjs --only port` in `sandbox.yml`, the one check
against real Podman.
*Open:* a session that ends by itself between podman's answer and the
helper's start can be started again by podman, since the record still says
running until the next reconcile. Joining a helper by the namespace's path,
which podman records no dependency for, would close it; the smoke's
namespace-path line says whether that works and is the evidence for doing it.
And a helper podman refuses to remove ten times keeps its place in the box's
64 (and its session's 16) until the hub restarts: a place held by a helper
that may still be running is the bound doing its job.

---

## 9. Gap register — true in the docs, false in the code, today

The honest part. Each gap names the property it violates and the file to correct.
The first four are from the review that preceded this document; the rest surfaced
while writing it.

**G1 — "A compromised coordinator can only start and stop sessions."**
*Violates SEC-COORD-1, SEC-ID-3.* False since v2 added `link`/`renew`/`connect`/
`unlink`. The real bound is §4.1. `intents.md`'s "the aiming is impossible by
construction" is also false: aiming moved from a rejected parameter to the
`actor` field, which the coordinator controls. **Correct:** `design.md:233`,
`intents.md:29,230`, `trust.md:72,714`, `coordinator.md:86`, and the header of
`intents.js`. `trust.md:245` ("coordinator → host: trusted absolutely") is the
one place that already tells the truth; align the others to it.

**G2 — "The GitHub client secret is never at rest; rotation is a deploy."**
*Violates SEC-CRED-3, and the at-rest bound in §4.6.* `github-app.md:284–306`
says the secret lives only in memory and there is "no file." The shipped `renew`
path writes it to `<row>.renewal.json` on disk, once per member, on every host
where a member linked GitHub (`connectors.js:saveRenewal`, field `client`).
`redact.js` even calls it "the App's own, shared by every host in the fleet."
Two consequences: a stolen host disk yields the client secret plus refresh
tokens; and rotating the secret in Cloudflare does **not** update the on-disk
copies (`readRenewal` reads disk), so rotation silently breaks every existing
renewal 8h later. **Correct:** `github-app.md` "Nowhere on the host … in memory
… nothing at rest," and its "Rotation is a deploy" claim. The config-frame
delivery it describes is **not implemented anywhere in the tree.**

**G3 — `promptId` does not close the temporal hole for same-shaped prompts.**
*Violates SEC-PROTO-4.* `promptId` hashes kind + option labels, excluding the
command text, so two distinct permission prompts (`rm -rf` vs `git push`) collide
and a late tap answers the wrong one. **Correct:** `intents.md`'s "promptId
closes the temporal hole" — it narrows it to "a differently-shaped question,"
which is not the common case. Fix in `prompt.js` would fold a bounded,
non-secret discriminator of the underlying request into the id.

**G4 — Rootless mapping is asserted, tested only as root.**
*Violates SEC-SESSION-5.* `design.md §10` is honest in its "still unvalidated"
list; other sections describe the unprivileged-escape property in the present
tense. **Correct:** anywhere the userns mapping is stated as a fact.

**G5 — `connectors.js` writes credentials `0600` but does not re-check mode on
read.** *Weakens SEC-CRED-3.* `host/identity.js` re-checks and refuses a loosened
key file; the credential store does not. A backup-restore or stray `chmod` that
loosens `<row>.env`/`.renewal.json` is silent. **Add:** a mode check in
`Connections` reads, matching `identity.js`.

**G6 — The host loopback API's "reaching it means game over" assumption is stale.**
*Violates SEC-HOST-2.* True when the API only managed sessions; with the credential
verbs a non-service local uid gains credential-write and pane-read without root.
**Correct:** the `http.js` header comment justifying the untokened default;
document the multi-tenant caveat in install output.

**G7 — Enrolment lockout is global and is therefore a denial lever.** *Bounds, not
breaks.* `enrollment.js` shuts redemption for everyone after 10 wrong guesses/min
— deliberate (per-IP is no limit), but it lets an attacker keep enrolment locked.
Acceptable for a handful of operators; **state it** rather than discover it. Not a
correction, an addition to non-goals (§10).

**G8 — "The session cannot cross back" is false on a box that runs sessions
directly.** *Violates §2 boundary 3, §4.4, and the §3 rows that say a member's
credential reaches "that member's sessions".* With the sandbox off a session is a
tmux pane under the service user, which owns the loopback token, every person's
`${stateDir}/direct/<name>` and `accounts/<email>.json`, every `<row>.env`, and
the tmux server. A member who may start a session on the operator's direct box
therefore has the hub's authority there, as any actor, and every other person's
credentials on it. SEC-SESSION-3 already says people who need isolation need
different hosts; this is the stronger statement that a direct box isolates
nobody, not even from a member who never escapes anything. Until the seventh
audit it was worse, because the service user could also become root through the
migrate helper (`hardening.md`). **Decided: refused, with no per-box opt-in.**
A member's `start` and `resume` go only to a box whose health says
`sandboxed: true`, or to one they administer, which for a member is a box that
acts for them alone (`runsSessionsFor`, `hosts.js`). The hub says `true` only
with the sandbox on, no `FLEETWRIGHT_SANDBOX_ARGS` let through that end
containment, `--privileged` among them (`unsafeSandboxArgs`), and the session
user namespace `nomap` (`uncontained`, `http.js`). Under `host` container root
is the service uid, or real root on a box whose service runs as root, which is
G4's fallback: `resolveUserns` turns `nomap` into `host` for a root service and
for a docker engine, and an operator can ask for `host`. Each of those says
`false`. The `sandbox` field beside it could not answer the question, because
a sidecar from before #681 sent a variant whether or not the box used it.
**Beside a `false` the box says why**, as `sandboxedWhy`: `platform`, `off`,
`unsafe_args`, `userns_root`, `userns_docker` or `userns_host`. The way on is a
different setting for each, and a refusal that knew only `false` told the
operator of a root-run box to turn on a sandbox that was already on.
`platform` is a Mac, whose operating system has no sandbox here, and it has
no way on at all: it comes alone, the coordinator's sentence for it names no
fix, and a refusal where every box is like it offers none. **And every reason, not
the first:** the rest go in `sandboxedAlso`, because a root-run box with the
sandbox off was told that turning it on would open it, and then said root.
The coordinator's refusal names each reason and what opens it, and with more
than one says it takes all of them (`NOT_CONTAINED`, `scheduler.js`); both
phones' Resume line says the same. A box that sends no reason gets the
sentence for `off`, and a reason the reader does not know, anywhere in the
list, leaves only "not contained", because a partial list of fixes is the
false sentence again (`test/not-contained-end-to-end.test.js`). It changes the words, never the placement. A box in the host
namespace also says on every start that the fleet refuses members there
(`validateConfig`). A box too old to send `sandboxed` has not said, which is cannot
tell (C-5), and is treated as unsandboxed. A tag pick leaves such boxes out for
a member rather than landing on one, and is refused with code `unsandboxed` and
every box named only when nothing else will do (`scheduler.js`); a resume is
held to the same rule, and the owner's `stop`, `forget` and the rest still
reach the session, since they run nothing of theirs there. The snapshot's
`takesSessions` asks the same question, so a phone offers a member only the
machines a start of theirs would reach, and it now asks `mayActFor` too: it
used to say yes to a member for a box another member enrolled. Both phones
draw Resume by the same rule and say why in its place where they do not.
`test/unsandboxed-hosts.test.js`, `test/unsandboxed-resume-ios-in-apps.test.js`,
`test/unsandboxed-resume-android-in-apps.test.js`. **Not fixed, and stated:** a
member's session already running on a direct box keeps running, and the box's
boot restore brings it back, because the rule is placement's and the hub
restores its own; an operator should stop those. A box whose service runs as
root said `true` until the hub that reports the user namespace, and members
it took then lose start and resume there when it updates; it warns on every
start, and the way back is a dedicated service user. `install.sh` makes one
(`fleetwright`) on a fresh Linux box when the line is run from root's own
shell, and otherwise keeps `FLEETWRIGHT_USER`, the unit's user, or the user
behind `sudo`; a box already installed as root keeps root until it is moved. And until each box is updated none reports
`sandboxed`, so for that window a member starts and resumes only on boxes they
administer.

**G9 — Sessions on the egress allowlist share one network.** *Narrows
SEC-INJECT-2.* `agent-egress` is one `--internal` network per box, so a session
on it reaches any port another person's session has open (a dev server, a
debugger, an MCP server bound to 0.0.0.0), a path the open default's per-container
namespaces do not give it. **Correct:** one internal network per owner, or say so
wherever the allowlist is offered. Corrected the first way; see the status row.
The one proxy on every owner's network that the correction kept became one
proxy per owner in G16.

**G10 — "The service user can rewrite the code it runs, and nothing else."**
*Violates SEC-HOST-1's premise that root on a box is its own boundary.* The
release tree is the service user's so updates need no root, and the installer
said that gave it "nothing to escalate to". But root kept running things out of
that account's reach. `sudo fleetwright grant …`, `join` and `doctor --repair`
— advice the hub, the apps and these docs print — went through a link into
`current`, so root ran the service user's `bin/fleetwright`, and grant and join
then ran `current`'s `install.sh` as root. The installer itself, on every
route including the heal the service user can start with `sudo -n
fleetwright-migrate`, ran their `~/.local/bin/claude` and a node from their
`~/.nvm` as root, wrote the Claude hook and the sidecar's token through paths
in their reach and chowned the result (a symlink made that a chown of any file
on the box), took the version that names the directory it `rm -rf`s from
`current/package.json`, and could be steered into the checkout branch, which
runs `npm ci` and its lifecycle scripts in `current`. **Fixed on a packaged
Linux box:** root's `fleetwright` is a root-owned wrapper that runs the
sidecar's root-owned store with a node the service user cannot replace, or
refuses in words (`install.sh`, "ROOT'S COMMAND IS ROOT'S CODE"); the rest are
closed one by one (`install-root-sources.test.js`). The eighth audit found the
same class one level down: the service user owns `/var/lib/fleetwright`, so
`profiles` in it is a name they control, and the heal's `install -d -o` on it
followed a symlink to `/usr/local/sbin` and gave them the directory the
migrate helper lives in. Root now does what it does inside a directory another
account owns as that account (`install.sh`, "ROOT ACTS IN SOMEBODY'S DIRECTORY
AS THEM"): the profiles, the release lay-out into a base that is theirs, the
migrate helper's bring-forward, apt's tidy-up of old releases, the old
workspace move, the sidecar's machine id and git config; unit templates and
root helpers never fall back to the payload, and the installer's logs are no
longer fixed names in `/tmp`. And the one-liner had the same hole from the
other side: a converted box keeps `/opt/fleetwright-src`, the service user's,
so `curl …/install | sudo /bin/sh -s -- --repair` — the hub's own advice for a
stale helper — took the checkout route, ran root's `git checkout` there (and
so its `post-checkout` hook, with git trusting a repository owned by whoever
ran sudo) and then its `install.sh`. `bootstrap.sh` now uses a checkout as
root only when root owns it outright, runs git with no global or system
config, hooks or fsmonitor, and on a box whose units run the release fetches
the release instead. The migrate helper itself trusted the wrong file: it
read the manifest address from `/etc/fleetwright.env`, which its header called
root-owned and which is the service user's (the hub writes it), so they could
name a manifest of their own and have root run that release's `install.sh`,
and its channel fallback printed any file a symlink in their state directory
named. Root now takes the address only from
`/usr/local/etc/fleetwright/release-manifest`, root's, written by the installer
from what it was told or seeded once from what the box already had, and never
refreshed from the env file afterwards; the channel is read as one of two words
(`fleetwright-migrate`, `migration-end-to-end.test.js`). Root's two other
answers were in the same file: `--repair` re-applied each sudoers rule whose
answer was yes in the env file, so `FLEETWRIGHT_SYSTEM_REBOOT=1` there and
`sudo -n fleetwright-migrate` wrote the service user a reboot rule, and the
upgrade answer the rule that starts apt as root. Root's answers now live in
`/usr/local/etc/fleetwright/system-upgrade` and `system-reboot`, beside the
release address and by its rule: told, kept, or seeded once from the rules in
`/etc/sudoers.d`, which only root writes, so the env file can make a record a
no and never a yes, and is put back to root's answer out loud (`install.sh`,
"WHAT ROOT HAS GRANTED"). The address's seed was not once either: a seed with
nothing to take left no file, so an apt box seeded root's address from the env
file on every later upgrade; an empty record now marks the seed taken, and a
box root's own environment says is apt's seeds nothing from the env file.
`sudo fleetwright grant` no longer hands the installer the env file as root's
environment (`grants.js`, `bin/fleetwright`), and `fleetwright-reclaim` no
longer takes the base it removes `.stale-*` under from that file. The
conversion offer and the heal run the installer's own helper, or root's copy
in `/usr/local/sbin` when the tree is the service user's; a pool machine's
first-boot join runs root's copy there, not `current`'s (`JOIN_RUNCMD`,
`vm-image.js`); and a link in a tree is checked one hop at a time. Root's CLI
had the same habit: `sudo fleetwright doctor` ran `FLEETWRIGHT_SYSTEMCTL_BIN`
out of the env file as root, asked claude as whatever user that file named,
root included, and handed every child the file's variables, `LD_PRELOAD` among
them; and the hub's commands read the API token through the service user's
state directory as root. As root, on a box whose env file is another
account's, the CLI now runs doctor and grant on root's own environment and
takes from that file only what they show, asks as and chowns to the
installation's owner as root knows it (root's environment, the unit's `User=`,
the file's owner, never a name inside it), runs every other command as that
owner, and refuses `serve` (`bin/fleetwright`). `install-root-sources.test.js`,
`sidecar-store.test.js`, `reclaim.test.js`, `grants.test.js`,
`xo-pools.test.js`, `xo-holder.test.js`, `doctor.test.js` (the doctor tests
need root and skip otherwise). **Not fixed, and stated:**
a checkout has no root-owned tree, so `sudo fleetwright` there runs the service
user's code and the installer says so. A packaged Mac has none either, and
there `sudo fleetwright` and `sudo fleetwright-sidecar` refuse and name the
install line, which fetches and checks the release itself; the refusal is only
as safe as `/usr/local/bin`, which on an Intel Mac whose Homebrew is the box
account's is theirs to change, and the installer warns where it is
([`hardening.md`](./hardening.md), "The box's account and root, on a Mac",
says what else root does differently there). The one-liner as root
refuses a checkout the service user owns and names the two ways on — move to
releases with `sudo /usr/local/sbin/fleetwright-migrate`, or read the checkout
and run its installer as root knowingly; a box whose only node
24+ is in the service user's home still has a person-run installer execute
it as root, with a warning (the heal refuses).

**G11 — An operator box can become a member's vault device.** *Narrows
docs/vault.md's "a box you removed … cannot approve a key of its own".* An
operator box finishes the device sign-ins it starts for people, and the minter
records a sign-in by its token's hash, so that box's root or sidecar account
can register itself as the person's device and approve a key against their
vault (eighth audit, reproduced). It does not reach a member's own boxes. Fix
options, each a change to the device model: device-key-signed vault operations,
refusing code grants without the phone's own marker bound in the seal, or binding
vault and deposit to the GitHub id already linked to the requester. **Decided:
operator boxes are outside a member's vault boundary**, and only a sign-in the
person's own phone started can become their device. Nothing in a code or a
verifier says which flow made it, and the coordinator is the one place that
knows which codes it relayed to a box, so it remembers the SHA-256 of each
GitHub code it hands one, for ten minutes and at most 64, written to the
Durable Object key `boxSignIns` before the code leaves (`#rememberBoxSignIn`,
`core.js`), and lists them beside every device's sign-in. The minter refuses a
listed code before GitHub is asked (`box_sign_in`, `minter/github.js`), so the
box can still finish the sign-in it was started for, and it never becomes a
device's. A sign-in recorded before the fix could not be told from a phone's,
so every one was ended: a record now carries `SIGNIN_VERSION`, one without it
is no device's and renews into none, and each member's phone signs in to
GitHub once more after the deploy, told how by the `not_a_device` sentence.
Vault items and approvals were not touched: an approval a forged sign-in made
stays until its person removes it, and shows in their vault list with the
fleet account that made it. `test/vault.test.js`, the two G11 tests. **Not
fixed, and stated:** the list is the coordinator's word and can only take
away, so a compromised coordinator can still begin a flow of its own or leave a
code off it ([vault.md](./vault.md), "A sign-in the coordinator started"), and
a coordinator from before the list sends none and is served as before.

**G12 — A box's own named secrets answered members' sessions first.**
*Narrows [credential-broker.md](./credential-broker.md)'s "a named secret is
scoped to what `start --secret <name>` granted".* The hook socket answered
`fleet-secret NAME` from the box's `FLEETWRIGHT_SECRETS_DIR` first, for every
session, and only then from the session owner's vault (`namedSecretFor`,
`src/index.js`). `start --secret` is a grant any member can make on a box that
acts for them, so a member who named `DEPLOY_KEY` on an operator's box was
served the operator's, and their own vault secret of that name was hidden
behind it. **Fixed in protocol 14:** `start` and `resume` carry
`boxSecrets: yes|no`, set by the coordinator once the box is chosen and removed
from anything a caller sent: `yes` when the session's owner administers the box
(`#boxSecrets`, `core.js`), decided again on a resume for the session's owner
rather than whoever pressed it. The hub keeps it on the record
(`--box-secrets`), and `sessionSecret` (`secret-store.js`) reads the box's
store only for a record that says yes, or for a session somebody on the box
itself started; every other session is answered from its owner's vault alone.
A start or resume from a coordinator older than 14 says nothing, which the hub
takes as no for anybody the fleet started (`boxSecretsFor`). A member's
`secret` start on a box they do not administer that speaks below 14 is refused
`host_outdated` rather than sent, and a member's `secrets` listing covers only
the boxes they administer, so a picker offers nothing it could not have.
`test/box-secrets.test.js`, `test/box-secrets-hub.test.js`,
`test/ownership.test.js`. **Not fixed, and stated:** a fleet session started
before its host was updated carries no flag, so the box's secrets stop
answering it, an admin's included, until it is resumed through a coordinator
that speaks 14; and a resume on a host below 14 cannot carry the flag, so that
host serves it as it always did.

**G13 — Removing a member left the fleet's own boxes acting for them.**
*Violates the §3 revocation column for **Member linked Claude credential** and
**Member provider token**.* A removal asked each connected box in the
operator's tier to `stop` the person's sessions its last report listed and to
`unlink` their three sign-ins (`#handBackPerson`), and four things went on in
their name (ninth audit). A box offline at the removal was never asked, then or
when it returned. A session the last report did not list kept running with its
Remote Control link, and `stop` keeps a record resumable, so one that ended
with its box came back as them on the next boot (`resumeOnBoot`). `unlink`
(`Connections.remove`) emptied `<row>.env` and left `<row>.renewal.json`, so
`renewProviderTokens` traded their refresh token with the fleet's client secret
and wrote a fresh GitHub token back into the row, which undid the hand-back on
a box a removed admin's removal took out of the tier too. And the sends were
never checked, so a box that refused or never answered read as asked.
**Fixed:** a removal is now a debt each live enrolment in the operator's tier
owes until the box itself says it is paid (`#forgetOnBoxes`, `core.js`). The
person goes on a list of removals, at most `MAX_REMOVALS_KEPT` (200), under the
Durable Object key `removals`; each enrolment keeps the earliest one it has not
confirmed (`forgetFrom`, saved with the enrolment); and the box is sent
`forgetperson`, whose actor is the person and which has no params, at once
when it is connected and otherwise on its first report whose hub is answering.
Only its `ok` settles it. A box that answers `unknown_verb` runs an older
release: it is asked the old `stop` and `unlink` meanwhile and asked again when
it reconnects. One that does not answer is asked again from a report five
minutes on, with one event saying so. `dispatch` refuses the verb from any
caller (`coordinator_only`) and no MCP tool offers it, and it adds no reach:
it is `forget` of each of the person's sessions and `unlink` of each of their
sign-ins, in one act. On the box the sidecar takes the address from the actor
alone and hands it to the hub on a loopback route of its own,
`/api/forget-person`, which no command surface reaches; `forget-person.js`
stops and bins every session whose record says the person started it, marked
not to resume on boot before it is binned, deletes `accounts/<email>.json`,
deletes the env file, its metadata and the renewal material
(`Connections.forget`), deletes what the vault gave the box for them, and
ends a Claude sign-in in their name still waiting for its code, whoever began
it (`LoginFlow#forget`); left, its pane kept the authorization URL until it
timed out, and a code arriving first wrote back the account just deleted.
Separately, `unlink` now drops the provider's renewal material too, and
`Accounts.list` no longer counts `<email>.renewal.json` as a second linked
Claude account. `test/config-frame.test.js`, `test/forget-person.test.js`,
`test/github-renewal.test.js`, `test/login-ownership.test.js`. **Not fixed, and stated:** a member's own boxes
are not asked: they act for that person alone and are their hardware, the
minter stops serving them anything from the vault, and an admin can delete the
box. A pool's sign-in the sidecar holds in memory from the vault goes on the
next vault pass, within ten minutes, not at once.

**G14 — The edge routers' secrets were in a field every Xen Orchestra user reads.**
*Violates "the fleet's token cannot see the routers at all"
(`edge-credentials.js`, `edge-router.js`, `docs/hypervisors.md`) and the
edge key bullet in §4.1.* The policy job kept the pair's CARP password and the
routers' key (the `fleetwright-watch` API key and secret, the salt, and the
private key of the certificate the boxes pin) in each router's `xenStoreData`,
so the next job could find them, on the word that only Xen Orchestra's admins
read it. Measured on xo-server 5.211.0 (`docs/hypervisors.md`, "What Xen
Orchestra lets whom do"): `xo.getAllObjects` has no permission check, and it
returned an admin-made VM's `xenStoreData` verbatim to the fleet's limited user
(signed in with the token every approved box holds) and to a plain user with
permission `none` and nothing granted, dummy values standing in for the
secrets. So every box approved for the pool, and anybody else with any
account on that Xen Orchestra, could read them. What each was there to hold
back, by this document and `docs/hypervisors.md` (reasoned, not exercised
here): the key is what the router's API asks (the edge key bullet above says
what it can do); the certificate's private key is what a box's pin holds the
router to; the CARP password's HMAC is what stops "a machine on the uplink"
claiming the gateway. **Fixed:** both are kept in the
preferences of a Xen Orchestra user made for the purpose,
`fleetwright-edge-keys` (permission `none`, a random password nobody keeps),
one entry per pool (`EDGE_KEPT`, `keepFor`, `keptFor`). Measured on 5.211.0
with the same three principals: an admin reads it back with `user.getAll`; the
fleet's token and the plain user are refused `user.getAll` ("not enough
permissions", `{"permission":"admin"}`), get only their own user from
`session.getUser`, are refused `user.set` on it ("a user can only change its
own properties"), get `[]` from the REST API's `/rest/v0/users` and 403 from
`/rest/v0/users/<id>`, and none of `xo.getAllObjects`, `group.getAll`,
`acl.getCurrentPermissions`, `resourceSet.getAll`, `cloudConfig.getAll` or
`user.getAuthenticationTokens` carried the value. A router now carries only a
mark of the password (scrypt under a fixed salt, `markCarp` in
`edge-credentials.js`) under a label of its own and the pin of its
certificate (`fleetwright-carp-mark`, `fleetwright-watch-pin`), enough for the
job to tell that what it kept is what the router has. The repo's own
functions were run against that Xen Orchestra: the fleet's token and the plain
user read the two marks and none of seven secret values. **Rotated on
upgrade:** the next policy job takes `fleetwright-carp` and `fleetwright-watch`
off every router that has them (`vm.set` with null, measured to delete them),
whatever else it does; and on the way out's pool it rebuilds the routers even
when the phone did not ask for the edge, since nothing kept matches them: a
single router with a new key, a pair the way a pair that lost its password is
made again (the second made first, a new password, the machines without a way
out while it starts). The phone is handed the new key at the end of the job.
`test/edge-router.test.js` ("after a build, nothing Xen Orchestra shows
everybody signed in…", "routers that carry the pair's password and the key in
the clear…"), `test/xo-setup.test.js` ("a router that carries its key in the
clear…"), `test/edge-credentials.test.js`; each of the three regressions
failed on the code before the fix. **Not fixed, and stated:** the old values
stay valid on a router until the job that rebuilds it runs; a pool whose way
out is no longer the edge's pool has the fields cleared and is rebuilt only by
the next job that builds its edge; the values were readable before the
upgrade, and anybody who read them then kept them until that rebuild. **Found
beside it, and changed since:** a session machine's cloud-init drive held its
ticket and the Claude login until Xen Orchestra destroys it after boot
(`destroyCloudConfigVdiAfterBoot`, which 5.211.0 does five minutes after the
machine is running with its drivers detected: `vdiDelayBeforeRemovingCloudConfigDrive`
in its `@xen-orchestra/xapi`), and the fleet's user holds the `admin` ACL
`vm.create` gives in its set on every machine any box made, so any box
holding the token passes Xen Orchestra's check for `disk.exportContent` on
another box's machine's drive in that window (measured: `$getFrom` returned to
the fleet's user with the ACL, `not enough permissions` without it and to the
plain user; the stand-in XAPI could not serve the export, so the bytes were not
read). The router's own disk, made by the admin outside the set, is refused to
both. Measured on the repo's own code before the change: the cloud-config a
box handed `vm.create` carried `{"ticket":"fwt_…","owner":…,"claude":"sk-ant-…"}`;
the ticket lived 45 minutes; and a second presentation, under another key,
was answered `unclaimed` exactly as an unknown ticket is, recorded nothing,
and left in the host the first presentation enrolled. **Changed:** the drive
carries no Claude login. The machine asks for it once enrolled, with the
`claude-login` frame a runner sends and no job token; the coordinator asks the
boxes holding the owner's pools with `vmlogin`, a verb only it sends
(`#vmClaude`), and a box holding the person's login seals it to the machine's
one-request key: the box that made the machine, for a VM it noted making (by
the id `vm.create` answered), or, when the maker holds no login of theirs (a
pool's own machine is let in for the pool's item alone), another of their
boxes, for a VM it finds on their pool under that name, tagged as made for
them and in the fleet's set; running either way, and once from each box
(`XoPools#handLogin`); the coordinator relays ciphertext.
Not the minter: it hands a login out on GitHub's word about a job, and a
hand-out on the coordinator's word alone would widen what a compromised one
reaches. A machine's ticket lives fifteen minutes (`VM_TICKET_TTL_MS`, as long
as `vmStandby` waits for a kept machine to join); its spending is remembered
until then (`RunnerTickets#spentFor`), and the whole ticket presented again is
refused `ticket_reused`, recorded as `vm.ticket-reused` for the owner and the
admins (saying whether that host had been handed the login), and the host it
enrolled is revoked with its held session, because a copy and the machine
hold the same value and nothing tells them apart; the same key again is the
machine retrying after a lost answer and is answered as before. A wrong secret
under a machine's id, which every Xen Orchestra user sees as its name, is an
unknown ticket and revokes nothing. `test/xo-pools.test.js` ("…never its
owner’s login on the drive"), `test/pool-vms-coordinator.test.js` ("a
machine’s ticket lives minutes, and spent twice…"), `test/vm-claude-login.test.js`
(the drive, the enrolment from it, the login handed over through the
coordinator, once); each failed on the code before (the join file carried
`claude`; the second presentation was `unclaimed`; the drive carried the
login). **Not closed, and stated:** the ticket is still on the drive, and
nothing binds it to the machine: what the drive holds and the VM's id are both
shown to whoever can export it, so a box that reads it while the machine boots
and spends it first is let in, may be handed the login if it asks before the
machine presents the ticket, and is revoked when the machine does; one that
also stops the machine (it holds `admin` on it) is never caught that way,
though the box that made the machine hands nothing to one that is not running.
The machine's own disk is under the same check for its whole life:
`xo-acl-resolver` grants a VDI to whoever has the permission on a VM it is
attached to, and a `VDI-snapshot` follows its source, so every box holding the
token passes Xen Orchestra's check to export the disk the hub keeps the login
on (`runner-login.token`), as it did before this change (measured at Xen
Orchestra's check: `$getFrom` for the disk of a machine made with the token;
whether XAPI serves an export of a running machine's disk was not measured).
Both come from one Xen Orchestra user for every box holding the token, with
`admin` on every machine any of them made. Who those boxes are bounds it: the
token is an item in the pool owner's vault, handed only to boxes that person
approved (§4.1), so every box that passes the check is one they approved,
and each already holds a token that makes, stops and deletes any machine in
the set. What is left is one compromised box among a person's own
reaching the machines the others made, not one person reaching another's. A
user per box would narrow it to the machines a box made. Measured on 5.211.0
with two users in the fleet's set and the stand-in XAPI: `vm.create` gave the
`admin` ACL to its caller alone, and the other user was refused
`disk.exportContent` on the machine's disk (`{"permission":"view"}`) and
`vm.export`, `vm.snapshot`, `vm.clone`, `vm.copy`, `vm.start`, `vm.set`,
`tag.add` and `vm.delete` on the machine, all of which the maker was given
(`share: true` gives every subject of the set the ACL; the fleet does not pass
it). **Built:** a policy apply names the boxes approved for the pool and the
job mints `fleetwright-box-<host id>` for each, a subject of the fleet's set
with permission `none`, and seals a token signed in as that user back to the
phone (`xo-box-users.js`); the phone files each as
`hypervisor:<address>+<box>`, and the vault hands it to that box alone
(`hypervisorItemForGrant`: a full grant gets a per-box item only under its
own label, which closes the way a full grant used to mean every item). A box
makes machines with its own user and tags them for itself, and sweeps and
works only those; the shared token sweeps and works the machines with no box.
A box left off the list has its session machines handed to the first named
box, or removed where the sweep would remove them (`machine-verdict.js`, the
sweep's own rule), before its user is deleted; a machine mid-resize keeps its
user. The next apply, once every named box has its token, withdraws the
shared user from the boxes: machines still on it are handed to the first
named box and the phone forgets the shared vault item, so the next vault pass
stops handing that token out. The shared user and its tokens stay, because
the phone still signs in as it to look at the pool. Left: the box that made a
machine still passes the export check on that machine's disk, which it holds
the login of anyway; and a phone that cannot read who was approved names
nobody, so that pool stays on the shared user until one can. The
ACL taken off after the clone is not open to the limited user (`acl.remove` is
an admin's). A box that restarts between making a machine and
its asking hands it nothing (what it made is kept in memory), and a machine
image built before this change does not ask, so its machines run with no
login until it is rebuilt. The pool's own machine is made by the admin outside
the set, so the fleet's user holds no ACL on it and Xen Orchestra refuses it
the export (the check measured above without the ACL); its pin is bound to a
name the coordinator chose, and was not changed.

Gaps G1–G4 are the ones that change what a person should believe before pointing
this at real machines. G5–G7 are real and smaller. G8 is the one to read first on
a box without podman: a member's sessions no longer go there, and an admin's
still run as the account that holds everybody's credentials on it. G9–G14
surfaced later; what each leaves behind is in its status row.


**G15 — "The relay forwards bytes it cannot read" was taken as "the relay cannot
write to a lock screen".** *Violates SEC-ACTOR-1 (the relay had no row in §1 or
§4 for the month between being built and this entry) and the framing in
`relay-terms.md`, which stated the confidentiality property and left
origination unstated.* `src/fleet/push-crypto.js` is unauthenticated ECIES — an
ephemeral sender key, no sender identity, no signature — and that is the right
scheme for what it claims. But the relay holds our APNs key and our Firebase
service account for `apns-topic: network.thetech.fleetwright`, and encryption
bounds what it reads and nothing about what it originates: `push.js` sends an
alert in the clear beside every envelope, `PushCrypto.categoryUnopened` (iOS)
keeps a clear category when there is no envelope, and `Messaging.kt` (Android)
reads the data in the clear when there is none, so a notification the relay
makes up renders, buttons and all, on every phone, with no key needed. The
product's argument (`psychology.md`) is acting from the lock screen without
opening the app, so forgery is the higher-impact direction, and it was
unaddressed. Two sentences stated the weaker property as the whole one —
`ROADMAP.md`'s *"one wakes a phone, one hands over a sealed envelope"* and
`relay-terms.md`'s *"forwards bytes it cannot read"* — and both now say the
rest. The OAuth relay has the same shape: it performs the exchange and so picks
the plaintext it seals; the state sealed in with the token bounds that to a
sign-in the coordinator started, and no further. **Corrected, for what a
press does:** only the coordinator holds a phone's public push key, so an
envelope that opens under it came from that phone's fleet, and that is now the
only source of anything a button acts on. iOS keeps the opened envelope in
what the extension hands the app (`PushCrypto.keptAs`), and
`NotificationAnswers.decide` answers only when it opens again under the
phone's key, the title, body and category iOS drew are the envelope's, every
acted-on field comes from inside it, and a registration has sent a key; a
press on anything else posts *"This notification could not be checked as your
fleet's, so nothing was answered. Open the app to answer."* and opens the app.
Android draws answer buttons only on a notification that opened, marks the
press as opened, refuses one that is not, posts an unopened notification that
asked for answers without them and with the same sentence, and asks for an
unlock before either button (`setAuthenticationRequired`, as iOS's
`.authenticationRequired`). The coordinator sends a phone with no key no
`promptId`, `promptKind`, `answers` or answer category, because those were
where a relay read a live prompt id to forge with; such a phone has no answer
buttons. The relay's words still render, and iOS still draws a forged push's
buttons, which answer nothing: closing those needs category names per install
or a coordinator signature pinned at pairing, the follow-ups in the status
row. §4.10 is the bound and `relay-terms.md` says so in "What the relay can
originate". The tenancy half of the same issue — the relay does not know which
fleet a device belongs to, so one fleet can post to another's token — is
decided and written in `relay-terms.md` ("A device token is not bound to a
fleet") rather than tracked here: the binding belongs on the phone with the
key, and a device table in the relay is what its own retention rules forbid.

**G16 — One proxy for every person meant one allowlist for every person.**
*Would have narrowed SEC-INJECT-2 the moment an engine's hosts were added.*
After G9 each person's sessions had a network of their own and all of them
shared one proxy, whose list was the box's: the required hosts, the working
set and `FLEETWRIGHT_SANDBOX_EGRESS_ALLOW`. Protocol 25 lets every person
run every engine, and an engine's hosts are added when it is used (owner's
decision 4). Added to the one proxy, one person's Codex session would have
opened `chatgpt.com` and `auth.openai.com` to every session on the box,
another person's Claude Code session on untrusted input included.
**Correct:** a list per person, which needs a proxy per person. Each owner
has `agent-egress-proxy-<tag>`, its settings under `egress/<tag>/`, keyed by
the same `ownerTag` as their network, and its list is the required hosts,
the working set, `FLEETWRIGHT_SANDBOX_EGRESS_ALLOW`, and the hosts of the
engines that owner's running sessions on the box are on, the one being
started or resumed included, and of a sign-in or sign out of theirs still
under way (`hostsFor`, `src/fleet/protocol/engines.js`; an OpenCode session
on a key reaches its provider and not Copilot). A sign-in adds its engine's
hosts and keeps what the list already holds, so it never takes a running
session's provider off. One person's proxy is made or changed one request
at a time, each request's list worked out at its turn, a name already in
use is reconciled rather than refused, and a box's restart works out each
person's list once, from the sessions it will bring back: a session the
restore refuses, on an engine or provider the box no longer offers, is not
brought back and puts none of its hosts on the list. A list that cannot be
worked out is a refusal with a reason, never a proxy started on a guess. A changed list replaces
that owner's proxy and drops only their tunnels. The shared
`agent-egress-proxy` from before is taken off a person's network when
their own proxy first starts, and is never removed by the box; `podman rm
-f agent-egress-proxy` clears it once it is on nobody's. **What stays:** the
unit is the owner on a box, not the session, so a person's every session
there reaches the hosts of any engine one of their sessions runs. A list
per session would need a network per session; the owner's decision was per
owner. Open egress, the default, is unchanged.

**G17 — A session's leave to start sessions is held by the box, not by the
coordinator that carries it.** *Would have violated SEC-COORD-2 for
protocol 26 if the box had trusted the coordinator for it.* Protocol 26
lets a session start sessions under a grant its person signed
([session-trees.md](./session-trees.md)). The coordinator keeps that grant,
counts its day, places each child and writes its depth and parent, and it
checks no signature. Had the box taken a tree on the coordinator's word,
as a box set to `off` takes everything else, a compromised coordinator
could have started sessions in a person's name without limit. **Correct,
and built:** a box takes a tree, a child or a read or stop under a spawn
grant only as §4.1 says, whatever its signature mode, and keeps its own
count of each grant's children on disk. *The B2 security review found five
places where the box first held a tree to less than this,* each fixed
before the round merged: a child under a member's grant could run as the
person, and its engines were the coordinator's to write (the grant now
signs them, and the box runs a child only on that line narrowed by its own
setting); one session could spend the box's whole 30 asks a minute (six
each now); a grant's `peek` and `stop` reached the root session (children
only now); and the operator's token, which a browser on the box can carry,
could collect a session's asks or put a session in a tree (the sidecar's
own token only now). **What stays:** the bound §4.1 states for a lying
coordinator and a lying box; and a person's own fleet MCP connection put
into a session is outside every limit, by the owner's decision (Q1).

**G18 — `FLEETWRIGHT_SANDBOX_ARGS` could route around the limit.** *Narrowed
SEC-INJECT-2.* The box's own `FLEETWRIGHT_SANDBOX_ARGS` are appended to a
session's line after the arguments that put it on its person's internal
network. The unsafe-arguments check refused `--network=host` and nothing
else about networks, so `--network mynet` put an allowlisted session on a
second network with a route of its own, while the box went on saying its
sessions were limited. An address or MAC of the session's choosing let it
take another session's place, NET_ADMIN or NET_RAW let it add a route or
forge its source address, and a published port was a way in past the
network. **Correct, and built:** under `FLEETWRIGHT_SANDBOX_EGRESS=allowlist`
the box refuses to start on any of these in `FLEETWRIGHT_SANDBOX_ARGS`
(`egressBypassArgs`, `src/core/sandbox-args.js`; `resolveEgress`,
`src/config.js`):

- `--network` or `--net`, with any value, as `--network x` or `--network=x`;
- `--ip`, `--ip6`, `--mac-address`;
- `--cap-add` naming `NET_ADMIN`, `NET_RAW` or `ALL`, read as podman reads
  it: a comma-separated list, quoted or not, in any case, with or without
  `CAP_`;
- `--privileged`, bare or `=` one of the words podman reads as true (`1`,
  `t`, `T`, `TRUE`, `true`, `True`); `--privileged=false` passes;
- `-p` and `--publish`, in every spelling (`-p 8080:80`, `-p8080:80`,
  `-p=8080:80`, `--publish …`), and `-P` and `--publish-all`;
- short flags in a cluster, read the way podman's flag parser reads them:
  `-dP` and `-itP` are `-P`, and `-tp2222:22` is `-p 2222:22`. The booleans
  `d`, `i`, `t`, `q` and `P` may run together, and the first of `a c e h l m
  p u v w` takes the rest of the token, or the next argument, as its value;
  a letter that is neither is not read at all, so a token is never taken for
  one it is not;
- and every option the unsafe-arguments check refuses (G8, `UNSAFE` in
  `sandbox-args.js`), because a session that is not contained is not limited
  either: `--privileged`, `--network=host`, `--pid=host`, `--ipc=host`,
  `--uts=host`, `--userns=host`,
  `--cap-add` of `ALL`, `SYS_ADMIN`, `SYS_PTRACE`, `SYS_MODULE` or
  `SYS_RAWIO`, `--security-opt` `seccomp=unconfined`, `apparmor=unconfined`
  or `label=disable`, and a bind mount (`-v`, `--volume`, `--mount`, `-v` in
  a cluster) of `/`, the container socket, `/etc`, `/root`, `/proc`, `/sys`,
  `/dev`, `/run`, `/var/run` or a credential directory.

The refusal names each option and what it does. With
`FLEETWRIGHT_SANDBOX_ALLOW_UNSAFE_ARGS=1` the box starts **open** instead,
warns on every start, and reports `egress: open` with `egressWhy: args`, so a
phone says its sessions can reach any site because of the machine's own
configuration. None of these joins the unsafe list itself, which bars members
from a box (G8): a second network ends the limit, not containment, and a box
with the allowlist off takes them as before. The same round made the
containment check read the same spellings: `--privileged=true`, and
capabilities in a list, quoted or prefixed with `CAP_`, used to pass it too.
`fleetwright doctor --egress` runs its containers with the box's own
arguments, so a box that let them through is measured with them.
**What stays:** an operator who types the escape hatch gets an open box, said
so; one who writes their own `podman` wrapper is outside any check here.

**G19 — "A refresh token never reaches a session" was false for Claude.**
*Violated SEC-CRED-2 as written.* SEC-CRED-2 said no refresh token travels to
a session. GitHub's and Cloudflare's do not. The Claude login does: a session
is seeded with the whole `.credentials.json` from a linked account or a vault
sign-in made with `setuptoken --login`, `refreshToken` included, because
Claude Code renews its own token and Remote Control registers again with it.
**Corrected in the docs; the code is unchanged.** SEC-CRED-2 now states the
exception, §3 says the copy includes it, and §4.4's bound for a session says
how long that makes the credential live. Closing it is the experiment in
[recommendations-review.md](./recommendations-review.md) §2.

### Status

| gap | state |
|---|---|
| **G1** | **corrected.** Every site now states the real bound: `intents.js`, `intents.md`, `connectors.md`, `design.md`, `coordinator.md`, `trust.md` ×2. The two `trust.md` conclusions that leaned on the understated baseline were re-derived and **both survive** — the vault refusal and the minting-key placement rest on the *delta*, which correcting the baseline widens rather than narrows. |
| **G2** | **fixed.** The config frame `github-app.md` describes is built (`src/fleet/protocol/config-frame.js`), sent on every host connect, and held in the sidecar's memory. `saveRenewal` no longer stores `client`; `renew` accepts it and discards it so an older coordinator is not refused. The renewal timer moved from fleetwright to the sidecar, because the exchange needs the secret and the sidecar is the process that has it. `test/config-frame.test.js`, `test/github-renewal.test.js`. |
| **G3** | **fixed.** `promptId` folds in a bounded, non-travelling digest of the dialog body, for the kinds that recur (`permission`, `trust`) and not for the one that does not (`resume`, whose body carries a live counter). `test/prompt.test.js`. |
| **G4** | **built, and measured on real rootless podman; not yet on a deployed box.** Podman 4.9.3, a throwaway non-root user (uid 1002) with one subordinate range, `231072:65536`. The session line `buildCommand` gave it carried `--userns=nomap`; replayed with only the name, image and TTY changed and `--network none` added (rootless networking does not start in that lab container: `slirp4netns … open("/dev/net/tun"): Permission denied`), `/proc/self/uid_map` inside read `0 1 65536` and `/proc/<pid>/uid_map` from the host `0 231072 65536`. Container pid 1 ran as host uid 231072, a directory the service user owns read `65534:65534` inside, a file container root wrote in `/work` was `231072` on disk, and `volumeAccount`, whose helper carries the same flag, read back what that container wrote. The same line without `--userns`, the one from before, mapped `0 1002 1`: container root was the service uid. Run as root, `resolveUserns` gave `host`, `validateConfig` returned the warning, the line carried no `--userns`, and `podman run --userns=nomap` there said `nomap is only supported in rootless mode`. What changed: `sandboxArgv` used to pass no `--userns`, and rootless podman's default for that is `host` inside the caller's namespace, so container root WAS the service uid — the account that owns the credential and the socket directory ([`recommendations-review.md`](./recommendations-review.md) §1). Sessions now run `--userns=nomap` by default (`FLEETWRIGHT_SANDBOX_USERNS`, `src/core/sandbox-userns.js`), the same flag on every helper container that touches a session volume, the credential seeded over stdin rather than a bind mount the remapped root could not open, the hook socket reached through permission bits in a session directory behind a `0700` one (it was mounted `:U`, which chowned it away from the hub and left a restarted hub unable to make it again), the hub's stale-socket probe taught that `EACCES` is a live socket, and volumes from before moved into the namespace once on resume. On a box that runs the service as root the setting falls back to `host` with a warning, because podman refuses `nomap` there. `test/sandbox-userns.test.js`, `test/podman.test.js`, `test/hook-socket.test.js`. | (This row briefly claimed "fixed" on the strength of the pane-detection work in `test/real-panes.test.js`, which belongs to a different finding entirely — recorded rather than erased, because a security row marked fixed by an unrelated bug fix is exactly the failure this register exists to catch.) |
| **G5** | **fixed.** `Connections` re-checks mode on every credential read, tightens, and warns. `test/connectors.test.js`. |
| **G6** | **fixed.** The loopback API always has a token — generated into `${stateDir}/api-token` when none is configured, read by the sidecar from the same file — and `#authorised` now fails closed. `test/api-token.test.js`, which is also the first test in this repo to construct the HTTP adapter at all. |
| **G7** | **fixed rather than stated.** The lockout is a growing, capped DELAY now instead of a refusal: an attacker's guess rate stays bounded (a million guesses is tens of days against a ten-minute code) and somebody holding a real pin always gets in. The wait applies to correct codes too, because waiting only on failures would time-leak the answer. `test/identity.test.js`. |
| **G8** | **decided and fixed: refused, with no per-box opt-in.** A member's start or resume goes only to a box that reports `sandboxed: true` (the sandbox on, no `FLEETWRIGHT_SANDBOX_ARGS` that end containment, and the `nomap` user namespace, so G4's `--userns=host` fallback for a root service or docker says `false`) or that they administer (`runsSessionsFor`); a box that has not said is treated as unsandboxed, a tag pick leaves such boxes out, and nothing else doing is refused `unsandboxed` with every box named. Beside a `false` the box sends every reason (`sandboxedWhy`, then `sandboxedAlso`), and the refusal and both phones name each and what opens it rather than "turn the sandbox on". The snapshot's `takesSessions` and both phones' Resume follow the same rule and say why where they do not. Members' sessions already running on a direct box keep running and come back on boot until an operator stops them; a root-run box that took members' work stops on update and warns on start; and until hosts update, members start and resume only on boxes they administer. The migrate helper's root path it compounded is closed (`install-root-sources.test.js`). `test/unsandboxed-hosts.test.js`, `test/unsandboxed-resume-ios-in-apps.test.js`, `test/unsandboxed-resume-android-in-apps.test.js`. |
| **G9** | **fixed; measured as root in a lab, and rootless in CI; not yet on a deployed box.** Each person's sessions join `agent-egress-<hash of their email>`, keyed as their download cache is, on a subnet counted up from `FLEETWRIGHT_SANDBOX_EGRESS_SUBNET` that podman agrees is free; the proxy is on every one of them at that subnet's second address, joined to a new one with `podman network connect` so nobody's tunnels drop, and started with `net.ipv4.ip_forward=0`. A box with the old `agent-egress` keeps it and stops putting sessions on it. Measured on podman 4.9.3 (netavark 1.4.0) as root, with `ensureEgress` and `buildCommand` run for alice@ and bob@ through a `podman` that recorded each call: two networks, `10.89.201.0/24` and `10.89.202.0/24`, the proxy on both at `.2`, the second joined with `network connect` and nothing restarted, and each session line put its session on its owner's network told `HTTPS_PROXY=http://10.89.20x.2:3128`. From alice's session, bob's by address: `Network unreachable`; by name: `NXDOMAIN`; and the same the other way. Her own proxy answered: `CONNECT example.com:443` `403 Filtered`, `CONNECT <bob's address>:8080` `403 Access violation`. The proxy's address on bob's network and on the default one, `1.1.1.1:443`, and a container on the default network: `Network unreachable`; her one route is `10.89.201.0/24 dev eth0`, and `ip route add` through the proxy is `Operation not permitted`. The proxy reads `ip_forward=0`, where a container started without the flag reads `1`; two lab containers given `NET_ADMIN` and routes through it reached each other only while it was switched to `1`. Before, on the old single `agent-egress`, alice reached bob by address and by name; after the upgrade her new session did not reach his new one or his old one. Measuring found the proxy had never started (the `Filter` line, SEC-INJECT-2), fixed alongside. That lab could not start a rootless network, which is how a box runs it. **Rootless, measured in CI** by `fleetwright doctor --egress`'s probe (`scripts/egress-smoke.mjs`, `sandbox.yml`), on rootless podman 5.7.0 with netavark 1.16.1 and pasta, as uid 1001, on GitHub's `ubuntu-26.04` and `ubuntu-26.04-arm` runners, with the same result on every line but the session's link-local address (amd64's quoted), with Round 2's proxy (#2139): `ok a site not on the list is refused — example.com: HTTP/1.1 403 Forbidden`; `ok a site Claude needs is reached — api.anthropic.com: HTTP 404`; `ok plain HTTP is refused unless listed for it — http://github.com/: HTTP/1.1 403 Forbidden`; `ok no route around the proxy — 1.1.1.1:443: ENETUNREACH; [2606:4700:4700::1111]:443: ENETUNREACH`; `warn no route to this machine through the network’s gateway — no gateway on agent-egress-6a32966e2d08a241: podman names none, and the probe container’s routes go through none; but it has IPv6 off loopback, eth0 fe80::ace7:50ff:fe4f:6a85/64, over which the other end of its network (rootless podman’s own network namespace) is on its link at an fe80:: address of its own, and that was not tried`; `ok names outside do not resolve — example.com: EAI_AGAIN`; `ok no NET_ADMIN or NET_RAW in a session — EffectiveCaps CAP_CHOWN,CAP_DAC_OVERRIDE,CAP_FOWNER,CAP_FSETID,CAP_KILL,CAP_NET_BIND_SERVICE,CAP_SETFCAP,CAP_SETGID,CAP_SETPCAP,CAP_SETUID,CAP_SYS_CHROOT`; `ok the egress proxy holds no capability — EffectiveCaps none; BoundingCaps none`; `ok container root is not this account — huser 165536`; `ok one person's session cannot reach another's — 10.89.202.1:8080: ENETUNREACH`; `ok one person's proxy refuses another person's address — CONNECT 10.89.202.1:443: HTTP/1.1 403 Forbidden`; `ok probe networks removed` (every line, spaced as printed, in [egress.md](./egress.md), "What is measured"). Round 1's run, with tinyproxy, read `warn` on the plain-HTTP line, a plain request to a listed site forwarded; Round 2's proxy refuses it and holds no capability, and the probe reads both. So no route to the machine is measured over IPv4 only: a session keeps a link-local IPv6 address, the other end of its link is rootless podman's own network namespace (this machine under rootful podman), and reaching it over IPv6 was not tried. IPv6 is left on in sessions, for the reasons in `src/core/egress.js`'s header and [egress.md](./egress.md), "IPv6". The runs before those found the proxy reported up while it had exited, and Ubuntu 26.04's AppArmor confining it; both are fixed (SEC-INJECT-2). Not measured: a deployed box, a person's session through the proxy, Remote Control, and the IPv6 link-local path. `test/egress.test.js`, "two people's sessions go on two networks, each told a proxy on its own, and joining the second restarts nothing (G9)"; `test/egress-probe.test.js`; `test/egress-proxy.test.js`. |
| **G10** | **fixed on packaged Linux, stated elsewhere.** Root's `fleetwright` runs root's store or refuses; the heal refuses a node or a payload the service user controls; the hook, the sidecar token and `uninstall.sh`'s settings edit run as the service user; the lay-out never copies from inside the release tree; `apt purge` no longer falls back to `current`'s uninstaller; the stale-helper advice names a verified installer, not a copy out of the tree; and what root makes, copies or removes inside a directory the service user (or the sidecar's account) owns, it does as that account; and the one-liner as root uses only a checkout root owns, so its repair advice fetches the release on a converted box; and the migrate helper takes the manifest address from a file root owns, not the service user's env file; and the sudoers answers `--repair` acts on, and every seed of root's records, come from root's own files; and root's CLI runs nothing from the service user's env file as root, chowns to no name in it, and hands its variables to no child. A checkout (where the one-liner as root now refuses and names the two ways on), a Mac (where root's `fleetwright` refuses, and the helper, the one-liner and the installer pin root's `PATH` and `HOME` themselves, since a Mac's `sudo` keeps the caller's; `hardening.md`), and a person-run install on a box whose only node 24+ is in the service user's home (run as root, with a warning; the heal refuses) are the remaining cases, each said by the installer or the one-liner. `install-root-sources.test.js`, `bootstrap.test.js`, `doctor.test.js`, `migrate.test.js`, `migration-end-to-end.test.js`, `sidecar-store.test.js`, `reclaim.test.js`, `grants.test.js`, `xo-pools.test.js`, `xo-holder.test.js`. **Measured on a box**, not only in temporary directories: Debian 13 under podman with systemd as PID 1, installed by `bootstrap.sh` from a release tarball and a loopback manifest, with a dedicated service user. With `FLEETWRIGHT_RELEASE_MANIFEST` pointed at a decoy in the service user's env file, `sudo -n fleetwright-migrate` printed `fetching http://127.0.0.1:8099/manifest.json` (root's file) and the decoy's log showed no request from root; with root's file missing, mode 664 or 646, owned by the service user, or empty, it refused and fetched nothing; `sudo -n FLEETWRIGHT_BASE=… fleetwright-migrate` got `sudo: sorry, you are not allowed to set the following environment variables`; a `release-channel` linked to `/etc/shadow` put none of it in the output; `fleetwright-reclaim` removed `releases/.stale-*` only, leaving a decoy base the env file named; root's `fleetwright doctor --repair` ran root's `systemctl` with root's environment (`uid=0 leak=`) and asked their `claude` as them (`uid=996`), never the `FLEETWRIGHT_SYSTEMCTL_BIN` their file named; and `--repair` with `FLEETWRIGHT_SYSTEM_UPGRADE=yes` in their file wrote no upgrades rule. The same run found four places the box disagreed with the installer, fixed with tests in `install-on-a-box.test.js` and `doctor.test.js`: the migrate and reclaim rules matched any arguments (`sudo -l fleetwright-migrate --some-arg` said yes; they now end in `""`); root's doctor described root's own store and said `ok updates can be applied without root` over a release tree the service user could not write, so the `sudo fleetwright doctor --repair` the service user's doctor advised repaired nothing (it now asks as the owner, about the hub's tree, and its repair hands the tree back); the commit-confirm timer was armed only by the wizard, so a `--no-wizard` install, every heal and an update left it disabled; and `uninstall.sh --purge` exited 1 after removing everything. And one the run confirmed from reading: `fleetwright-reclaim` globbed through `releases`, which sits in the service user's base, so a `releases` they replaced with a link to `/srv/rootdir` had root print `reclaimed .stale-precious` and remove root's directory. It now refuses a base or `releases` that is a link (`refusing: … is a symbolic link … nothing reclaimed`, exit 1), compares the physical path after changing into it, and removes only a directory or a link (`reclaim.test.js`). |
| **G11** | **decided and fixed.** Operator boxes are outside a member's vault boundary. The coordinator remembers the SHA-256 of every GitHub code it hands a box (ten minutes, in Durable Object storage key `boxSignIns`, at most 64) and lists them beside each device's sign-in; the minter refuses a listed code before GitHub is asked (`box_sign_in`), so a sign-in started for a box never becomes a device's. A sign-in recorded before the fix could not be told from a phone's, so every one was ended: records now carry a version (`SIGNIN_VERSION`), one without it is no device's and renews into none, and each member's phone signs in to GitHub once more after the deploy. Vault items and approvals were not touched; an approval a forged sign-in made stays until its person removes it, and shows in their vault list with the fleet account that made it. A compromised coordinator can still begin its own flow or leave a code off the list, and an old coordinator sends no list and is served as before. `test/vault.test.js` (two G11 tests). |
| **G12** | **fixed.** Protocol 14's `boxSecrets`, set by the coordinator on `start` and `resume` from whether the session's owner administers the box, decides whether the box's own named secrets may answer it; otherwise only the owner's vault does (`sessionSecret`). A member's `secret` start on a box they do not administer that speaks below 14 is refused `host_outdated`, and a member's `secrets` listing covers only boxes they administer. Fleet sessions started before the host update carry no flag, so the box's secrets stop answering them, admins' included, until resumed through a v14 coordinator; a resume on a host below 14 cannot be scoped. `test/box-secrets.test.js`, `test/box-secrets-hub.test.js`, `test/ownership.test.js`. |
| **G13** | **fixed, except a member's own boxes.** A removal is a debt each live operator-tier enrolment owes until the box says it is paid: the coordinator-only `forgetperson`, asked at once or on the box's first answering report after it returns, retried after five minutes, with the old `stop` and `unlink` for a box too old to know it; the removals kept under Durable Object key `removals`, at most 200. The box bins the person's sessions with nothing to bring them back on boot, and deletes their Claude account, their sign-ins with the renewal material, and their vault copies, and ends a Claude sign-in in their name still waiting for its code. `unlink` now drops renewal material too. Their own boxes are not asked; a pool's sign-in held in sidecar memory goes on the next vault pass, within ten minutes. `test/config-frame.test.js`, `test/forget-person.test.js`, `test/github-renewal.test.js`, `test/login-ownership.test.js`. |
| **G14** | **fixed, rotated on upgrade; and a user per box, turned on from the policy screen.** The edge pair's CARP password and the routers' key, kept in their `xenStoreData` where `xo.getAllObjects` shows them to every signed-in user (measured on 5.211.0), are kept in the preferences of the `fleetwright-edge-keys` user, which only an admin reads back (measured); the routers carry a hash of the password and the certificate's pin. The next policy job clears the old fields from every router and rebuilds the edge on the way out's pool with a new password and key, asked or not. The old values stay valid until that rebuild. A session machine's cloud-init drive is readable through Xen Orchestra by any box holding the fleet's token until boot destroys it (measured at Xen Orchestra's check), so it no longer carries the Claude login: the machine asks once enrolled and the box that made it hands it over sealed (`vmlogin`); its ticket lives fifteen minutes, and spent twice it is refused, recorded as `vm.ticket-reused` and the host it let in revoked. Not closed: the ticket itself stays on the drive and cannot be bound to the machine, and the machine's own disk, where the login lands, passes the same check for its life (measured at Xen Orchestra's check, the export not measured). Both reach only boxes the pool's owner approved for it, and a user per box now narrows them to the box that made the machine: a policy apply that names the boxes (`boxes`, sent by both phones where the machine says `box-users`) mints `fleetwright-box-<id>` for each and seals the tokens back; the vault hands `hypervisor:<address>+<box>` to that box alone; a box makes, sweeps and works its own machines and the shared token the ones with no box; a gone box's machines are handed to the first named box or removed by the sweep's own rule before its user goes, a busy one holding that user; and the next apply, once every box has its own item, sets `retireShared`, which hands machines still on the shared user to the first named box and has the phone forget the shared item, the user itself staying for the phone's own sign-in. `test/edge-router.test.js`, `test/xo-setup.test.js`, `test/edge-credentials.test.js`, `test/xo-pools.test.js`, `test/xo-box-users.test.js`, `test/pool-vms-coordinator.test.js`, `test/vm-claude-login.test.js`, `test/vault.test.js`, `test/xo-box-cutover-in-apps.test.js`. |
| **G15** | **narrowed: a press answers only what the phone's own key opened, in the words it holds, on both phones, and a phone with no key is sent nothing a button acts on; open: a forged notification's words still render, and iOS still draws buttons on one that skips the extension, which a press refuses.** Follow-ups: iOS category names per install (an App Group and a profile change), a coordinator signature pinned at pairing, a test notification the phone should refuse. §4.10 here; `relay-terms.md` "What the relay can originate" and "A device token is not bound to a fleet"; `push-encryption.md` "What it hides, and what it cannot" and its table. The other two asks in #350 were met when the relay was built: observability is off in `worker/wrangler.relay.toml` and the relay has no Sentry DSN, held by `test/relay.test.js`; and the payload `relay-terms.md` describes (`promptId`, `answers`, the category) is the one `#notify` sends. |
| **G16** | **built against a recording stand-in for Podman, and measured in CI on rootless Podman; not on a box.** One proxy per owner, `agent-egress-proxy-<tag>` with its settings under `egress/<tag>/`, its list the owner's own, and the hosts an engine reaches added for that owner while one of their running sessions or a sign-in on the box uses it. `test/egress.test.js`: a first start runs the person's own proxy on their network and the default one at a fixed address; two people's sessions go on two networks, each told a proxy of their own, and the second starts nothing of the first's; the hosts an owner's engines reach go on their own proxy's list, and changing it replaces their proxy alone; a session started while its owner's sign-in waits keeps that engine's hosts; two first starts for one person at once start one proxy; a restore at boot starts each person's proxy once, with every one of their engines on it; the hosts given as a function are worked out at the person's turn, and when that throws the answer is a refusal with the reason; and a session the restore refuses adds none of its hosts. Two real tinyproxies have now run side by side, one per probe person, each on its own network, in CI on rootless podman 5.7.0 (`ubuntu-26.04` and `ubuntu-26.04-arm`): `ok one person's proxy refuses another person's address — CONNECT 10.89.202.1:443: HTTP/1.1 403 Filtered` (G9's row has every line). Not measured: an engine's sites added to one person's proxy and refused by another's on a box, egress.md's step 4. |
| **G17** | **built and tested against stand-ins; not run on a box.** The box holds every start in a tree to what its person signed in every signature mode, refuses without containment, checks the grant's seven days, tree, mode, depth, engines and exact member, runs a child only on the grant's signed engines narrowed by its own setting, keeps its own day's count in `spawn-count.json` (0600, read at boot, refusing when it cannot be read), scopes a read or stop to the tree's children by its own record, takes asks and tree fields only from the sidecar's own token, and lets one session ask six times a minute. `test/session-trees-host.test.js`, `test/session-trees-coordinator.test.js`, `test/intent-signature.test.js`, `test/signed-carry.test.js`. No session has started another on a real box. |
| **G18** | **fixed.** Under `FLEETWRIGHT_SANDBOX_EGRESS=allowlist` a box refuses to start on any `FLEETWRIGHT_SANDBOX_ARGS` that would route a session around the limit, and with `FLEETWRIGHT_SANDBOX_ALLOW_UNSAFE_ARGS=1` starts open and reports `egressWhy: args`. `test/egress-config.test.js`, `test/sandbox-args.test.js`; the probe runs with the box's arguments (`test/egress-probe.test.js`). |
| **G19** | **corrected in the docs; the code is unchanged.** SEC-CRED-2 states the Claude login's exception. Closing it is recommendations-review.md §2's experiment, which has not been run. |
| **G20** | **built (protocol 30); measured in unit tests, and by the probe on rootless podman in CI (observe records a site and still refuses another person's address, egress.md "What is measured"); not yet on a box.** A box under the allowlist or observe keeps, for each person, which sites their sessions asked their proxy for (`egress/<tag>/seen.json`, `0600`, 512 sites a person, 30 days; [egress.md](./egress.md), "What is recorded"). A hostname is what a session asked for, so it can carry what a session read (a secret in a subdomain), and the record is metadata about a person's work. Bounded so: the sidecar sends `egressSeen` only to a coordinator that has shown it speaks 30; the coordinator keeps it only from a box that speaks 30, through one shape (`seenShape`: owner `person.<16 hex>` or `box`, known words only, no address of a person), in memory and never in storage, and puts none of it in an event, a log line, an export or the operator's view (`operatorView`); a person sees their own sessions' sites only from a machine that may act for them, whoever administers the machine sees every person's, and anybody else sees only whether it records. A client address is named as a session only when podman says that container is on the person's own network and its record is the same person's. Forgetting a person deletes their record on the box (`forget-person.js`); a forgotten session's name comes out of every site. Not stopped: root on the box, and the service account, read the file; the proxy's own log (podman's `k8s-file`, 4 MB, removed with the proxy) holds the same lines until it is replaced. Since protocol 31 the same rules hold for what a phone allowed (`egressAllowed`, G21), and the site a session was refused travels only in a push sealed to its person's phone (`session.egress-blocked`; the ring and a keyless phone are told it happened, never which). `test/egress-coordinator.test.js`, `test/egress-seen.test.js`, `test/sidecar.test.js`. |
| **G21** | **built (protocol 31); measured in unit tests, and by the probe on rootless podman in CI (a site allowed and taken off as a phone does it, reached and closed over the same proxy); not yet on a box or a device.** `egressallow` puts a site on a box's proxy lists, for the asker's sessions (`me`) or everybody's (`machine`), which widens what a sandboxed session reaches. The threats: a coordinator that lies about who asked, a prompt injection that reaches an MCP client or a session and asks for its own way out, and a delegation spent on it. Bounded so: no grant may name it (`NEVER_DELEGATED_VERBS`: `grantShape` refuses the whole grant, with `pinadmin`), the coordinator never carries a delegation with it, refuses it unsigned and refuses it where the signature does not hold for that box, and no MCP tool offers it (`APP_ONLY`); the box runs it only on the verdict `signed`, whatever `FLEETWRIGHT_REQUIRE_SIGNED` says, and refuses as cannot tell where it cannot check; `me` is the signed actor's own list, never a parameter; `machine` only from whoever administers the box, and from a pinned admin where it pins; a site is a lowercase name with a letters-only top level, never an address, matched whole, and a name that answers loopback, link-local, metadata, podman's or any person's egress subnet is still refused by the proxy, and since protocol 33 one that answers the box's own network unless its admin turned that on (G22). A change reaches running sessions by a reload (SIGHUP) of each affected proxy, and taking one off closes its tunnels; the answer names a proxy that could not be told rather than claim the site is reached (C-5). What is allowed is health's `egressAllowed`, shown as G20's record is and never to the operator; a session refused a site is said to its own person in a push with the site sealed to their phone, the feed and any keyless phone told only that it happened. Not stopped: on a box that pins nobody, a coordinator that names a throwaway account admin of a box acting for nobody could have it allow a site for everybody there, signed truthfully as that account (the same bound as an image or channel there, and the reason to pin); a person who allows a site a session asked for under an injection has been asked, in words that say what leaves the machine, and said yes. `test/egress-coordinator.test.js`, `test/egress-allow.test.js`, `test/egress.test.js`, `test/egress-probe.test.js`. |
| **G22** | **built (protocol 33); measured in unit tests and on real Podman (root 4.9.3 here, and rootless in CI's `sandbox.yml`: `scripts/egress-allow-smoke.mjs` 7a to 7e); not yet on a box or a device.** Before 33 the proxy let `10/8`, `172.16/12` and `192.168/16` through on purpose, so a name allowed from a phone (G21), or any listed name, that answered an address there reached the box's LAN, and the phone showed only the name: a session could ask its person to allow a name that points at their router. Now the proxy refuses, after the lookup and by the check that holds against DNS rebinding, `10/8`, `172.16/12`, `192.168/16`, `100.64/10` (carrier-grade NAT, and Tailscale), `fc00::/7`, `fec0::/10` and local-use NAT64, and the IPv4 inside the mapped and well-known NAT64 forms, as `lan`, in observe too, as it does loopback ([egress.md](./egress.md), "The machine's own network", which says why each range is in or out). One switch a box, *Sessions may reach this network*, off unless turned on: `egresslan`, on the same terms as `egressallow` (never delegated, never through MCP, signed by whoever administers the box for that request whatever the box's mode, a pinned admin where it pins); each proxy reads it in place, and turning it off closes every tunnel to such an address. Health's `egressLan` is the switch, null where it cannot be kept (an unreadable record, or a proxy from before the rule that could not be replaced). Not stopped: with the switch on, every person's sessions on the box reach every device on its network through any name they may reach, which the question before it says; the box's public addresses and anything routed beyond the LAN are the internet's, as before; and an operator who points a session at the network some other way (`FLEETWRIGHT_SANDBOX_ARGS`, G18). `test/egress-proxy.test.js`, `test/egress.test.js`, `test/egress-allow.test.js`, `test/egress-seen.test.js`, `test/egress-coordinator.test.js`. |

---

## 10. Non-goals — what this does not defend against

Stated plainly, because omission is where a security document lies.

- **A compromised coordinator, for a person who does not sign.** It can forge
  instructions and drive the credential verbs (§4.1) as a person who has listed
  no key, and as anyone on a box whose operator set `FLEETWRIGHT_REQUIRE_SIGNED`
  to `off`. On the default, `signers`, a box refuses an unsigned request that
  names nobody and one that names a person it has been shown a key for
  ([`signed-intents.md`](signed-intents.md), SEC-COORD-2); `all` refuses every
  unsigned one. Once a machine has pinned an admin, reboot, upgrade, update,
  changing its release channel or image, and restoring somebody else's session
  are refused unless a pinned admin signed, whatever the switch says, and the
  pin is the machine's own record rather than a name the coordinator supplied
  (`pinned-admins.js`). If this matters to you, do not deploy the coordinator
  anywhere you would not deploy the thing it controls, and do not leave a
  person who can reach a credential without a listed key.
- **Misuse of legitimately-held access by a session** (§7). Bounded in theft,
  not in use.
- **Mutually distrusting users on one host** (§4.7). Container filesystems, not
  uids. Use separate hosts.
- **A malicious platform party** — Cloudflare, Apple, Google, GitHub, Anthropic.
  Their compromise or legal coercion is out of scope. The design's only hedge is
  that no single one of them is a credential *store* for the others.
  The relay is **not** one of them: it is ours, a first party holding our push
  credentials, and §4.10 bounds it rather than this list excusing it.
- **Root on a live host** (§4.2). Nothing running on a box defends against root on
  that box; TPM sealing narrows the *disk/backup* case (§4.6) and is aspirational.
- **A stolen unlocked phone**, beyond one revocation. The credential is a bearer
  token until enclave-backed keys ship.
- **Denial of service.** Fan-out timeouts and a host that will not answer are
  handled for *correctness* (a mute host degrades its own entry, not the fleet),
  not for availability under a determined attacker. **Enrolment is the exception
  and was fixed rather than accepted** (§9-G7): a global lockout let anyone who
  could reach the endpoint keep enrolment shut indefinitely without ever nearly
  guessing a code, so it is a bounded delay now — slow under attack, never
  closed. Nor closed by one member filling it: the 200 live hosts a fleet can
  store are shared out at 25 per person (`hosts.js`), the operator's boxes
  not counted, so a member's own excess is refused with `person_full` and
  everyone else's enrolment goes on. A readmitted machine counts as a new
  one, and a re-key that hands a box to another person counts in theirs.
- **Traffic analysis / metadata.** The coordinator sees which member touched which
  host and when; that is not hidden.

---

## 11. Change checklist

Hold a change against this. If a box is unchecked, the change is not done.

**Adding or changing a verb**
- [ ] No free text reaching a terminal or model context (SEC-PROTO-3.1). The
      two verbs that carry it (`start.task`, `send.text`) each took a decision
      by the owner; a third takes another, and all eight of SEC-PROTO-3.1a.
- [ ] No identity-shaped parameter; aiming is by `scope` (SEC-PROTO-3.2).
- [ ] No path parameter (SEC-PROTO-3.3).
- [ ] If it reads/writes a credential, §4.1 updated in the same change; the
      "start and stop" sentence not repeated (SEC-COORD-1, SEC-PROTO-3.4).
- [ ] New verb, not a new parameter, unless the whole fleet moves at once
      (SEC-PROTO-3.5).
- [ ] Re-validated host-side, not only coordinator-side (SEC-PROTO-2).
- [ ] If it carries a secret, added to `redact.js`'s `SECRET_FROM` (SEC-LOG-1).

**Adding a provider (`connectors.js`)**
- [ ] Whether it can mint short-lived tokens is stated (`expiresAt: null` shown,
      never smoothed over).
- [ ] The pre-filled scopes err toward the work succeeding *and* are unstickable.
- [ ] No shared fallback, for any provider. Claude used to be the exception and
      is not one any more — there is no box account to fall back to
      (`one-account-per-person.md`).
- [ ] Any at-rest material placed per §3; refresh-type material to
      `.renewal.json`, never `.env` (SEC-CRED-2).

**Adding a credential store or a place a secret travels**
- [ ] The coordinator cannot read it (SEC-CRED-1), unless it is inert alone
      (client-secret exception) and that is argued.
- [ ] Row added to §3 with: at rest, readable by, rotation, revocation, detection.
- [ ] File mode `0600`/`0700` and re-checked on read (SEC-CRED-3, close G5).
- [ ] Rotation actually reaches every copy, or the doc says it does not (avoid G2).

**Adding something the machine does to a session's files on its own**
- [ ] It runs no program, hook or configuration the session wrote: a git
      directory of the machine's own, never `git -C <the session's checkout>`
      (SEC-CKPT-1).
- [ ] What reads the session's files holds no credential and no network, and
      what holds the credential reads none of the session's files.
- [ ] Where it sends them is fixed before the session could change it, or a
      change is refused in a sentence.
- [ ] Anything that could publish is off unless a person signed it on.

**Adding a surface that logs**
- [ ] Command lines pass through `redactCommandLine` before any log call
      (SEC-LOG-1).
- [ ] The surface does not put pane text, titles, or secrets in a journal a
      phone can read via `logs`. Who can read one is bounded too: a box's
      journal is the admin's, or the one person the box acts for
      (`mayActFor`), because it names everyone's work on that box.

**Adding a surface that reaches a host locally**
- [ ] It does not assume the loopback API is authenticated (SEC-HOST-2).

**SEC-LOG-1** — Every surface that logs a command line MUST redact through the
single `redact.js` table; a new secret-bearing command MUST be added to
`SECRET_FROM`. Per-site care is forbidden — it rots (the authorization code
leaked from three sites for months for exactly this reason).
*Falsify:* `http.js`, `telegram.js`, `sidecar.js` all call `redactCommandLine`;
`test/redact.test.js`. A tripwire test SHOULD assert every mutating verb carrying
a `secret`-typed param appears in `SECRET_FROM`.

---

## 12. Property index

| ID | One line |
|---|---|
| SEC-ACTOR-1 | Every component's compromise cost is bounded and written |
| SEC-COORD-1 | Verb set and the blast-radius sentence stay in sync |
| SEC-COORD-2 | Signed intents, `signers` by default per box, reduce coordinator compromise to DoS for everyone who signs |
| SEC-HOST-1 | A host holds credentials for itself and its members only |
| SEC-HOST-2 | Multi-user hosts token-gate the loopback API |
| SEC-SESSION-1 | Session identity is the bind-mounted socket |
| SEC-SESSION-2 | State split by lifetime; only `forget` deletes volumes |
| SEC-SESSION-3 | Not isolation between distrusting users on one host |
| SEC-SESSION-4 | Egress is open; say so wherever containment is claimed |
| SEC-SESSION-5 | (Measured in a lab) rootless maps escape to an unprivileged user |
| SEC-SESSION-7 | No hub action runs a program from a session's container; its port is reached by a helper from the image |
| SEC-CRED-1 | Coordinator holds no secret that derives a session credential |
| SEC-CRED-2 | Provider refresh tokens never reach a session; the Claude login's does, and says so |
| SEC-CRED-3 | Credential files 0600/0700, re-checked on load |
| SEC-CRED-4 | The Worker reads each secret under one name; a removed one stays removed |
| SEC-CRED-5 | A join token adds one new machine under one name, once; a second spend is seen and undone |
| SEC-ID-1 | OIDC: issuer checked before key fetch |
| SEC-ID-2 | `email_verified` required; relay addresses refused with remedy |
| SEC-ID-3 | `actor` is carried, not verified; not local authorisation |
| SEC-ID-4 | One lost device is one revocation |
| SEC-ID-5 | Nothing replayable crosses the wire in host auth |
| SEC-ID-6 | `fleet:` prefix required to resolve an actor to a credential row |
| SEC-ID-7 | An ID token buys at most one credential, across a restart |
| SEC-ID-8 | A provider sign-in is finished only by the person who started it |
| SEC-PROTO-1 | The command line is built from literals, never received |
| SEC-PROTO-2 | The verb allowlist is the defence, re-validated host-side |
| SEC-PROTO-3 | The five conditions that make a verb safe to add |
| SEC-PROTO-4 | `promptId` folds the dialog body in for permission and trust, not resume (G3, fixed) |
| SEC-PROTO-5 | The loopback API and the untokened hook endpoint |
| SEC-INJECT-1 | No defence against a session misusing what it holds |
| SEC-INJECT-2 | (Opt-in; measured in CI, not on a box) default-deny egress bounds misuse to a list of sites |
| SEC-INJECT-3 | Dangerous mode on an untrusted repo is arbitrary execution |
| SEC-INJECT-4 | An operator's ask-first is a ceiling on the bypass flag for every fleet start |
| SEC-LOG-1 | One redaction table; new secret commands added to it |
| SEC-BUILD-1 | Security-relevant dependencies pinned |
| SEC-RELAY-1 | The relay can deny and originate, never read; a phone answers only what its own key opened, in the words it holds (G15; iOS still draws a forgery's buttons and refuses the press) |
| SEC-CKPT-1 | A checkpoint is built without the session's git configuration, a token or a network, and pushed by the hub: never forced, never to the default branch, never to a public repository the start did not allow, never to a repository other than the one pinned |
| SEC-TREE-1 | A session starts sessions only under its person's spawn grant, which the box checks in every signature mode; the coordinator holds depth, the fleet's day and the model, the box seven days, mode, its own day, members and tree scope (G17) |

---

*This document supersedes the security claims in `trust.md`, `design.md`,
`intents.md`, `coordinator.md` and `github-app.md` wherever they conflict with it,
and §9 names each conflict. When you fix a gap, delete the false sentence in the
named file and cite the property ID here in the commit.*
