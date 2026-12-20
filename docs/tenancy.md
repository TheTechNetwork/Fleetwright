# Tenancy: one coordinator, a fleet for each address

On 9 December 2026 the owner decided that the coordinator we run will hold
more than one fleet: one deployment on `fltwrt.com`, a fleet for each invited
tenant, each at an address of its own (`yumi.fltwrt.com`), and none able to
see another. Round B built the parts that make that possible, and the deploy
that carries them switches the one fleet that exists, Eli's, onto them. Round
D (protocol 29) gives the operator a page to make, suspend and delete fleets,
and each fleet's admins a way to let the operator look in for a while, to
cancel a deletion, and to choose the GitHub organizations its runners work
in. Until the operator makes a second fleet, Eli's is the only one.

This page is for people who use a fleet, run one, or review the trust it asks
for. It says what a tenant is, what keeps two apart, where that stops, and
what the owner has to do before any of it is reachable. The code is the
authority where this page and it disagree; the comments in
`src/fleet/coordinator/tenants.js` and `worker/src/tenants-do.js` are where it
starts.

**If you run your own coordinator, none of this applies to you.** A
coordinator holds one fleet unless it is told otherwise, and every fork, and
the fork-safe `worker/wrangler.toml`, is that. Self-hosting stays the answer
for anybody who will not extend the trust described under [where it
stops](#where-it-stops).

## Why this reverses "no shared coordinator"

Until 9 December 2026, [`coordinator-deploy.md`](./coordinator-deploy.md),
[`relay-terms.md`](./relay-terms.md), the product page and
[`ROADMAP.md`](../ROADMAP.md) all said we would never run a coordinator for
anybody else. The reason was [`trust.md`](./trust.md)'s table, where
coordinator → host is *trusted absolutely*: a coordinator can start a
dangerous-mode session on any host in its fleet and read the credential file
out of it. That is still true of a coordinator, ours included. What changed is
everything around it:

1. **Tenants are invited, not strangers.** Only the operator makes a tenant,
   from its own page ([below](#making-suspending-and-deleting-a-fleet)). The coordinator
   still holds the power `trust.md` describes over every box in every fleet on
   it, and this page says so rather than leaving it to be inferred.
2. **The box, not the coordinator, now has the last word on what matters.**
   [Signed intents](./signed-intents.md) and [pinned
   admins](./signed-intents.md#pinned-admins) did not exist when the old
   sentence was written. A box set to `FLEETWRIGHT_REQUIRE_SIGNED=signers` (the
   default) or `all` refuses an intent no listed key signed, and from protocol
   27 the signature names the fleet as well as the box. Boxes in a tenant's
   fleet should pin their own admins, run `all`, and, once no phone signs
   without the fleet, take only what names it
   (`FLEETWRIGHT_FLEET_SIGNATURES=required`, [below](#how-each-client-finds-its-fleet)).
3. **A fleet is a Durable Object of its own**, not rows in a shared one
   filtered by a key. The code inside it has no tenant parameter to forget.
4. **The operator has no way into a fleet's contents unless the fleet lets
   it in.** The operator makes, suspends and deletes fleets from a list that
   never opens one, and reaches inside a fleet only while that fleet's admin
   has turned [operator access](#operator-access) on, for an hour, a day or
   a week, along a fixed table, with every request written down where the
   fleet's admins read it.
5. **What does not change**: the operator deploys the code and runs the
   minter, so everything above is enforced by code the operator controls, not
   by cryptography the tenant holds. [Where it stops](#where-it-stops) says
   what that means.

## What a tenant is

A tenant is a fleet: its machines, sessions, members and their tree,
invitations, who may sign in, its name, budgets and spend, tasks, routing,
runner repositories, linked repositories and approvals. All of it lives in
the fleet's own Durable Object, as it did when there was only one.

| | |
|---|---|
| **Fleet id** | twenty characters of `[a-z0-9]`, random, made once, never changed. It is what a device signs and what a box pins. It is never the slug |
| **Slug** | the fleet's name in its address: 3 to 30 characters of lower-case letters, digits and single hyphens, starting with a letter and not ending with a hyphen. No `--`, which also refuses every `xn--` punycode label. Never changed once made. Eli's is `bbb` |
| **Reserved** | labels no fleet may have, because each is or may become a host of the deployment's own: `www`, `auth`, `sign`, `demo`, `docs`, `api`, `admin`, `ops`, `operator`, `push`, `relay`, `mail`, `invites`, `status`, `apt`, `install`, `help`, `support`, `static`, `assets`, `cdn`, `mcp`, `app`, `apps`, `minter`, `fleet`, `root`, `test`, `staging`, `dev`, `eu`, `us` |
| **Canonical origin** | the address the fleet hands out in every URL it builds: the install line and every command `/install` and `/prereq` print, OAuth redirects, the MCP metadata, invitation links, a runner's coordinator. `https://<slug>.fltwrt.com` for a new fleet, and `https://fleet.thetech.network` for Eli's |
| **Status** | `active`, `suspended` or `deleted`. A deleted fleet's slug is never given to anybody else |

The fleets are listed in a directory, a Durable Object of its own (`Tenants`,
`worker/src/tenants-do.js`) that holds one row per fleet and nothing from
inside any of them. A new fleet's object is named after its id, so renaming
one later would move no data. Eli's row names the object the coordinator has
always used, `fleet`, so nothing was moved to make it a tenant.

**Making a fleet is not built yet.** The directory can make one
(`Tenants.create`, with the address of its first admin), and the tests do;
nothing a person can reach calls it. A new fleet's first admin is the person
named when it was made and nobody else: the first sign-in of anybody else is a
member, and `FLEETWRIGHT_FIRST_ADMIN` is never read for it. Its allowlist
starts empty apart from that person, and its name is its slug until an admin
gives it one.

## Single mode and tenant mode

One setting decides which a coordinator is.

| | Single mode | Tenant mode |
|---|---|---|
| Set by | `FLEETWRIGHT_TENANT_DOMAIN` unset | `FLEETWRIGHT_TENANT_DOMAIN` set; with a fleet from before, also `FLEETWRIGHT_LEGACY_HOST`, `FLEETWRIGHT_LEGACY_TENANT` and `FLEETWRIGHT_LEGACY_OBJECT`, which go together, and the Worker answers 503 saying so to some of them without the rest |
| Who runs it | every fork, the container, and every coordinator before Round B | ours, from the deploy that carries `worker/wrangler.production.toml`'s four settings |
| Which fleet | one object, `idFromName('fleet')`, no directory | the directory row the request's address names |
| An address that names no fleet | not asked: there is one fleet | a plain 404 with `cache-control: no-store`, the same bytes for a reserved label, an unknown slug, two labels, a port, punycode, another domain, and a suspended or deleted fleet |
| Who may sign in, and the fleet's name | `FLEETWRIGHT_AUTH_ALLOW` and `FLEETWRIGHT_NAME`, read from the environment; `PUT /api/settings/*` answers 409 naming the setting to change | kept in the fleet's own object and changed by its admins (`GET /api/settings`, `PUT /api/settings/allow`, `PUT /api/settings/name`; on both phones under People, "Who may sign in" and "This fleet's name") |
| Rate limits | keyed `single:<kind>:<part>` | keyed by the fleet's id first, so one fleet can spend only its own; an address that names no fleet spends a bucket of its own. Asking the directory about a name this isolate has not looked up lately spends `DIRECTORY_RATE_LIMIT` first, sixty a minute per address, and past it the answer is a 429 rather than a 404, because whether the name is a fleet was never asked |
| Push through push-apn-relay | no `scope`, byte for byte as before | `scope` is the fleet's id, so the relay counts each fleet's share apart |
| `GET /api/me` | no `fleet` | `fleet: { id, slug, origin }` |
| Config frame to a box at protocol 27 | names no fleet | names the fleet's id, which the box pins |

**Switching ours is one deploy, and so is switching back.** The four
settings are in `worker/wrangler.production.toml`. Deploying them puts
`fleet.thetech.network` in front of the directory, which seeds Eli's row once
and points it at the object single mode always used: same object, same hosts,
devices and people. The first time Eli's fleet is seen in tenant mode it
copies `FLEETWRIGHT_AUTH_ALLOW` and `FLEETWRIGHT_NAME` into its own rows, so
nobody's access changes; from then on the environment is not read for it,
and People on a phone is where its allowlist changes. **To roll back**, delete
the four lines and deploy. The object serves a request that carries no fleet
header, which is what single mode sends, and goes back to reading the
environment.

**The two copies are never synced.** Tenant mode reads the fleet's copy, so
an edit to `FLEETWRIGHT_AUTH_ALLOW` or `FLEETWRIGHT_NAME` after the copy is
not seen. Rolled back, the coordinator reads the environment, so an edit an
admin made under People is not seen. Switched on again, it reads the fleet's
copy, admin's edit included. When the two differ the fleet's object logs once
which settings differ and which copy it is reading, so an edit that seems to
have vanished has a line saying where it went.

## The legacy host

`fleet.thetech.network` is fleet `bbb`. Every phone, box and MCP client that
existed before Round B knows that address, and none of them has had to change
anything. Until the day the fleet moves, its canonical origin is still
`https://fleet.thetech.network`, so even reached at `bbb.fltwrt.com` it hands
out URLs naming the old address. Moving every client to the new one, and
retiring the old address after a fixed period, is built and waits on one
setting: [Moving to fltwrt.com](#moving-to-fltwrtcom), below.

The legacy host keeps its own browser sign-in buttons. With the [auth
host](#sign-in-through-one-address) set, a fleet under `fltwrt.com` signs in
in a window on `auth.fltwrt.com`; the legacy host is already a registered
origin with every provider and its page signs in as it always did. Its
GitHub and Cloudflare sign-ins are another matter: the route through the
auth host belongs to the fleet, not to the address it was asked on, so a
phone or a box of `bbb` comes back through `auth.fltwrt.com` whether it
reached the fleet at `fleet.thetech.network` or at `bbb.fltwrt.com`, and the
auth host hands it on to `fleet.thetech.network`, the origin on `bbb`'s
directory row, where the page that finishes a box's sign-in finds the
browser's credential.

## Moving to fltwrt.com

The legacy fleet gets an address of its own, `https://bbb.fltwrt.com`, and
every client follows it there. **Nothing moves data**: both addresses reach
the same object, so until the old address retires every step is undone by
configuration, and a client that already followed keeps working after a
rollback because `bbb.fltwrt.com` answered for the fleet before the move as
well (protocol 28; CONTRACT-T §5 and §7).

### Two dates

Both go in `worker/wrangler.production.toml`, by a reviewed pull request.

| Setting | What it is | Unset |
|---|---|---|
| `FLEETWRIGHT_LEGACY_MOVED` | T0, the day the fleet moves, like `2027-01-04` | not moved, and removing it moves the fleet back |
| `FLEETWRIGHT_LEGACY_RETIRES` | R, the day the old address stops answering | ninety days after T0, and never more than 180 |

The deploy refuses `FLEETWRIGHT_LEGACY_MOVED` without `FLEETWRIGHT_AUTH_HOST`,
because a sign-in started at the new address would come back to an address no
provider lists; it refuses `FLEETWRIGHT_LEGACY_RETIRES` alone, and anything
that is not a date (`deploy_moving_check` in `worker/deploy-hosts.sh`). A date
the Worker cannot read is taken as unset and logged once, so a typo is no move
rather than a move on the wrong day. The deploy also refuses the move while
`fltwrt.com` is not an active zone it can see, because the minter signs a move
only to an address under it, and refuses a day the calendar does not have
(`2027-02-30`), which the Worker would read as unset too.

One thing already uses the new address before T0: the ephemeral Mac
workflow's default coordinator is `https://bbb.fltwrt.com`
(`.github/workflows/ephemeral-mac.yml`). That is harmless, because
`bbb.fltwrt.com` has reached the same fleet since Round B; it only means CI's
Macs are never on the list of what still uses the old address.

### What changes at T0, and at R

From T0 the fleet names `https://bbb.fltwrt.com` as its address: in install
lines and in `/api/me`. The operator's `/ops/tenants` still lists the origin
stored in the directory row, which is the old one until the row is changed.
On the old address:

- **A browser asking for a page** gets a 308 to the same page at the new
  address.
- **Everything that cannot follow a redirect to another origin with its
  credential** is answered as before, with a `fleetwright-moved` header naming
  the new address: the API, a machine's socket, MCP, OAuth, `/install`,
  `/.well-known/`, `/healthz`.
- **`GET /api/me` carries `moved`**: a move the minter signed (`/relocate` on
  the minter, for the fleet the coordinator names, only to
  `https://<that fleet's slug>.<FLEETWRIGHT_TENANT_DOMAIN>`, for at most
  thirty days), and `retiresAt`. Asked again a week before it runs out.
- **An MCP client** is still sent to the old address to sign in, so it keeps
  working, and is told in its instructions and beside every tool reply:
  "This fleet has moved to https://bbb.fltwrt.com. Remove this MCP server and
  add https://bbb.fltwrt.com/mcp; https://fleet.thetech.network stops
  answering on 4 April 2027."
- **The fleet notes what still uses the old address**: each machine by its
  socket, each phone by the credential it signs in with, MCP clients marked,
  and anything seen at the new address since T0. One row, `legacySeen`,
  bounded and written at most every ten minutes. An admin reads it as
  `GET /api/moving`, and on either phone under You › Fleet address. Something
  never seen at all is listed as "Not seen since the move", never left out.
- **From fourteen days before R**, once a week while the list has anything on
  it, every admin is notified: "fleet.thetech.network stops answering on
  4 April 2027. 2 machines and 3 sign-ins still use it." (`fleet.moving` in the
  event log).

From R the coordinator answers 410 to everything on the old address, a
socket included: "This fleet moved to https://bbb.fltwrt.com, and this address
no longer answers." That includes `/apple/notifications`, so Sign in with
Apple's server-to-server notifications must be registered at the auth host
before R (runbook step 3), and any link to the old host stops working; the
apps here register no Universal or App Links on it, and come back from a
provider through `fleetwright://`. Two paths on the old hostname are other
Workers' routes and keep answering: `/.well-known/fleetwright-minter`, the
minter's key, until its route is removed with the hostname at step 10, and
the relay's `/relay/*`, whose own retirement is in
[`relay-terms.md`](./relay-terms.md). Nothing else changes.

### How each client follows

| Client | How it moves | Back |
|---|---|---|
| A machine at protocol 28 or above | An admin presses **Move** beside it under You › Fleet address. The phone signs `relocate` for that machine, and the coordinator writes the minter's move into it (`move`, set by the fleet and so outside the phone's signature, as [`signed-intents.md`](./signed-intents.md#a-move-signed-by-the-minter) says). The machine checks the move against what it pinned, dials the new address, and comes back by itself unless it connects there and is told its own fleet within ten minutes ([`sidecar.md`](./sidecar.md#which-address-it-uses)) | `sudo -u <the key's account> fleetwright-sidecar relocate --back`, then restart the sidecar. Once `install.sh --upgrade` has written the move into `/etc/fleetwright-sidecar.env` there is no move left for `--back` to forget, and going back is a hand edit of that file |
| A machine below 28 | By hand, with the line the list shows for it, which is the one `relocate` refuses to need: `sudo sed -i 's#^FLEETWRIGHT_COORDINATOR_URL=.*#FLEETWRIGHT_COORDINATOR_URL=https://bbb.fltwrt.com#' /etc/fleetwright-sidecar.env && sudo systemctl restart fleetwright-sidecar` | the same line with the old address |
| A phone | By itself, on a build with this round, when it next opens or comes back to the front. It takes `moved` only when the new address is one label under `fltwrt.com`, the move is from the address it uses, now is inside the window, the fleet is the one `/api/me` names, the minter key the new address serves is the one the old address serves, and the signature holds. It keeps its credential and says once: "Your fleet's address is now bbb.fltwrt.com." | Sign out and type the old address |
| A phone where a check fails | It keeps its address and says under You: "Whether this fleet moved is unknown: the move could not be checked, so this phone kept the address above." | — |
| An MCP client | Its owner removes the server and adds `https://bbb.fltwrt.com/mcp` | — |
| A browser | The 308 | — |

An upgrade with the installer writes a move a machine confirmed into
`/etc/fleetwright-sidecar.env` and deletes `coordinator.json`, so the env file
says where the machine is again. A move it did not confirm is left for the
sidecar to finish or undo.

### The runbook

CONTRACT-T §7, as built. Each step marked go-ahead is the owner's.

| # | Step | Undone by | Check |
|---|---|---|---|
| 0 | As an admin, read what the fleet has: machines and what they speak (`GET /api/hosts`), phones, members, MCP clients. Keep it off Cloudflare | — | the list is saved |
| 1 | Take `GET /api/tenant/export`, or You › Export a copy of this fleet, and keep it off Cloudflare | — | its rows match step 0 |
| 2 | Round B's addresses in place ([What the owner does](#what-the-owner-does-in-order), 5 to 11) | removing them | `bbb.fltwrt.com/api/me` answers an existing phone's credential; `fleet.thetech.network` is unchanged; `/.well-known/fleetwright-minter` is the same on both |
| 3 | Before T0, the new callbacks are registered (owner step 10), which `FLEETWRIGHT_AUTH_HOST` already needs; and register `https://auth.fltwrt.com/apple/notifications` on the App ID (Certificates, IDs & Profiles → Identifiers → network.thetech.fleetwright → Sign in with Apple → Server-to-Server Notification Endpoint), because the old address answers it 410 from R, and because Apple takes one endpoint for the App ID however many fleets there are: the auth host's tells every fleet (security.md, SEC-ID-9) | putting back the old endpoint, which every fleet's own address still answers for that fleet alone | one GitHub link and one Cloudflare link end to end from the new address; Apple's console names the new endpoint |
| 4 | **Go-ahead.** Set `FLEETWRIGHT_LEGACY_MOVED`, and `FLEETWRIGHT_LEGACY_RETIRES` if ninety days is wrong, and deploy. This is T0 | removing the line and deploying | the install line on either address names `bbb.fltwrt.com`; the old address sends `fleetwright-moved`; `GET /api/moving` says `moved: true` |
| 5 | **Go-ahead.** Before Move, any machine behind an egress allowlist, or in a lab whose edge router resolves only the old hostname, has `bbb.fltwrt.com` allowed: otherwise it cannot connect, and goes back as unreachable after ten minutes (and at R it loses the fleet). Then move the machine that matters least, with Move | `relocate --back`, or ten minutes unconnected | `fleetwright-sidecar relocate` on it says "This machine uses https://bbb.fltwrt.com, moved from https://fleet.thetech.network on <date>."; a session starts and stops from a phone |
| 6 | **Go-ahead.** The rest in batches; those below 28 by hand | the same | no machines under Still on the old address |
| 7 | Ship both apps; phones follow when they open. Re-add each MCP client | typing the old address | no phones or MCP clients on the list |
| 8 | Self-hosted relay senders are told, by a dated change to `relay-terms.md` | — | the old relay's list drains. The owner's to write; nothing in this round does it |
| 9 | The window runs to R. Look at the list weekly; the admins are notified from fourteen days before | — | — |
| 10 | **Go-ahead.** At R the old address answers 410 by itself. Thirty days later, remove the old hostname's DNS record and the coordinator's route on it | until then, a later `FLEETWRIGHT_LEGACY_RETIRES` (at most 180 days after T0) and a deploy | nothing on the list; the 410 is served |

### What the tests hold

| | What | Where |
|---|---|---|
| M1 | A move made for one fleet is refused by a machine pinned to another (`relocate_fleet`), and nothing is written or dialled | `test/relocation.test.js` |
| M2 | A machine moved to an address whose coordinator names another fleet goes back at once (`wrong_fleet`) | `test/relocation.test.js` |
| M3 | After T0 the old address sends a page to the new one and serves the API, a socket and `/api/me` with the header and `moved`; the new address carries neither | `worker/test/moving.test.js` in workerd; `test/moving.test.js` |
| M4 | After R the old address is 410 to everything, an upgrade included, and the new one is unaffected | `worker/test/moving.test.js`; `test/moving.test.js` |
| M5 | A phone seen at the old address since T0 is listed, one seen only at the new one is not, and a machine never seen is listed as not seen | `test/moving.test.js` |
| M6 | `relocate` moves a machine at 28 with the minter's move in place of the caller's, and is refused for a member, a machine below 28 and a fleet that has not moved | `test/moving.test.js` |
| M7 | Before T0 nothing changes: no header, no `moved`, no redirect; and a coordinator with one fleet is byte for byte as it was | `test/moving.test.js` |

The phones are held to the same signed move the minter makes by
`MoveVerifyTests.swift` and `MoveVerifyTest.kt`, which read
`test/fixtures/parity/relocate-move.json`, and to the same sentences by
`test/helpers/moving-words.js`.

## How each client finds its fleet

**By the address it was given, and nothing else.** The Worker reads the Host
of every request before any route, `/install`, `/docs`, `/privacy`,
`/openapi.json`, MCP and OAuth included, and hands the request to that fleet's
object with a header naming the fleet (`x-fleetwright-fleet`). It deletes any
copy of that header that arrived from outside, in both modes. The object
stores which fleet it is the first time it is told, and answers a request
naming another with a 500 reported to Sentry: a routing mistake is a loud
refusal, not a read of the wrong fleet.

**A host** is the address in `FLEETWRIGHT_COORDINATOR_URL` in
`/etc/fleetwright-sidecar.env`. It enrols with a pin minted in that fleet and
its key is known only to that fleet's object. From protocol 27 the
coordinator also tells it the fleet's id, in a config frame of its own sent
after the box's first report says 27 or above. The box **pins** the first id
it is told, in `fleet-id` in the sidecar's own state directory beside its key,
reports it in a health report sent at once, and checks every signature
against it. The sidecar never writes to `/etc`,
which its unit keeps read-only to it: the env file holds
`FLEETWRIGHT_REQUIRE_SIGNED` and `FLEETWRIGHT_ADMINS`, which exist so that
nothing reaching the sidecar can choose them. A coordinator that later names
another fleet is refused: the connection stays, signatures are still checked
against the pinned fleet, and health says `fleet_changed`. **Moving a box to
another fleet is therefore an operator's edit**: enrol it at the new fleet's
address with a pin from there, set `FLEETWRIGHT_FLEET_ID` to that fleet's id
in `/etc/fleetwright-sidecar.env` by hand, and restart the sidecar. That line
wins over `fleet-id`. Health's `fleet.pinnedIn` says where the pin is in a
word: `env`, `state`, or `memory` where `fleet-id` could not be written.
[`sidecar.md`](./sidecar.md#which-fleet-it-is-in) has the details. Behind a
coordinator in single mode no frame names a fleet and nothing is pinned.

**What a pinned box takes that was signed without the fleet** is the box's
own setting, `FLEETWRIGHT_FLEET_SIGNATURES` in that same file, never the
coordinator's. `transition`, the default, takes a signature made without the
fleet (v1) and a v1 grant that names the box, and refuses a v1 grant for
every box (`*`), which names no box and no fleet and so would hold at a box
of the same name in any fleet its maker is in. `required` takes only what
names the box's fleet. [`signed-intents.md`](./signed-intents.md#what-a-pinned-box-takes-without-its-fleet)
has the refusal and the steps to `required`.

**A phone** is the address it signed in at. It reads the fleet's id from
`GET /api/me` and keeps it in memory, by address, for ten minutes; nothing is
kept across launches, and a list of boxes read more than ten minutes ago is
no answer, so no intent is signed for the fleet on it. It signs the fleet's
id into an intent (v2) only when the id is known and the one box the intent
names says it speaks 27 or above; otherwise it signs exactly what it signed
before (v1). A grant to every box is made for the fleet when every box is
listed at 27 or above, and both ways while any box is older or the phone
does not know what they speak (no list yet, no answer, or a list older than
ten minutes): with the fleet for the boxes that check it, without for the
rest. Allow for a day, Allow for a week and Keep machines ready keep the one
with the fleet first, and the other after it only if there is room; a
refusal of the other leaves the first standing. A grant carried with a
request keeps its other form at `POST /api/delegations` ahead of the
request, because a request carries at most two grants. Either way the
coordinator keeps the two forms as one delegation: one of the eight a
person keeps, one row under You › Delegations, and revoked whole from either
([`signed-intents.md`](./signed-intents.md#delegations), "One grant made both
ways").
A tree's grant is made one way, and a child under one made without the
fleet is placed on no box pinned to a fleet
([`signed-intents.md`](./signed-intents.md#the-fleet-in-the-signature-from-protocol-27)).
Admins see who may sign in and the fleet's name under People; a change is
offered only where the fleet keeps them itself, and a coordinator in single
mode is shown as naming the two settings where it is deployed.

**An MCP client** is the URL it was added with, `https://<address>/mcp`. The
discovery documents and the sign-in page come from that fleet, and the access
token it is issued is a device credential of that fleet: presented at another
fleet's address it is a 401.

**A browser** at `/me` is the fleet whose address it opened. The signing page
asks `/me` for `GET /api/me` and signs with the fleet's id only for a box that
has said it speaks 27, saying so beside the signature.

**A runner** started by a fleet at protocol 27 puts the fleet's id in the
binding its GitHub job token's audience is made from, so the minter knows
which fleet's owners to check without taking the coordinator's word for it.

### Sign-in through one address

GitHub, Cloudflare and Google each take a short list of callbacks or origins,
and Google no wildcard, so a deployment with a fleet per address cannot
register every fleet's. With `FLEETWRIGHT_AUTH_HOST` set (ours is, from step 11),
every flow's redirect is `auth.fltwrt.com`'s. The coordinator answers that
address itself, under the wildcard every fleet's address has, and reaches no
fleet's object there; if the relay's Worker is ever deployed, its more
specific `auth.fltwrt.com/*` route takes the address over and serves the same
code, less the directory check below. The state carries the fleet in front: `<slug>.<nonce>`
for a box's sign-in, `d.<slug>.<nonce>` for a phone's, `s.<slug>.<nonce>` for
the signing page's. The auth host sends the person on to that fleet's own
callback, only for a fleet the directory holds and is active, and only at
the canonical origin on that fleet's own row: `https://<slug>.fltwrt.com`,
or for the legacy fleet `https://fleet.thetech.network`, where its people's
browser credentials are, until it moves, and from `FLEETWRIGHT_LEGACY_MOVED`
on its new address, `https://<slug>.fltwrt.com`: the old address does not
pass `/oauth/` paths on, so a callback sent there would finish away from the
credential a browser now holds, and on a 410 once it retired. Any other state is a 400 that names
no host. The auth host is `auth.<domain>` or nothing: a
`FLEETWRIGHT_AUTH_HOST` naming anything else is refused, logged, and every
fleet signs in at its own address. The fleet's object then checks the state is one it
minted, so a state from one fleet presented at another is an expired link.
Flows through the auth host need PKCE; a box keeps its paste route. Browser
sign-in on a fleet under `fltwrt.com` opens `/signin` on the auth host, the
one registered JavaScript origin, which hands the ID token back only to a
window on that fleet's own address. [`github-app.md`](./github-app.md) and
[`mcp.md`](./mcp.md) say what each provider has to list.

A sign-in in flight when the auth host is switched on or off still finishes.
One started before it was on comes back to the fleet's own callback, as it
was authorized. A phone's or the signing page's started through it before it
was off also comes back to the fleet's own callback, with no route there to
read the state by; the marker in front (`d.`, `s.`) is read either way, so it
is still that phone's or that page's, and each checks it against the state it
made.

## What keeps two fleets apart

Each of these is held by a test that fails if the fleet is dropped from the
key; the numbers are CONTRACT-T's isolation tests.

| | Held by |
|---|---|
| A host enrolled in one fleet is not in another's list (1); a device credential, a host key or an MCP token from one fleet is refused at another (2, 3, 10) | `worker/test/tenants.test.js`, in workerd |
| An address that names no fleet answers nothing, the same way every time (4) | `test/tenants.test.js`, `worker/test/tenants.test.js` |
| An object told it is a different fleet refuses (5); an inbound fleet header is deleted | `worker/test/tenants.test.js` |
| Every `/api/*`, `/mcp`, `/oauth/*`, `/host/*`, `/install` and `/prereq` answer is `no-store`, because Workers' cache key does not include the host (11) | `worker/test/tenants.test.js` |
| An invitation names its own fleet and address (13) | `test/tenants.test.js` |
| Who may sign in is each fleet's own list, and another fleet's admits nobody | `test/tenant-settings.test.js` |
| Sign-ins, MCP sign-ins, registrations and decisions are limited per fleet | `test/limit-keys.test.js` |
| The decision model's daily budget is per fleet, under a ceiling for all of them together | `test/tenant-settings.test.js` |
| An OAuth state minted in one fleet does not finish in another (8) | `test/auth-host.test.js` |
| A runner bound to one fleet is not minted into another fleet's owners (7) | `test/minter-fleets.test.js` |
| A signature made for box `pi` in one fleet does not hold at a `pi` in another (12) | `test/intent-signing-fleet.test.js`, `test/host-fleet.test.js` |
| The old admin token, still set on the Worker, opens nothing (9, in part) | `test/no-admin-token.test.js` |
| One fleet that uses up its notifications for the hour leaves another's untouched (6) | `test/tenant-settings.test.js` |
| The operator reads nothing in a fleet with operator access off, reads at Look and stops nothing, and nothing once the grant has ended; an old operator token opens nothing, at a fleet's address or on the ops host (9) | `test/operator-access.test.js` |
| A suspended fleet answers 503 to its people, its machines and its MCP clients while another answers; a deleted one is never made again from its old header | `test/lifecycle.test.js`, `worker/test/tenants.test.js` |
| An organization is added only with a GitHub sign-in made for the add, by an owner of it, where the App is installed | `test/mint-owners.test.js` |

## Where it stops

**This is enforced by the coordinator, not by cryptography.** The operator
deploys the coordinator and the minter and holds the Cloudflare account, so
the operator can deploy code that ignores everything above, or lists keys of
its choosing from the minter, which is the trust root of signed intents. What
a tenant gets is a separate store, an operator with no route into it, and
boxes that check what a person signed. No document may claim more.

What would make it stronger, none of it built:

1. **Keys pinned on the box out of band**, extending pinned admins from an
   address to the admin's key fingerprint, which takes the minter out of the
   trust path for those verbs.
2. **Session output sealed to the phones' keys**, as notifications already
   are, so the coordinator relays ciphertext.
3. **Deploy transparency**: deploys only from tagged commits through CI, each
   Worker version published against its commit, and the running version shown
   in the apps.
4. **A minter key per tenant**, so a minter bug cannot sign one tenant's list
   with another's key. It does not stop the operator.
5. **Self-hosting**, which remains the answer for anybody who will not trust
   the operator.

**Zero knowledge for hosted fleets** goes further than items 1, 2 and 4:
what a hosted fleet's people and sessions write sealed on their phones and
machines, keys vouched for by the fleet's own admins instead of the minter,
and the operator left with routing metadata. It is designed in
[`zero-knowledge.md`](./zero-knowledge.md), which the owner adopted on 20
December 2026. It is not built, and until it ships no second fleet is made.

**Shared between fleets, by design or not yet split:**

- **Each fleet has its own organization tree.** The minter keeps who
  administers a fleet's organization, and who manages whose sign-ins, under
  that fleet's id (`org:<fleet>:admins`, `orgm:<fleet>:…`, `orgl:<fleet>:…`);
  Eli's fleet keeps the rows it always had, under no id. Both phones and the
  signing page say inside every vault request they seal which fleet it was
  made in, and the minter takes a change to a fleet of its own's tree only
  from a request that says so: one that names no fleet is refused
  `fleet_unsealed`, and one naming another fleet `wrong_fleet`. Eli's fleet
  still takes requests that name none, which is every phone from before. A
  machine's own vault requests name the fleet it pinned, from protocol 29.
- **A fleet mints into the organizations its own admins add**
  ([GitHub organizations](#github-organizations)); Eli's is still
  `FLEETWRIGHT_GITHUB_MINT_OWNERS`.
- **A box that mints cannot tell which fleet a runner was told.** A runner
  at protocol 27 binds its fleet's id into its job token's audience, and a
  box that holds the GitHub App key checks that binding against the fleet it
  is pinned to. It also takes a job token bound to no fleet, as every runner
  from before 27 sends, because it cannot tell whether its own fleet is the
  legacy one or whether the runner was ever told a fleet. A runner of another
  fleet that sends no binding is therefore not refused for that. What still
  holds: the box mints only for the GitHub account that started the job, only
  where the connection that person has on the box can read the repository,
  and only within the box's own owner list. A known gap.
- **A person's vault is theirs, not a fleet's.** It follows the person, and a
  box is given anything from it only after that person approved that box's
  key, so being in two fleets lets neither fleet's boxes see the other's.
- **Invitations come from one address.** `FLEETWRIGHT_INVITE_FROM` is the
  deployment's, ours `invites@fltwrt.com`; each invitation names its own
  fleet and address.
- **Delivery is the deployment's.** Every fleet's notifications go through one
  binding sender at push-apn-relay, counted per fleet by `scope`: 600
  notifications and 1,200 Live Activity updates an hour each, the caps any
  scope has, and 6,000 and 12,000 an hour for each of the central
  coordinator's fleets with the relay's change in #2006.
- **Cloudflare's allowances are shared**: the Workers plan, Durable Object
  requests and the Workers AI daily allowance are per account, which is why
  the decision model's budgets sum to one ceiling. It is asked only after a
  fleet's own limits have taken a call, so a fleet over its own never spends
  the others' ([`decide.md`](./decide.md#the-coordinators-walls-in-order)).
- **Every deploy evicts every fleet's object**, one per fleet now, as it
  always evicted the one.

## The operator

Whoever deploys the Workers and holds the Cloudflare account. Inside a fleet,
admin is still the ceiling and there is no super-admin
([`security.md`](./security.md) §1 has the row). Everything here is on
`ops.fltwrt.com` only, in tenant mode only, and reachable once that name has
DNS. None of it is in `openapi.json`, whose every route is run against a
fleet's address, and the same paths at a fleet's address are not found.

### Signing in

The operator's page is `https://ops.fltwrt.com/`. Signing in there with
Google is one ID token, verified as a fleet's sign-in is, for an address on
`FLEETWRIGHT_OPERATORS`, and it buys a session of thirty minutes: a cookie,
`fw_ops`, `HttpOnly; Secure; SameSite=Strict`, for that host alone, whose
hash the directory keeps (Eli's decision 1). The token is spent as any
sign-in's is: a second presentation is a 401, `token_reused`. The list is
read again on every request, so an address taken off it is refused at its
next click; **Sign out** ends the session at once, from the page or from a
command line, which sends no `Origin`. Any other request that changes
something and comes from another origin, or names none, is refused. No other route takes an
ID token, and none takes a token of any other kind.

| | |
|---|---|
| `GET /` | the page: every fleet, its standing, and what can be done to it |
| `POST /ops/session`, `GET /ops/session`, `POST /ops/logout` | the session |
| `GET /ops/tenants` | each fleet's slug, status, when it was made and last asked anything, how many machines and phones it has, whether operator access is on and until when, a scheduled deletion and who confirmed it, whether an admin asked for one, its GitHub organizations, and for a deleted fleet what the minter still holds (`minterOwed`): how often it refused and when it is asked again while it holds the fleet's GitHub access, `false` once the fleet's tombstone said the minter forgot it, and `null` while the tombstone has said nothing, which the page shows as not confirmed yet, never as removed. Read from the directory, and it opens no fleet that is not deleted: a deleted one the list has heard nothing from, up to eight a listing, is asked once to say, since the front door answers a deleted fleet's address itself and nothing else would reach it |
| `POST /ops/tenants` | makes a fleet, `{ slug, firstAdmin }` |
| `POST /ops/tenants/<slug>/suspend`, `POST /ops/tenants/<slug>/unsuspend` | below |
| `POST /ops/tenants/<slug>/delete`, `DELETE /ops/tenants/<slug>/delete` | schedules a deletion, and cancels it |
| `POST /ops/tenants/<slug>/recovery-admin` | below |
| `GET`, `POST`, `DELETE /ops/tenants/<slug>/api/…` | into a fleet, only while it has [operator access](#operator-access) on, and only along its table |

Each writes a row to that fleet's own record of what the operator did,
which its admins read in the app, and all of them together, into a fleet
and on it, are held to 120 a minute for that fleet. Reads and refusals are
`opaudit:` rows, the same one within a minute counted on one row, and go
past 5,000 rows or 400 days. A change the operator made that took effect,
judged by what the answer's body says and not only its status, is an
`opauditk:` row, kept for 400 days, with the verb and the machine that acted
for an intent, the same change within a minute counted on one row. None goes
before it is 30 days old: with 2,000 younger, the operator's next change is
refused 429, "This fleet's record of operator changes is full of changes
made in the last thirty days, so it takes no more until the oldest is
thirty days old." A grant, a
revoke and an expiry are `opauditg:` rows, under a cap of 1,000 of their
own that nothing the operator does adds to, so no run of operator actions
pushes out the row that says who let the operator in.

**A recovery admin is for a fleet that has lost its admins.** For a fleet that
has never had one, the fleet refuses with a 409, `never_had_admin`: "This
fleet has never had an admin: it is waiting for the first admin it was made
with to sign in. A recovery admin is for a fleet that has lost its admins."
Otherwise the person named may sign in beside the fleet's founder, never in
the founder's place. Their first verified sign-in makes them admin, recorded
as `admin.recovered`; the name is then cleared, and their address goes onto
the fleet's own allowlist, where its admins can see it and take it off. Naming
somebody who is already an admin changes nothing and says so. A fleet asks
for one however it reaches the operator; what it has afterwards is the row
in its record and the notice to its admins.

### Making, suspending and deleting a fleet

**Making one** names its slug and its first admin. The directory takes the
row, the fleet's object is made that fleet, and the first admin is sent an
invitation naming the fleet's own address, `https://<slug>.fltwrt.com`, with
"You are this fleet’s first admin." The minter is told the fleet exists, with
no organizations, so the people in it are told when their Claude sign-ins end
like anybody else's. **Asking again** for the same name and the same first
admin finishes a fleet whose making left a step undone, and does nothing
twice: the invitation is not sent again once it went, and the minter is not
told twice, nor asked to empty a list of organizations the fleet already
has. The same name and first admin of a fleet that is suspended is told so,
409 `suspended`, and is finished once the suspension is lifted. Anybody else
naming the slug is told it is taken. Eli's fleet is the only one with the decision model and
the router (`FLEETWRIGHT_DECIDE` is the deployment's); a fleet made here runs
without them.

**Suspending one** stops it and keeps everything. Every request at its
address, its machines' and its MCP clients' too, is answered 503 with
`retry-after: 3600` and "This fleet is suspended.", and its machines are hung
up on with 1013; they keep dialling, and come back when the suspension is
lifted. Its admins are told both times.

**Deleting one is seven days' notice** (Eli's decision 3). The operator
schedules it, whether or not the fleet asked. From then every admin is pushed
each day, "This fleet will be deleted on Thu 14 Jan 2027 at 00:00 UTC. Cancel
it, or agree to it, under You.", with the time in UTC because one push reaches
every zone, and the fleet keeps working. The phones show the same moment in
their own time, at the top of You, with what goes and where Export is. Any
admin cancels it, any time, and the other admins are told; the phones ask
first, saying that the operator would have to schedule it again for another
seven days. An admin's **Agree to the deletion** records that they agree and
changes nothing else: the date never moves, earlier or later. A suspended
fleet still shows its deletion to its admins and still takes a cancel. An
admin may also ask for a deletion from the same place, which the operator's
list shows; asking does not schedule anything.

On the day the fleet marks itself **purging**, and from then a cancel, an
admin's or the operator's, is refused 409, "This fleet is being deleted now,
so the deletion can no longer be cancelled." It asks the minter to forget its
organization tree and owners first, and the minter answers with its signed
word that it was asked to forget the fleet (`src/fleet/protocol/forget-fleet.js`):
not an independent record that the fleet was deleted, but the word of the one
party every machine already trusts, given only to a purge that can no longer be
cancelled. It sends `forgetfleet` with that word to every machine that is
connected at that moment and speaks protocol 29 or above; a machine that is
offline then, or older, is not told, and finds out by being refused. It
writes one row saying it was deleted, and what it still owes: then deletes
everything else it stored, and nothing a machine says on its way out is
written back. The directory is told the fleet is deleted. Each of the three,
the emptying, the minter and the directory, is written down in that row when
it is done, and an alarm finishes whichever is not, so an object that stops
in the middle finishes when it wakes.

**A minter that did not answer at the purge** is asked again from the alarm
until it confirms, and its list and tree are then forgotten: after a minute,
then two, four and so on up to six hours between tries, never given up on.
Until it confirms, the operator's list shows the deleted fleet asking for a
look, "Deleted, GitHub access not yet removed", with how often the minter
refused and when it is asked next. Its farewell is
not carried to any machine afterwards: every socket closed at the purge, and a
deleted fleet answers no machine's dial. So a machine that guards itself
(below) and was not told at the purge keeps its pin, and goes on dialling an
address that answers 410, until somebody enrols it in another fleet.
From then its address answers **410**, "This fleet was deleted.", for good:
the Worker answers it from the directory's row, not only within the minute a
Worker holds a row.

**What is left after a deletion**: the directory's row (the slug, the first
admin's address and the last standing it reported), so the name is never
given to another fleet; the one row in the fleet's object that says it was
deleted; and each person's own vault in the minter, which is theirs and not
the fleet's. The fleet's list of machines, its people, settings, events,
tasks, records and its organization list are gone. The machines themselves,
their sessions and their files are not touched.

**A machine told `forgetfleet`** for the fleet it pinned writes `left.json`
beside its keys, hangs up, and from then dials no more than once a day,
restarts included. A machine that pins its admins, enforces signatures or
keeps its minter's key takes it only with the minter's signed word, checked
with the key it pinned, and otherwise answers "This machine takes its fleet
being deleted only on the word of the minter it pinned, and this came without
it, so it carries on." One of those that keeps no key of the minter's, after
asking for it as it does to check a signature, answers "This machine takes
its fleet being deleted only on the word of its minter, and it holds no key of
the minter’s to check that word with, so it carries on." A machine that guards
none of those takes the verb as it takes any other, and a word beside it is
not checked. A configuration from its own fleet in the half second before it
hangs up keeps it, and it does not hang up. Told it for any other fleet, it answers "This machine is
in another fleet than the one that was deleted, so it carries on." Its sessions
and files are left alone. Its health, its log and `fleetwright-sidecar status`
say "This machine's fleet was deleted on 2027-01-14. To join another, set
FLEETWRIGHT_COORDINATOR_URL in its env file to that fleet's address and run
fleetwright-sidecar enrol with a pin from it." Enrolling at another address
than the one it uses, which for a moved machine is the address it was moved
to, or after a deletion, forgets the fleet it pinned and any move, and says to
start the running sidecar again, which still holds the old fleet; a
`FLEETWRIGHT_FLEET_ID` line in the env file is the owner's, and the command
says to delete it. If its own fleet ever names itself to it again, it was not
deleted after all: the note goes and the machine dials as usual.

**Eli's fleet is not deleted from here**: "This is the fleet the coordinator
was made for, and it is not deleted from here." It can be suspended like any
other, and its deletion section in the app does not appear.

### Operator access

**Off by default.** While it is off, the operator's routes into a fleet answer
403, `operator_access_off`, "This fleet has not turned operator access on.",
and the attempt is written to the fleet's record.

An admin turns it on from the app, under You › Operator access: a level, Look
or Look and fix, for 1 hour, 24 hours or 7 days, never until further notice.
The phone signs the grant, `{ v, fleet, level, from, until, by, nonce }` under
`agent-fleet/v1/operator-grant` (`src/fleet/protocol/operator-grant.js`), with
its own device key. The fleet takes it only if it names this fleet and this
admin, starts within five minutes of now, and lasts one of the three lengths,
and only if the signature holds under the key sent with it and that key is one
the admin listed from their own devices, which the minter says (a key made on
the spot signs as well as any, and an admin's session alone lets nobody in:
400 `not_listed`, "This phone’s key is not listed, so operator access stays
off. Under You › GitHub, tap List this phone’s key: this phone says there
whether its key is listed and, if not, why. Once it is, turn operator access
on again. An app without that button lists its key the next time it sends one
of your machines a command while signed in to GitHub.",
because a phone lists its key when it signs in to GitHub, before it signs a
grant, and from that button, and an older app only on its way to a machine;
and a minter from before that check, 503 `minter_old`,
"This fleet’s minter is too old to check a phone’s key, so operator access
stays off until the minter is updated."). Each grant is taken once, and one sent
again after it was turned off turns nothing on. It keeps the signature as
evidence of who allowed it, and the grant is nothing before its `from`: one
whose `from` is still ahead, a phone's clock running a few minutes fast, is
answered `on: false` with its `from`, and the admins are told it is on from
that minute. A new grant replaces the old one, and
**Turn off now** ends it. The end is compared with the clock on every request
the operator makes, inside the fleet's own object, so the end is the end; the
alarm only writes it down and tells the admins. The phones say:

| What the fleet answered | The phone shows |
|---|---|
| off | "Off. The operator cannot see or change this fleet." and, for an admin, **Turn on…** |
| on | "On: Look, until Thu 14 Jan 18:00, turned on by eli@example.com." and, for an admin, **Turn off now** |
| nothing it could read: a failure, a timeout, an older coordinator | "Whether operator access is on is unknown." and **Try again**, never Off |
| a fleet with no operator: Eli's in single mode, every fork, and an older self-hosted coordinator that answers 404 where /api/me names no fleet | nothing |

| Level | The operator may | Routes (`OPERATOR_ROUTES`, `src/fleet/coordinator/operator.js`) |
|---|---|---|
| **Look** | see the fleet's machines and their health, the sessions on them and their states, its events, people, budgets and tasks, whether approvals wait, and this record, each by its own list of what may be shown (`operator.js`) | `GET /api/hosts`, `GET /api/hosts/enrolled`, `GET /api/events`, `GET /api/members`, `GET /api/budgets`, `GET /api/approvals`, `GET /api/tasks`, `GET /api/operator/audit` |
| **Look and fix** | everything Look shows, and stop a session; check, update, upgrade or reboot a machine; remove a machine; cancel a pin; send an invitation again | `POST /api/intent` for `stop`, `updates`, `update`, `upgrade` and `reboot`; `DELETE /api/hosts/{hostId}`; `GET /api/enroll`, `DELETE /api/enroll/{id}`; `GET /api/invites`, and `POST /api/invites` to send one again |

**Never, at either level**: what any session says or holds (its log, its
screen, its files, a browse), anybody's sign-ins, a vault or its secrets,
starting or resuming a session, people or roles, settings, an export, or
operator access itself. What the operator is shown of a session is its name,
state, machine and times, never its prompt or its output. A route outside the
table is refused "Operator access never reaches that."; a Look and fix route
at Look, "That needs Look and fix, and this fleet allowed Look."
`test/operator-access.test.js` holds every entry to a real route in
`openapi.json`, and none of those to it.

**The operator's requests are its own**, made as `operator:<address>`, an
admin of the fleet for the routes above and nothing else, never as nobody.
A machine that pins its own admins refuses the operator's `update`,
`upgrade` and `reboot`, which change the whole machine, and still takes its
`stop` and `updates`. Only a machine set to `FLEETWRIGHT_REQUIRE_SIGNED=all`
takes nothing it did not see a person sign, and refuses all of them.

**What Look shows of an event** is what happened, where and by whom: never
its text, which quotes what a session asked, nor its link. The recycle bin
on a machine shows names and times, never titles. **Of a task**, whose it
is, its state, where it ran and how it ended: never its title, its brief, what
a session reported as its result, or a note on a handoff. **Of a member**,
who it is and where it sits: never an agent's instructions or description.
**Of an approval**, who asked, for whom, why it waits and how it ended: never
what the session was to be told. **Of an invitation**, at Look and fix, to
whom and by whom: never the admin's note to the person. The operator is
answered at most 120 requests a minute per fleet, refused ones included,
and then 429.

**Every grant, revoke and expiry, and every operator request, is a row** in
the fleet's record: when, which operator, at which level, the route, what it
was about and how it ended. Grants, revokes, expiries and every change that
took effect are kept 400 days whatever else is written, up to the last 2,000;
reads, refusals and refused changes are kept 400 days or the last 5,000, and
the same read or refusal again within a minute is one row with a count. A
request for a path no route names is written as `unknown`, so a flood of
made-up paths is one row. Reading, or asking for what is refused, cannot push
a grant out of the record.
Admins read it under You › What the operator did; the operator reads it only
at Look. The admins' phones are told on a grant, on the first request under
it, on a revoke, and when it ends.

**This is enforced by the coordinator, not by cryptography.** The operator
deploys the coordinator and the minter and holds the Cloudflare account, so
the operator can deploy code that ignores the grant, edits the audit, or lists
keys of its choosing from the minter (the trust root of signed intents,
`docs/signed-intents.md:27-68`). What the tenant gets is: off by default, a
visible and expiring grant, and a record written by the same code that
enforces it. No document may say more.

**So what a fleet can do about it is on its machines.** Pin your own admins
([pinned admins](./signed-intents.md#pinned-admins)) and set
`FLEETWRIGHT_REQUIRE_SIGNED=all`: a machine then does what a person's own
phone signed, and nothing the coordinator says on its own, the operator's
requests included. Both phones say the same under the switch: "The operator
runs this coordinator and could change the code that keeps this promise.
Machines that pin their own admins and set FLEETWRIGHT_REQUIRE_SIGNED=all take
nothing from the operator either way."

### GitHub organizations

**Which organizations a fleet's runners may be given GitHub App tokens for is
set by that fleet's own admins** (Eli's decision 4), under You › GitHub
organizations. Adding one asks GitHub for a sign-in made for that add alone,
and **the proof goes to the minter, sealed**, never to the coordinator in the
clear (`src/fleet/minter/org-proof.js`): the phone opens GitHub's page with the
App's client id, seals the code, its PKCE verifier, the redirect, the
organization, this fleet's id and the time to the minter's key under
`fleetwright-org-proof/v1`, and the fleet relays the blob it cannot open. The
minter opens it, checks it was made for the fleet that sent it and within ten
minutes, exchanges the code with the App's client secret, checks with that
token that the account is an active admin of the organization and that the
App is installed on it, revokes the token, and writes the organization to the
fleet's list itself, answering only the organization and the GitHub login.
Nothing of the sign-in is kept, and a sign-in made earlier proves nothing. The
coordinator's own route for adding one without a proof is refused for a fleet
of its own, `unproven`. An organization may belong to several fleets, each
proven on its own. Any admin removes one. Each add, refusal and removal is in
the fleet's events. A refusal says why: "Your GitHub account is not an owner
of acme, so this fleet cannot mint for it.", "Fleetwright's GitHub App is not
installed on acme." (asked first, through every page of the App's
installations the person can see, since GitHub answers the membership
question 403 on an organization without the App), "Sign in with GitHub again
to add an organization.", or, with the App installed,
when GitHub answers 403 because the App has no Members permission on the
organization yet, "GitHub would not say whether you are an owner of acme.
Fleetwright's GitHub App may not have the Members permission there yet: an
owner of acme accepts it on GitHub, under the organization's installed
apps."

Eli's fleet's list is still `FLEETWRIGHT_GITHUB_MINT_OWNERS`, and a change to
it from the app is refused. The operator's list shows each fleet's
organizations and cannot change them.

The check needs the App's client secret on the minter
(`FLEETWRIGHT_GITHUB_CLIENT_SECRET`, which CI syncs, as it already does for
phones' GitHub sign-ins) and the App's organization permission Members, read.
Without the secret a fleet is told "This minter has no GitHub App configured,
so it cannot check who owns an organization."

## The admin token, which is gone

There is no deployment admin token and no per-fleet one. A fresh
deployment's first admin is the address in `FLEETWRIGHT_FIRST_ADMIN`; a new
fleet's is the person named when it is made. On a fleet that has had an admin,
`FLEETWRIGHT_FIRST_ADMIN` recovers one, once. What is lost, plainly: there is
no way into a fleet when sign-in itself is broken. Device credentials already
issued, hosts, sessions and MCP clients keep working; new sign-ins stop. The
fix is the configuration, by whoever can deploy.
[`coordinator-deploy.md`](./coordinator-deploy.md#the-admin-token-is-gone) has
the note for self-hosters.

## What the owner does, in order

Nothing on this list is done by an agent or by CI, except where it says CI
does it. Each step that touches production is a go-ahead of its own.

| # | Step | State |
|---|---|---|
| 1 | Before the release that removed the admin token: sign in to `fleet.thetech.network` on a phone as an admin | before that deploy |
| 2 | After the deploy carrying the directory (B3) and before the one that switches modes (B5): take `GET /api/tenant/export` of Eli's fleet with an admin's credential, and keep it somewhere other than Cloudflare | |
| 3 | Approve the deploy that switches the legacy host to tenant mode. Then check `GET /api/me` and `GET /api/hosts` on a phone, a host still connected, and a session started | go-ahead |
| 4 | After the release: delete the old admin token's secret from the coordinator Worker and from the repository's Actions secrets | go-ahead |
| 5 | Put `fltwrt.com` on Cloudflare, full setup, in the same account, nameservers at the registrar. The deploy adds no route until Cloudflare says the zone is **active** | |
| 6 | DNS on `fltwrt.com`: a proxied `AAAA` record for `*` pointing at `100::`, which the tenant route answers on. CI's token cannot make DNS records | **done 10 December 2026** |
| 7 | **Before the deploy that follows**: in Sentry, on the project both apps report to, Settings › Security & Privacy › **Prevent Storing of IP Addresses**, on: the privacy page this step puts live says it is, and the apps cannot enforce it themselves. Check that nothing you keep is on the bare `fltwrt.com`, no DNS record and no Worker. Then widen the repository's `CLOUDFLARE_API_TOKEN` to zone `fltwrt.com`: **Zone › Workers Routes › Edit** and **Zone › Zone › Read**, both scoped to `fltwrt.com`, beside the account's **Workers Scripts › Edit** it already holds. That is what `wrangler deploy` needs to add, change or remove a route or a Custom Domain on a zone (Cloudflare's "Routes and Custom Domains", developers.cloudflare.com/workers/authorization/workers/, which names the permission Workers Routes Write); a Custom Domain's DNS record and certificate are made by Cloudflare itself and need no DNS permission on the token. The next deploy adds `*.fltwrt.com/*` and `ops.fltwrt.com/*` for the coordinator, the minter's key path on every fleet's address, `demo.fltwrt.com/*`, and `auth.fltwrt.com/*` when the relay's Worker deploys; without it the coordinator's wildcard answers `auth.fltwrt.com`, as the auth host, Apple's notification address included. The bare `fltwrt.com`, for the product page and `https://fltwrt.com/privacy`, is added only when the repository variable `FLEETWRIGHT_APEX_DEMO=1` is set: as a Custom Domain on the demo Worker, which **takes the name over**, replacing any DNS record or Worker already on it without asking. It answers `/`, `/docs` and `/privacy` there and nothing else. `www` is not routed | go-ahead for the apex |
| 8 | Optionally, the repository variable `FLEETWRIGHT_SIGNING_HOST=sign.fltwrt.com`: the minter gets it as a Custom Domain, with a `sign.fltwrt.com/*` route beside it so the wildcard cannot take it, once the zone is active | |
| 9 | `npx wrangler secret put FLEETWRIGHT_OPERATORS` on the coordinator, your own address. CI does not sync it | |
| 10 | The GitHub App's callback URLs gain `https://auth.fltwrt.com/oauth/github/callback` and `https://auth.fltwrt.com/relay/v1/github/callback`; the Cloudflare OAuth client gains `https://auth.fltwrt.com/oauth/cloudflare/callback`; the Google web client gains the JavaScript origin `https://auth.fltwrt.com`. There is no Apple Services ID, since web Sign in with Apple is not on, so nothing changes at Apple for sign-in; and register `https://auth.fltwrt.com/apple/notifications` on the App ID (Certificates, IDs & Profiles → Identifiers → network.thetech.fleetwright → Sign in with Apple → Server-to-Server Notification Endpoint), which the coordinator answers there from its next deploy whether or not step 11 is done (security.md, SEC-ID-9). Keep every old entry | the callbacks and origins **done 13 December 2026**, with `https://ops.fltwrt.com` as a Google origin too; the Apple notification endpoint is still to register |
| 11 | Set `FLEETWRIGHT_AUTH_HOST = "auth.fltwrt.com"` in `worker/wrangler.production.toml` and deploy | go-ahead; set in the config, live from the deploy that carries it. Rolled back by deleting the line and deploying |
| 12 | Ship both apps (TestFlight and the App Store, Play) with the Round B changes | |
| 13 | When the fleet is to move to `bbb.fltwrt.com`: the runbook in [Moving to fltwrt.com](#the-runbook), from its step 0 | go-ahead at steps 4, 5, 6 and 10 |
| 14 | Before Round D deploys: run `node scripts/minter-tenancy-check.mjs`, which only reads, and confirm the legacy fleet's pin and that no fleet of its own has organization rows yet | |
| 15 | Deploy the Workers carrying Round D before any machine updates to protocol 29: a machine at 29 names its fleet in its vault requests, which a minter from before refuses, and the machine keeps what it holds and asks again until the minter is new | go-ahead |
| 16 | The Google web client gains the JavaScript origin `https://ops.fltwrt.com`, so the operator's page can sign in | |
| 17 | For a fleet's admins to add GitHub organizations: the GitHub App's organization permission Members, read, which each organization's owner then accepts. **Until an organization's owner accepts it, GitHub answers 403 for that organization, and its owners are told GitHub would not say, not that they are not owners.** The App's client secret is already the minter's, synced by CI from the Actions secret `FLEETWRIGHT_GITHUB_CLIENT_SECRET`; a minter without it answers every add 503 | |
| 18 | Check that Sentry's **Prevent Storing of IP Addresses** is still on (step 7); the address a report arrives from is Sentry's to keep or not, and the privacy page says it is not kept. Then ship both apps with the Round D changes. The App Store release (`tools/appstore-release.mjs`) writes the privacy URL `https://fltwrt.com/privacy` only once that address itself answers 200 with the privacy page's own heading, which step 7 makes it do, and until then leaves the App Store's privacy URL as it is, none if none was set, and says so in its log; Play's privacy URL is set by hand in Play Console, under App content, once it answers. Check the App Store's App Privacy answers and Play's Data safety against the page, which names Sentry and GitHub | |
| 19 | Make a second fleet from `https://ops.fltwrt.com/`, naming its first admin | go-ahead |

`FLEETWRIGHT_GITHUB_MINT_OWNERS` needs nothing: it stays Eli's fleet's owner
list. `FLEETWRIGHT_INVITE_FROM` is `invites@fltwrt.com`, now that Cloudflare
Email Sending is set up for `fltwrt.com`; it was
`invites@fleet.thetech.network`, and invitations come from the new address
from the deploy that carries it.
