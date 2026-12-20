# Version negotiation: a protocol bump that strands no host

**Status: built.** `PROTOCOL_MIN` + range accept in `validateIntent`, `since` on
params with the append-only invariant enforced by
`test/protocol-appendonly.test.js`, `protocolMin` in the health frame, and the
coordinator speaking each host its own highest understood version in
`buildIntent`. The design is below as it was argued on paper first — this changes
the one check that runs before any other, the version gate, which is a change to
the security boundary — and the **As built** section at the end records where the
implementation chose specifics.

## The problem, stated at its real size

`validateIntent` refuses any envelope whose `env.v` is not exactly
`PROTOCOL_VERSION`, and it refuses it *before the verb is read*. That exactness
was a deliberate choice: "we understood each other" is then guaranteed, and a
host on the wrong number fails loudly rather than acting on an envelope it half
understands. The cost is the **flag day** — bump the number and every host on
the old one refuses everything until it is updated.

Two things already soften this, and they are why this is an improvement rather
than a rescue:

- **A verb is free to add.** An old host answers `unknown_verb` and strands
  nothing. Only a *parameter on an existing verb* forces a bump, because
  `bad_params` arrives after the version check has already agreed.
- **`update` survives a mismatch.** `RESCUE_VERB` — `update` carrying at most
  `restart` — bypasses the version check entirely (`isRescue` in `intents.js`),
  and the coordinator re-stamps it to a lagging host's own version. So a host
  that is *behind* is **one-tap-updatable from the app**.

So today's honest picture on a bump is not "the fleet freezes." It is a
**degraded window**: between the bump and each host being updated, that host does
no normal work. This document removes that window.

## The goal

A protocol bump strands no host. A newer coordinator and an older host keep
working together; the older host simply does not get the *new* capability until
it updates, and it is told that per-capability rather than by refusing
everything. Rollout order stops mattering. New features light up per-host as
hosts update, the way `unknown_verb` already lets a new *verb* light up.

## The design

Four changes, and one invariant that makes them safe.

### 1. A host advertises a supported RANGE, not a point

`health` carries `protocol` (a single int) today. It gains `protocolMin`: the
oldest protocol this host's code still accepts. Additive: an old host sends only
`protocol`, and the coordinator reads a missing `protocolMin` as equal to
`protocol` — exact match, exactly as today.

### 2. The host accepts any version in its own range

`validateIntent` changes from `env.v !== PROTOCOL_VERSION` to
`env.v < PROTOCOL_MIN || env.v > PROTOCOL_VERSION`. The refusal is still a real
boundary, now a window instead of a point. The rescue path stays exactly as it
is, for hosts older than `PROTOCOL_MIN`.

### 3. The coordinator speaks each host's version, for every verb

`buildIntent` stamps `min(PROTOCOL_VERSION, hostMax)` (never below the
coordinator's own floor) for every intent to a host — the highest version both
ends understand — instead of always `PROTOCOL_VERSION` and re-stamping down only
for a rescue `update`.

### 4. Parameters carry the version they arrived in, and the coordinator gates on it

Each param in `VERBS` gains a `since` (the protocol version that introduced it;
absent means "from the beginning"). When the coordinator speaks version `N` to a
host, it **omits any param whose `since > N`**. An optional new param leaves the
older host running the verb without the new capability; a required one refuses
*that request* with an actionable sentence rather than a wholesale rejection.

### The invariant that makes a range safe

> **A version bump may only ADD a verb or a param. It may never remove one, nor
> change what an existing one means.**

An old envelope is then a strict subset of a new one, and reading it under new
code is sound by construction. This is enforced, not trusted:
`test/protocol-appendonly.test.js` holds a frozen baseline of the whole wire
surface and fails if a verb or param disappears, if any `since` changes, or if a
new one is added without being recorded.

### PROTOCOL_MIN: the floor, and the only remaining flag day

Routine feature bumps raise `PROTOCOL_VERSION` and leave `PROTOCOL_MIN` alone —
seamless. *Raising* `PROTOCOL_MIN` (dropping support for an old version) is still
a flag day for anything below it, but it is rare, deliberate, and decoupled from
shipping features. A host below the floor is exactly the case the rescue `update`
still covers.

## What it does NOT solve

- **A coordinator older than a host's floor.** If a host has moved its
  `PROTOCOL_MIN` above the coordinator's max, the coordinator cannot speak a
  version that host accepts. That is the deliberate floor-raise, and the remedy
  is deploying the coordinator. Rare and loud.
- **Misuse, as ever.** Negotiation is about reachability, not authorization —
  `trust.md`'s "what this does not solve" still stands.

## As built

Where the implementation chose specifics the design left open:

- **`PROTOCOL_MIN = 2`, not 3.** The design said it "starts at exact match"
  (`MIN == VERSION`). It ships at 2 instead, because it is honest and it makes
  the mechanism live rather than dormant. The protocol has only ever added — v2
  added the credential verbs, v3 added `start.profile` and `profiles` — so a v2
  envelope is a strict subset of a v3 one and this code reads it soundly. Setting
  the floor at 2 means a v2 host is negotiated to v2 and keeps working *today*,
  and it is what exercises the `since`-gating and range paths under test rather
  than leaving them asserted-but-unrun against `intents.js`'s 99% coverage floor.
  v1 is left below the floor: the v1→v2 change is further back than the code will
  vouch for as purely additive, and a v1 box is the rescue `update`'s job.

- **The degraded classification moved with it.** `registry.js` degrades a host
  on version only when its `[protocolMin, protocol]` range does not OVERLAP the
  fleet's `[PROTOCOL_MIN, PROTOCOL_VERSION]`. "Behind" now means below the fleet
  FLOOR (rescue `update` still reaches it); "ahead" means above the ceiling
  (waiting on a coordinator deploy). A host one version back is neither — it is
  negotiated, and healthy.

- **The returned intent keeps the version it was accepted at.** `validateIntent`
  no longer relabels the parsed intent to `PROTOCOL_VERSION`; it preserves
  `env.v`, so a reply can carry the version actually spoken.

- **The apps are unchanged.** They already read `protocol` from health and would
  gain nothing from `protocolMin`; the coordinator builds the envelope.

## Bumps that change what a box checks a signature over

Negotiation omits a parameter a host is too old for, but a signature cannot
be re-made on the way: the bytes were signed on the person's device. So when a
version adds a field to what a device signs, a host below it would rebuild the
bytes without the field and call a genuine signature forged. For these the
coordinator does not omit and send; it sends the request unsigned, or refuses
it by name as a machine to update, before anything reaches the host.

| Version | Added to the signed bytes | What a host below it is spared |
|---|---|---|
| 22 | `members` on a delegation | A grant that names members is never carried to it (`grantUnreadable`) |
| 26 | `spawn` on a delegation | No tree is started on it and no child placed there (`spawnTooOld`) |
| 27 | `fleet`, the fleet's id, in intents and delegations, when the device knows it (`fleet` on `GET /api/me`); the config frame gains `fleet` | A signature made for the fleet goes to it unsigned, a grant made for the fleet is not carried to it, and it is never told the id: the frame that carries it is sent only once a host's report says 27 or above |
| 28 | `relocate`, a new verb whose one parameter, `move`, the minter signs (`src/fleet/protocol/relocate.js`); the coordinator writes it, so a phone's signature leaves it out | It is never sent one: `move` is required and new at 28, so `buildIntent` refuses, and the coordinator answers `needs_protocol` with the line to change on the machine by hand ([`tenancy.md`](./tenancy.md#moving-to-fltwrtcom)) |
| 29 | `forgetfleet`, a new verb a deleted fleet's object sends its own boxes, naming the fleet's id in `fleet`; the coordinator's alone, like `forgetperson`. Never sent to a box: the operator grant an admin's phone signs (`src/fleet/protocol/operator-grant.js`) | It is never sent one: `fleet` is required and new at 29, so `buildIntent` refuses, and the box finds its fleet gone as it finds any coordinator that stopped answering |
| 31 | `egressallow`, a new verb that allows a site for a person's own sessions on a box, or everybody's, or stops allowing it; taken only as the asking person signed it on their phone, never under a delegation (`NEVER_DELEGATED_VERBS`). Health gains `egressAllowed` | It is never sent one: all four parameters are required and new at 31, so `buildIntent` refuses, and the coordinator says to update the machine first (`host_outdated`); a phone offers Allow only on a machine that reports `egressAllowed` |
| 32 | `lasting`, a new verb that makes a lasting machine on the person's own Proxmox VE cluster or Xen Orchestra pool, with nested virtualization on, joined as an ordinary box with a join token the coordinator mints into `token` (setBy fleet); or removes one with its disk. Taken only as the hypervisor's owner signed it on their phone, never under a delegation (`NEVER_DELEGATED_VERBS`), never through MCP (`APP_ONLY`). Health gains `xo[].lasting`, `xo[].diskResize` and, per image, `nested`, `nestedWhy`, `nestedNode`, `nestedVendor` and `disk`; `platform` gains `kvm` and `kvmWhy` | It is never sent one: `op` and `name` are required and new at 32, so `buildIntent` refuses, and the coordinator says to update the machine first (`host_outdated`); the hypervisor's page says it needs updating (`lastingWhy: outdated`) and offers nothing |
| 33 | `egresslan`, a new verb that lets a box's sessions reach the box's own network, or stops letting them; taken only as whoever administers the box signed it on their phone, never under a delegation (`NEVER_DELEGATED_VERBS`), never through MCP (`APP_ONLY`). Health gains `egressLan`; a refusal of a site for it says `lan`, and `session.egress-blocked` gains `siteWhy` | It is never sent one: `to` is required and new at 33, so `buildIntent` refuses, and the coordinator says to update the machine first (`host_outdated`); a phone shows the switch only on a machine that reports `egressLan`. A box under 33 lets that network through as it always did |
| 34 | `send`, a new verb that types a message into a running session's prompt as its own person's words: `name`, `text` (words and line breaks, 8000 bytes at most, no character that is a key) and an optional `interrupt`. Only the session's own person may send, or whoever may act for the member it runs as, never an admin by role; a connection sends under a grant of its own that carries `send` and nothing else (`MCP_OWN_GRANT_VERBS`), and `send` joins `SESSION_VERBS`. Sessions gain `queuedMessages`, and `/api/hosts` gains `maySend` per session, the coordinator's word. Three events, `session.message-queued`, `-delivered` and `-dropped`, whose sentences the coordinator writes | It is never sent one: `name` and `text` are required and new at 34, so `buildIntent` refuses, and the coordinator says to update the machine first (`host_outdated`); `maySend` is false for its sessions, so no phone offers the field. The session is still typed to through its Remote Control link |
| 35 | Checkpoint commits ([checkpoints.md](checkpoints.md)): `start` gains `checkpointBranch`, `checkpointEvery` and `checkpointPublic`, all three signed with the rest of the start (none is set by the fleet). The branch is held to a plain name that is not `main`, `master`, `HEAD` or `gh-pages` by its pattern; the interval is whole minutes, 5 to 240; `checkpointPublic` is `yes` or `no`. A grant covers a checkpoint only when it names each checkpoint parameter the start carries, and a session's grant covers none (`delegationGap`). Health gains `checkpoints` and `checkpointsWhy`; a session's entry gains its `checkpoint…` fields, held to their shape (`checkpointSession`); and a box sends `session.checkpoint-failed { name, why }`, whose sentence the coordinator writes | It is never sent a start with any of the three: `buildIntent` would leave them out, the session would start and never push, and the person's signature would no longer match, so the coordinator refuses the start by name (`host_outdated`), and refuses a machine that says it cannot push checkpoints or has not said (`no_checkpoints`). Its word about a session's checkpoints is not believed, and a phone offers the option only on a machine that reports `checkpoints: true` |
| 36 | Nothing signed: `messageId`, the hub's own opaque id for a message, on the reply to `send` and on `session.message-queued`, `-delivered` and `-dropped`, so a message that waited can be told from any other ([mcp.md](mcp.md), "MCP tasks"). Believed only from a box at 36 and held to the shape of an id; never a message's words. No parameter is added | Nothing changes for it: it is sent what it always was and answers without an id, and a message it queues is answered as before, with no MCP task |

A signature made without the field is the same bytes it always was, so every
device that has not updated keeps working against every host. The fixtures
that pin those bytes are `test/fixtures/parity/intent-signing.json` and, for
27, `test/fixtures/parity/intent-signing-fleet.json`. The move a box checks at
28 is `test/fixtures/parity/relocate-move.json`, and the operator grant a
phone signs at 29 is `test/fixtures/parity/operator-grant.json`.

27 is the first of these that a device decides, not the coordinator: the
coordinator only knows which bytes were signed because the device says so
(`fleet` beside `sig` on `POST /api/intent`). So each side holds its own half.
A host at 27 pins the first fleet a config frame names and checks v2 with it,
then v1 ([`sidecar.md`](./sidecar.md#which-fleet-it-is-in)). Both phones and
the browser's signing page sign v2 only when `GET /api/me` named the fleet and
every box the signature can reach has reported 27 or above, which
`GET /api/hosts` and `GET /api/hosts/enrolled` carry as each box's
`protocol`, null before it has reported; a box that has not said counts as
older. A phone's grant to every box is the exception: while any box is older,
or the phone does not know what the boxes speak (no list, or one older than
ten minutes), it is made both ways, v2 for the boxes at 27 and v1 for the
rest, because a box at 27 pinned to a fleet takes no v1 grant to every box.
A coordinator that holds one fleet names none, so against it nothing
at 27 changes what anybody signs or checks
([`signed-intents.md`](./signed-intents.md#the-fleet-in-the-signature-from-protocol-27)).

## Migration

The first deploy of range-aware code is the last exact-match transition, and it
is seamless in the direction that matters: a range-aware coordinator speaks v3 to
the v3 hosts already in the field, which they accept unchanged, and speaks the
new version to hosts once they update. After that deploy, every bump up to
`PROTOCOL_MIN` strands nothing. The `secret`-references v4 bump can be the first
one that rides it: adding `start.secret` with `since: 4` lights it up per-host as
hosts update, with no coordinated round and no degraded window.
