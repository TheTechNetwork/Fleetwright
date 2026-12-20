# The host sidecar

What runs on a fleet host. It dials the coordinator, validates every intent that
arrives against the verb allowlist, and drives **fleetwright** through its loopback
HTTP API.

```
coordinator ──ws──▶ sidecar ──http──▶ 127.0.0.1:8790 (fleetwright) ──▶ tmux ──▶ claude
                      │
                      └── validates · translates · repairs
```

fleetwright carries no fleet code and is not aware of any of this. From its side
the sidecar is one more HTTP client holding its token — the same interface its
own CLI uses.

## Why out-of-process, now that it is all one project

The alternative was `src/adapters/fleet.js` inside the session manager, which §6
of `design.md` proposes and which is a genuinely clean fit for its adapter seam.
Bringing both into one project removes the original argument for the sidecar —
no PR has to land for either approach now — but the one that remains is the one
that matters:

**The session manager is one process and the fleet another.** It began as
upstream code meant to go back to agent-hub, and that is no longer the plan —
Fleetwright is a spin-off ([`lineage.md`](./lineage.md)) — but the boundary
stays: the sidecar restarts without disturbing a session, and a box that is not
in a fleet runs the session manager alone.

Two smaller things it buys: the sidecar restarts without disturbing sessions
(fleetwright's own shutdown deliberately leaves tmux alone, and this preserves
that), and a host can run a session manager other than the one in this tree.

The cost is one round trip of latency per action on loopback, which is nothing
next to the ~20s a session start spends waiting for Remote Control anyway.

## What it enforces

**The coordinator sends intents, never commands.** A fixed verb set, an
idempotency key on every mutating one, no way to express a path or a login. The
full contract is in [`intents.md`](./intents.md).

Running out-of-process *sharpens* that rather than softening it, and this is the
single most important thing to understand about the sidecar:

> `POST /api/command` will run **any** command line it is handed, `/login`
> included, and the sidecar is the only thing holding fleetwright's token.

So the verb allowlist here is not defence in depth — it is the defence. That is
why `toCommandLine()` assembles the line from literals in its own source plus
values already charset-checked, and why nothing from the wire is ever
concatenated into it.

## The three things fleetwright's API imposes

Each shows up as a deliberate compromise, and each is worth knowing before
reading the code.

### 1. `createdBy` used to be unattributable — fixed, and worth keeping the shape of

fleetwright used to hardcode `actor: 'web'` for every HTTP caller, so a session
the fleet started was recorded as started by "web", not by the person who
asked. It accepts a claimed actor now — charset-validated, falling back to
`web` only when none is claimed (`src/adapters/http.js`) — and the sidecar
posts the verified `fleet:<email>`, which lands in `createdBy`
(`src/core/sessions.js`).

The honest caveat travels with it: the attribution is exactly as trustworthy
as the token that carried it — anything holding the sidecar's token can claim
any actor on the commands that token runs — so it is a label for honest
surfaces, not an audit trail.
Authorization still belongs in the coordinator, which is where §5 argues
per-session ownership lives (one chokepoint instead of N hosts).

### 2. `/api/peek` is fixed at 60 lines

`sessions.peek(name, 60)` is hardcoded; there is no `lines` parameter on the
wire. The protocol still accepts `lines` up to 500, and the sidecar trims
client-side — so `lines` can narrow what comes back and never widen it. Asking
for 500 gets 60. Trimming client-side rather than pretending the parameter
reached the hub keeps the limitation visible instead of silently ignored.

### 3. `/internal/session-start` is loopback-only and untokened — which is useful

It is deliberately not token-gated: the SessionStart hook runs as a child of a
`claude` process on the same box, and giving it the operator token would mean
writing that token into a world-readable hook script.

The **per-session hook socket** ([`hook-socket.md`](./hook-socket.md)) is the
sandboxed form of the same report, and fleetwright serves it itself: the socket
says which session a report came from, so the container posts `{uuid, cwd}` to
`/run/hub/hub.sock` and can name nothing. The sidecar is not in that path.

## What it fixes

The sidecar re-derives Remote Control URLs from the pane itself rather than
trusting the ones fleetwright recorded.

fleetwright's `extractRcUrl` matched the raw `capture-pane` output with no
de-wrapping — unlike its own login flow, which has `dewrapPane` for exactly this
failure. A pane is a fixed-width grid, and the RC URL is one long token.
Measured against the verbatim CLI 2.1.233 capture in `design.md` §10, and
confirmed on a real 70-column tmux pane:

| pane width | fleetwright recorded |
|---|---|
| 80 | correct — which is why this was never noticed |
| 100 | `https://claude.ai/code/session_016zf` — truncated, well-formed, and dead |
| 70 | **`null`** — the `https://` prefix straddles the break, so the session is reported online with no URL to reach it by |

**The session manager now carries the fix** (`src/core/pane.js` — see
[`lineage.md`](./lineage.md)), so all three widths are
correct at source. The sidecar's own
layer stays anyway, for two reasons:

- A host may be running a session manager older than this tree, and the repair
  costs a `peek` it would already be doing.
- It turns a silent failure into a loud one. With both layers in place
  `reconcileRcUrl()` should report `repaired: false` in normal operation, so a
  `truncated` or `missing` in the logs now means fleetwright's extraction has
  regressed — which is precisely the failure that went unnoticed the first time,
  because nothing was checking.

`src/fleet/host/pane.js` reuses `core/pane.js`'s de-wrapping rather than copying
it, and adds an explicit URL character class (de-wrapping can only ever join
*more* text onto the end, and in a TUI that is as likely to be a box border as a
path segment). `reconcileRcUrl()` then
prefers the live pane over the record and names which failure it repaired —
`missing`, `truncated` or `mismatch` — because the truncated one is the
dangerous one: it looks fine in a log.

Any reply carrying sessions gets running ones enriched, and single-session
replies hoist the URL to the top level, because §7 asks for flat JSON and one
round trip per action — the consumer is a Shortcut as often as it is an app.

## Validated against a real fleetwright — 2026-08-17

Not just against the stub. A real `fleetwright serve` on a scratch state dir, real
tmux, this box.

| | |
|---|---|
| `doctor` reports config, reachability, token, login state | ✅ |
| `health`, `list`, `peek` over the stdio transport | ✅ |
| `login` intent refused (`unknown_verb`), never reaches the hub | ✅ |
| A session named `--dangerous` refused (`bad_params`), never reaches the hub | ✅ |
| An `issuedAt` outside the freshness window refused (`stale`) | ✅ caught a real test invocation using `issuedAt: 0` |
| Hook socket → `/internal/session-start` → uuid recorded by a stock hub | ✅ `hook: demo → a1b2c3d4-…` in fleetwright's own log |
| A container posting a *different* session's name refused 403, never forwarded | ✅ |

The RC-URL repair was confirmed on real `capture-pane` output rather than a
fixture. A tmux session 70 columns wide showing the §10 banner wraps as:

```
/remote-control is active · Continue here, on your phone, or at https:
//claude.ai/code/session_016zfBs7LYmQwg7WqfD6dY3M
```

fleetwright's unguarded matcher returns `null` on that. The sidecar returns
`https://claude.ai/code/session_016zfBs7LYmQwg7WqfD6dY3M` with
`remoteControl: true`.

## Running it

```sh
export FLEETWRIGHT_COORDINATOR_URL=https://coord.example.workers.dev
export FLEETWRIGHT_HUB_URL=http://127.0.0.1:8790
export FLEETWRIGHT_HUB_TOKEN=…            # the sidecar's token the hub minted (<state dir>/sidecar-token)
export FLEETWRIGHT_LABELS=gpu,debian13

node bin/fleetwright-sidecar doctor       # check this box can drive its fleetwright
node bin/fleetwright-sidecar              # run
```

Every setting is in `src/fleet/host/config.js`. Seven are worth calling out:

- **`FLEETWRIGHT_COORDINATOR_URL` is required.** §5: the agent pins the origin
  it will talk to. A transport that will talk to whoever answers is the same
  shape of mistake as accepting command strings, so the sidecar refuses to start
  without one.
- **`FLEETWRIGHT_MAX_SKEW_MS` must stay below the replay cache TTL** (10
  minutes), and the constructor throws if it does not. Otherwise there is a band
  — older than the cache, younger than the skew limit — where a replayed `start`
  passes the freshness check against a cache that has already forgotten it, and
  runs a second time. That is the exact failure the idempotency key exists to
  prevent, reintroduced by two constants drifting apart.
- **`FLEETWRIGHT_REQUIRE_SIGNED` decides whom this box takes unsigned work
  from** ([`signed-intents.md`](signed-intents.md)). `all` refuses anything a
  person did not sign on their phone, or delegate earlier, with a key the
  fleet's minter lists for them. `signers` does the same for the people this box
  has been shown a key for, and for anything with nobody named, which the box
  would otherwise run as itself, and is the default. `off` takes everything and
  counts it. Health
  says how many unsigned and delegated intents the box has had, which is what
  turning it on would refuse. A value that is none of the three stops the
  sidecar starting rather than being read as `off`.
- **`FLEETWRIGHT_FLEET_SIGNATURES` decides what a box pinned to a fleet takes
  that was signed without it** ([`signed-intents.md`](signed-intents.md#what-a-pinned-box-takes-without-its-fleet)).
  `transition`, the default, takes such a signature, counted in health as
  `signatures.v1`, and such a grant when it names this box, and refuses one
  for every box. `required` takes only what names the box's fleet: set it
  once both apps are updated and `signatures.v1` has stayed at 0, then
  restart the sidecar. Any other value stops the sidecar starting. A box
  pinned to no fleet takes what it always took. `FLEETWRIGHT_FLEET_ID`, the
  fleet a box is in, is set here by hand only to move a box
  ([below](#which-fleet-it-is-in)).
- **`FLEETWRIGHT_ADMINS` names the first admins this box pins**
  ([`signed-intents.md`](signed-intents.md#pinned-admins)), by fleet address,
  comma-separated: the people it takes reboot, `upgrade apply` or `held`, update, a new
  release channel or sandbox image, and restoring somebody else's work from,
  whatever the coordinator says about who is an admin. Read when the sidecar
  starts and nobody is pinned yet; after that the record beside the host key
  (`pinned-admins.json`) is the box's word, and these change it, run as the
  sidecar's own account:

  ```sh
  sudo -u fleetwright-sidecar fleetwright-sidecar admins     # who is pinned, and anything wrong with the record
  sudo -u fleetwright-sidecar fleetwright-sidecar pin-admin you@example.com [more…]   # also drops admins who left
  sudo -u fleetwright-sidecar fleetwright-sidecar unpin-admin them@example.com   # the last one too, here and only here
  sudo -u fleetwright-sidecar fleetwright-sidecar reset-admins   # nobody pinned: the coordinator's word again
  ```

  Not as root: `sudo fleetwright-sidecar pin-admin` is refused, and says the
  `sudo -u` form (or `runuser -u`, for a box without sudo), because root
  writing where another account can change the way to the record, the
  sidecar account's own directory included, is a link that account could
  plant ([`security.md`](security.md) G10). On a Mac the sidecar is the box's
  account, so the same commands run without `sudo`. Unset, nobody is pinned
  and the box behaves as it always has. An address that is not one stops the
  sidecar starting. Pins hold only where the sidecar's account is not the one
  sessions run as ([`signed-intents.md`](signed-intents.md#pinned-admins),
  "What it does not stop").
- **`FLEETWRIGHT_BROWSE_HOSTS` and `FLEETWRIGHT_BROWSE_WEB` decide what a
  phone's web view may open from this box** ([`browse.md`](browse.md)), for
  people who administer it: names, addresses and ranges on this box's
  network, each with `:port` or on 80 and 443, and the public web on 80 and
  443 when the second is exactly `on`. Every page opened that way comes from
  this box's address. Both are off unless set, an entry that is not one stops
  the sidecar starting, and this box's own addresses are never opened
  whatever is listed. A person's own session's ports need neither.
- **`FLEETWRIGHT_IDLE_RESTART_MINUTES` defaults to 60, and 0 turns it off.** A
  session whose pane has not changed at all for that long is stopped and
  resumed. The useful case is one that wedged overnight, where the fix is
  mechanical and nobody was awake to do it.

  The generous default is the interesting part. **The two mistakes do not cost
  the same:** a wedged session that recovers an hour later than it might have
  costs an hour, and a working session restarted mid-build loses the work. So
  the threshold errs long, a session parked at a prompt is never touched
  however long it waits — that pane is still because somebody has to answer it
  — and it gives up after two restarts that did not help rather than looping.

  **A restart needs the CLI's own word that it was working.** The hooks a
  session reports through (`src/core/activity.js`) say whether Claude is
  mid-turn, at its prompt, or waiting on a person, and only a frozen pane
  under a `working` hook is a wedge. A still pane with no such word — a
  dialog the matchers in `prompt.js` do not recognise, an image older than
  the hooks — is cannot-tell, and after the same window it is reported as
  *may need your attention* and left alone, rather than stopped and resumed
  onto the question it was asking. That happened once, when the trust
  dialog's wording moved, and it is the reason the rule is written this way
  round.

  **"Still" is not one fact, which is what broke this in production.** It
  shipped, and a session on a real box was stopped and resumed twice and then
  declared beyond help — because it had *finished*. A session that completed
  its work sits at the input prompt forever, and a pane at an input prompt does
  not change, so by the only measurement available "done" and "wedged" were the
  same thing. They are opposites: done is the most common state in the fleet
  and needs nothing, and restarting it puts it back at the same prompt, which
  is exactly what *"went straight back to idle"* was reporting.

  **And the first fix for that was also wrong, which is the more useful half of
  this story.** It keyed on the permission-mode name, on the stated premise that
  Claude Code draws that line when it is ready for input and not while working.
  Captured from tmux against CLI 2.1.234, the premise is false — the mode line
  is drawn in both states and only the parenthetical changes:

  ```
  ready     ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents
  working   ⏵⏵ auto mode on · 1 shell · ← for agents · ↓ to manage
  ```

  So in `bypass permissions`, which is what this fleet runs by default, a
  session mid-tool-call matched "at rest": never restarted however wedged, and
  shown in the apps as "ready · idle" while it was actively working. Two
  unverified sentences about somebody else's TUI, two bugs.

  **What the pane can actually tell you** is whether the CLI is drawing at all.
  It cannot separate "working quietly" from "wedged" — a frozen process keeps
  whatever it last painted, footer included — and no regex over pane text will.
  That is a property of the measurement, not a gap in the pattern.

  So the trigger is deliberately narrow: restart only when the pane carries none
  of the CLI's chrome. Working, waiting and finished all keep theirs and are all
  left alone, and left alone is right for every one of them. **If this needs to
  fire more often the signal is process liveness** — is the container burning
  CPU, does the pane's process respond — not more clever reading of text.

  Two signals travel to the phones, because one could not answer both questions:
  the restart gate wants "is it wedged" (working and waiting are both *no*),
  while the app wants "finished or busy" (opposite answers). The app says
  **"ready · idle 3h"** only for the narrower one.

  `test/real-panes.test.js` holds captures from a real CLI and asserts the
  matchers against them, with instructions for refreshing them. Every earlier
  test here used a pane somebody invented, which is how both bugs shipped: the
  fixtures agreed with the regexes because the same person wrote both, from the
  same wrong idea of what the screen says.

  Both the restart and the giving-up are notifiable events. A fleet that
  quietly restarts things is one nobody can debug: the session's own
  conversation history will not explain a gap it did not cause.

## Transport

Two, selected by `FLEETWRIGHT_TRANSPORT`, and swapping them is a constructor
argument in `bin/fleetwright-sidecar` and nothing else — §4's "build the host
agent so transport is one swappable module".

`websocket` is what a deployed host uses: it dials the coordinator and holds the
connection open, so nothing listens on the host and there is no port to open.
The socket is Node's own `WebSocket`, opened with the two proof headers on the
upgrade and kept honest with the heartbeat frame above; the hand-rolled framing
that used to sit beside it is a test harness now, outside the package.

`stdio` speaks the same newline-delimited JSON over stdin/stdout, which makes
the whole path drivable by hand with no coordinator at all:

```sh
echo '{"v":3,"kind":"intent","id":"idem-0000001","verb":"health","issuedAt":'$(date +%s000)'}' \
  | node bin/fleetwright-sidecar
```

Replies go to **stdout**, logs to **stderr**. That split is enforced: an `info`
line landing on stdout would not be noise, it would be a corrupted message.

## Identity

This box has a **keypair**, not a token. The private half lives at
`/var/lib/fleetwright-sidecar/host-key.json` — 0600, in a directory systemd creates
0700 for this service's own account, `fleetwright-sidecar`, which is not the
user the sessions run as — and is generated the first time anything needs it,
not only by `run`. Connecting means asking the coordinator for a nonce and signing
it:

```
POST /api/host/challenge   {hostId}            -> {nonce}
GET  /host/connect?hostId=…  x-fleet-nonce: <the nonce>  x-fleet-proof: <signature over it>
```

Both headers travel back, not just the proof: a nonce is `<issuedAt>.<random>.<HMAC>`
and nothing is stored server-side, so the coordinator keeps no record of what
it issued and needs the nonce back to check the signature against it.

Nothing reusable crosses the wire. A captured connection yields a signature
over a value that will never be accepted again.

**Liveness is a heartbeat frame, not a protocol ping.** A dead TCP connection
behind a NAT looks exactly like an idle healthy one until somebody writes to
it, so every twenty seconds the sidecar sends `{"kind":"ping"}` and expects
`{"kind":"pong"}`; any frame at all counts as proof of life, and only total
silence past the grace period drops the socket for a reconnect. It is a text
frame rather than the WebSocket control frame it used to be because Node's own
`WebSocket` cannot send a ping, and carrying four hundred lines of hand-rolled
framing for one control frame was the wrong trade. On Cloudflare the Durable
Object answers it with `setWebSocketAutoResponse`, so a heartbeat never wakes
the object — the same cost the protocol ping had, which was none. The two
strings live once, in `src/fleet/protocol/heartbeat.js`, because that match is
on bytes.

**A challenge, not a self-issued JWT** — which is a deliberate departure from
design.md §5, and the cheaper of the two. A JWT the host signs for itself is
replayable for as long as it is valid, so its window has to be short; and a
short window means the two clocks have to agree, on boxes that may have been
asleep. A nonce the coordinator issued is replayable for exactly zero seconds
and needs no clock at all. The cost is one extra round trip per connection,
which happens on the order of minutes at worst.

Joining, once:

```sh
fleetwright-sidecar enrol 123456     # a pin from the app
fleetwright-sidecar identity         # host id, key fingerprint, coordinator
fleetwright-sidecar doctor           # ...and whether the coordinator accepts it
```

`doctor` asks the coordinator rather than reading the file, because a key that
was never presented and one that has since been revoked look identical on disk.

Do not copy the key file to another machine. Two boxes with one identity is the
problem this replaced — the whole point is that they are distinguishable and
revocable one at a time.

## Which fleet it is in

A coordinator may hold several fleets, each at an address of its own
([`tenancy.md`](./tenancy.md)), and two of them may each have a box called
`pi`. From protocol 27 a person's device signs the fleet's id beside the box's
name, and the box checks a signature against the fleet it is in
([`signed-intents.md`](./signed-intents.md#the-fleet-in-the-signature-from-protocol-27)).
The box learns that fleet from the coordinator, once, and keeps it.

**The first fleet it is told is pinned.** After the box's first report says 27
or above, a coordinator holding several fleets sends a config frame naming the
fleet's id. The sidecar writes it to `fleet-id` in its own state directory,
beside its key (`/var/lib/fleetwright-sidecar/` on a packaged box). Where that
cannot be written it is held in memory, and a restart takes the next fleet it
is told. Having pinned it, the sidecar sends a health report at once, so the
coordinator reads the pin straight away rather than at the next report, up
to a health interval later: placement leaves a child under a grant made
without the fleet off every box whose report says it is pinned, and in that
gap one could be placed here and refused. A frame naming the fleet already
pinned, as every connection sends, changes nothing and sends nothing.

**`/etc` stays read-only to the sidecar**, its own env file included. That file
holds `FLEETWRIGHT_REQUIRE_SIGNED` and `FLEETWRIGHT_ADMINS`, which exist so
that nothing reaching the sidecar can choose them, and a sidecar that could
rewrite the file could be talked out of them. So the sidecar reads that file
and never writes it, and the pin lives in the state directory.

**A coordinator that names another fleet later is refused.** The connection is
kept, signatures are still checked against the pinned fleet, and health's
`fleet` block gains `refused`, with the code `fleet_changed`, until somebody
looks. A coordinator could otherwise move a box into another fleet and have it
take that fleet's signatures, which is what the id is there to stop.

**Moving a box to another fleet is therefore an operator's edit.** Enrol it at
the other fleet's address with a pin minted there, set its id in
`/etc/fleetwright-sidecar.env` by hand,

```
FLEETWRIGHT_FLEET_ID=k3v9q2m7x4t8w1p6r5zc
```

and restart the sidecar. That line wins over `fleet-id`, whatever it says, and
pins a box before any coordinator has said too. The fleet's id is `fleet.id`
in `GET /api/me` at the new fleet's address. Removing the line goes back to
`fleet-id`; removing both, the box takes the next fleet it is told. A value
that is not a fleet's id stops the sidecar starting. The installer leaves an
existing env file as it is, so an upgrade keeps the line. Leave the box pinned
to the old fleet and it stays connected to the new one, refuses its id, and
goes on checking every signature against the old one, so nothing signed in
the new fleet as v2 runs there.

Health's `fleet` block is `{ id, pinnedIn, signatures }`. `pinnedIn` says where
the pin is in a word, `env`, `state` or `memory`, never a path: every member
of the fleet reads health, and how a box lays out its disk is its operator's
to read in its log. `signatures` is `FLEETWRIGHT_FLEET_SIGNATURES`. The
`signatures` block counts how many held as `v1` and as `v2`, so an operator
can see when phones still signing without the fleet are in use. A box behind
a coordinator that holds one fleet, as every fork does, is told no fleet,
pins nothing, writes nothing and checks v1 alone.

A runner told a fleet binds its id into the audience of its GitHub job token
(`bindingFor`), so the minter checks that fleet's owner list and no other. A
box that holds the GitHub App key checks a bound token against its own fleet,
and also takes one bound to no fleet, which it cannot tell apart from a
runner of the legacy fleet or one never told a fleet
([`tenancy.md`](./tenancy.md#where-it-stops) has the gap and what still holds).

### When its fleet is deleted

A fleet on a coordinator that holds several can be deleted, seven days after
the operator schedules it ([`tenancy.md`](./tenancy.md#making-suspending-and-deleting-a-fleet)).
On that day the coordinator sends `forgetfleet` (protocol 29) to every box
connected at that moment, with the minter's signed word that it was asked to
forget the fleet (`src/fleet/protocol/forget-fleet.js`), which it is asked only
by a purge that can no longer be cancelled. A box that is offline then is not
told, and finds out by being refused. A box takes it only for the fleet it
pinned; one pinned to another fleet, or to none, refuses it with
`wrong_fleet`, "This machine is in another fleet than the one that was
deleted, so it carries on." A box that pins its admins, enforces signatures
or keeps its minter's key takes it only with the minter's word, checked with
the key it pinned, and otherwise refuses it with `farewell_unsigned`, "This
machine takes its fleet being deleted only on the word of the minter it
pinned, and this came without it, so it carries on.": a coordinator cannot
send such a box away for a day on its own say. One of those that holds no key
of the minter's, after asking for it as it does to check a signature, refuses
with `farewell_no_key`, "This machine takes its fleet being deleted only on
the word of its minter, and it holds no key of the minter’s to check that word
with, so it carries on." A box that guards none of those takes the verb as it
takes any other, and does not check a word beside it.

A config frame from the fleet it pinned that arrives in the half second
before it hangs up means its fleet is answering: it stays, and does not hang
up for the day.

Taken, the box writes `left.json` in its state directory, the fleet and the
time, answers, and hangs up. From then it dials its coordinator no more than
once a day, restarts included, because the address answers 410, "This fleet
was deleted.", for good, and asking every few seconds would only fill both
logs. If the fleet it pinned ever names itself to it again, in the config
frame a coordinator sends on every connect, it was not deleted after all:
`left.json` goes and the box dials as any box does. **Its sessions and files are
left alone**: a deleted fleet is no reason to touch a person's work on a box
they own. Health gains `left: { fleet, at, text }`, the log says it once, and

```
fleetwright-sidecar status
```

says, with the date,

```
This machine's fleet was deleted on 2027-01-14. To join another, set FLEETWRIGHT_COORDINATOR_URL in its env file to that fleet's address and run fleetwright-sidecar enrol with a pin from it.
```

and otherwise where the box is and whether it is moving.

**To join another fleet**: set `FLEETWRIGHT_COORDINATOR_URL` in
`/etc/fleetwright-sidecar.env` to the new fleet's address, get a pin from
that fleet's app, and run `fleetwright-sidecar enrol <pin>`. Enrolling where
the box's fleet was deleted, or at an address it did not enrol at last,
forgets `left.json`, the fleet it pinned (`fleet-id`) and any move, so the
new fleet's id is pinned when it names itself instead of being refused as
another's. A `FLEETWRIGHT_FLEET_ID` line in the env file is yours and is not
touched; the command says to delete it. The running sidecar still holds the
old fleet, so the command then says to restart it, the one time it says
restart rather than start. An enrolment that fails keeps everything as it
was.

A box at protocol 29 also names the fleet it pinned inside every vault request
it signs (`vault-box`, `vault-keys`), so the minter answers it only for that
fleet, where the minter says it takes one: its well-known answer carries
`fleets: true`. A minter from before says nothing of fleets and would refuse
the signature, so a box names nothing to it and is answered as before. On a
coordinator that holds one fleet, where `FLEETWRIGHT_FLEET_ID` is set and the
coordinator names no fleet to the minter, a minter that never recorded a
legacy fleet answers the box from the one tree it has.

## Which address it uses

A box dials one address, its coordinator's: `FLEETWRIGHT_COORDINATOR_URL` in
`/etc/fleetwright-sidecar.env`. When a fleet moves to an address of its own
(the legacy fleet moving to `bbb.fltwrt.com`,
[`tenancy.md`](./tenancy.md#moving-to-fltwrtcom)), a box at protocol 28 or
above is told to follow with `relocate`, and one below that is changed by
hand.

**The move is the minter's, not the coordinator's.** A coordinator that could
change a box's address by its own word could hand the box to anybody, so
`relocate` carries a move the minter signed: the fleet's id, the address the
box is at, the new one and a window of at most thirty days
([`src/fleet/protocol/relocate.js`](../src/fleet/protocol/relocate.js)). The
box checks, in this order, and refuses with the sentence in brackets:

- the signature, against the minter key it pinned (`relocate_unsigned`:
  "This move is not signed by the fleet's minter, so this machine stays where
  it is.");
- the fleet, against the one it pinned (`relocate_fleet`: "This move is for
  another fleet than the one this machine is in."), and a box that pinned no
  fleet takes no move at all (`relocate_fleet_unknown`: "This machine has not
  been told which fleet it is in, so it takes no move for any fleet and stays
  where it is.");
- the window (`relocate_window`);
- that the move is from the address it is at (`relocate_from`);
- that the new address is one label under `fltwrt.com`, or one
  `FLEETWRIGHT_RELOCATE_TO` lists, comma separated; `none` there refuses every
  move (`relocate_to`);
- that the new address answers `/.well-known/fleetwright-minter` with the
  same signing key (`relocate_minter`: "<to> answers with another minter key
  than the one this machine keeps, so it stays where it is.").

On a box that pins its admins it is box-wide, like `update`: one of them must
have signed it. It answers "Moving to <to>. If this machine cannot connect
there within ten minutes it comes back." and dials the new address.

**The new address is kept in the state directory, and the env file wins.**
`/etc` stays read-only to the sidecar, so the move is written as
`coordinator.json` beside the key: `{ from, to, at, confirmedAt }`. The address
the sidecar uses is `to` while the env file still says `from`; any other value
there is a hand edit, and is used instead. The next `install.sh --upgrade`,
which runs as root, writes a confirmed move into the env file and deletes
`coordinator.json`, so the address is back in the one place people look.

**Confirmed, or undone.** A move is confirmed when the new address takes the
box's proof and its first config frame names the fleet the box pinned. If that
has not happened within ten minutes, a restart included, or the frame names
another fleet, or the new address refuses the box, `coordinator.json` is
deleted and the box dials the old address again. Refuses means the new
address answered that it does not know this key or revoked it (a 401 from
`/api/host/verify`); a 503, a 429 or a deploy's "come back in a moment" is a
busy coordinator, and the box keeps trying for the ten minutes. A dial to the
old address still under way when the box moves is dropped, so only the new
address can confirm the move. The new address's minter key is asked of it
directly, with no redirect followed, for at most ten seconds. Health's `relocation` says
which: `{ state: 'moving' | 'moved' | 'reverted', from, to, at, confirmedAt?,
why? }`, `why` being `unreachable`, `wrong_fleet` or `refused`.

**By hand.** As the account that owns the key, like `pin-admin`:

    sudo -u fleetwright-sidecar fleetwright-sidecar relocate

prints "This machine uses <to>, moved from <from> on <date>." or "This machine
uses <url>. It has not been moved." With `--back` it deletes the move and
prints where the box goes now, which is the env file's address: "Back to
<that address>. Restart the sidecar to reconnect: sudo systemctl restart
fleetwright-sidecar", or, when the env file was edited since and the move was
not in use, that it is forgotten, that the file's address is used from the
next start, and that a sidecar running now keeps the address it started with
until then. A move forgotten while
the box was still dialling is not written back when the new address answers.
Once `install.sh --upgrade` has written a move into the env file there is no
move left to forget: going back is a hand edit of the env file. A box below protocol 28 is moved by editing the
env file, with the line `GET /api/moving` and the app give:

    sudo sed -i 's#^FLEETWRIGHT_COORDINATOR_URL=.*#FLEETWRIGHT_COORDINATOR_URL=https://bbb.fltwrt.com#' /etc/fleetwright-sidecar.env && sudo systemctl restart fleetwright-sidecar

## A session asking the fleet

Since protocol 26 a session its person let start sessions asks the fleet
through its own box ([session-trees.md](./session-trees.md)), and the
sidecar is the hop between the hub and the coordinator. It opens no port
for it, and nor does the hub. `/api/session-asks` is the sidecar's alone:
the hub takes it only with the sidecar's own token, as a bearer, and
refuses anything carrying `Sec-Fetch-Site` or `Origin`, so a page a browser
on the box opened with the operator's token cannot collect a session's
ask. A hub with no sidecar token apart from the operator's says its
sessions cannot start sessions.

```
session  POST /internal/fleet { op, params }       its own hook socket; the hub holds it up to 130 s
sidecar  GET  /api/session-asks?wait=<ms>         the hub's loopback, held at most 25 s → { ok, asks }
sidecar  → coordinator { kind: 'sessionask', id, hostId, session, tree, depth, op, params }
         ← coordinator { kind: 'sessionanswer', id, ok, text, error?, started?, sessions?, lines? }
sidecar  POST /api/session-asks { id, answer }      back to the hub, for the session that asked
```

`session`, `tree` and `depth` are the hub's record of the session that
asked, never anything in its body, and only the sidecar writes them: the
hub takes a session's `tree`, `treeDepth` and `treeParent` from no other
caller. One session has at most four asks out and six a minute. The
sidecar holds each to its shape
again before it leaves the box. It starts collecting at the first health
read that says sessions here may start sessions, and stops when the hub
has no such route. It waits up to 120 s for the answer, then tells the
session it is not known whether that was done; not connected, it says
nothing was sent. An ask the sidecar never collects is answered that way
by the hub after 20 s. Answers are matched by id, as `minted` and
`decided` are.

**What it holds a tree to, whatever its signature mode.** A start that
carries `tree`, `treeDepth` or `treeParent` runs only where sessions are
contained with their own hook sockets, only over the person's own
signature or the grant they signed for that tree, as exactly that grant's
member or as nobody's where it names none, and within the box's own
count of that grant's children today. That count is `spawn-count.json`,
0600, in this process's state directory beside its key, keyed by the
grant's signer and id, written before the start runs and read at boot; a
file that cannot be read refuses every child. A `peek` or `stop` under such
a grant reaches only a session the hub's record puts in that tree below
its root. A child runs on the engines the grant was signed with, narrowed
by what the box's admins set for sessions started by sessions
(`/boxengines --spawn-engines=`), whatever engines the start carried. The coordinator checks none of the signatures, so these checks are
the guarantee ([security.md](./security.md), §4.1).

## A message for a running session

`send` (protocol 34) reaches the hub as the line `/send <name>` or
`/send <name> --interrupt`, and the words beside it as the field `message`,
with the intent's id as `messageId` so a retry is answered and not typed
again. Nothing of the message is read to build the line.

Before the line is sent, the sidecar asks the hub whose session it is and
refuses unless the hub's own record says it is the sender's: created by
them, or run as a member and started by them, or run as a member the
minter's list lets them start as. It does this in every signing mode. The
coordinator refuses first; this is the check that does not depend on it. A
hub that does not answer is "cannot tell", which refuses (`owner_unchecked`).

The hub's answer travels back as fields, each held to its shape: `sent`,
`position`, `queuedMessages`, `interrupted`, `why`. Each session in a health
frame says how many messages wait for it (`queuedMessages`, null when the
hub did not say) and whether an interrupt would stop it (`interruptible`).

What became of each message is an event (`session.message-queued`,
`-delivered`, `-dropped`) with who sent it and how many bytes, read off the
hub's own list by the watcher. The sidecar sends the fields and the
coordinator writes the sentence. On its first look after a restart the
watcher says nothing that was already there, except a message dropped in the
last two minutes: that is the restart's own doing, and somebody is waiting
to hear it.

## Still to build

- **Verifying the rootless mapping.** The fleet deploys rootless podman
  ([`hardening.md`](./hardening.md)); what is unverified is the property it is
  deployed for — that uid 0 in a container maps to the unprivileged service
  user on the host, so an escape lands as nobody. `security.md` SEC-SESSION-5
  is the honest statement, and nothing yet asserts it.
- **Wake-on-LAN.** §3's second meaning of "wake" — a box that is asleep cannot
  be a host, and nothing sends the magic packet yet.
