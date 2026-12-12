# The coordinator

Where the fleet meets. Hosts dial **in** and hold the socket open; clients — a
phone, a Shortcut, curl — speak ordinary HTTP to the same origin.

```
host  ──ws──▶  /host/connect     persistent, the host dials out
phone ──http─▶ /api/intent       one round trip, flat JSON
```

Both on one port, because a host pins exactly one origin and adding a second
would mean pinning two.

It runs as a Cloudflare Worker — `worker/`, deployed per
[`coordinator-deploy.md`](./coordinator-deploy.md) — and nowhere else. The one
alternative kept open is that same Worker under `workerd` in a container, for
whoever will not have a Cloudflare account; it is a roadmap row rather than an
install-guide sentence until it has been run for a week
([`auth-and-join.md`](./auth-and-join.md)).

## There used to be two of it, and they were one design

§4 chose Cloudflare Workers + Durable Objects for the phone leg, and that is
what production has always run. For a long time the same design also ran as a
plain Node process — now `test/helpers/node-coordinator.js` — so the whole loop
could be driven on one box with a breakpoint in it: `registry.js`,
`scheduler.js`, `core.js` and the intent plumbing carry all the decisions and
touch nothing runtime-specific, so the two were a transport swap rather than
two implementations, held to one contract by `openapi.json` executed as
`test/openapi.test.js` for the phone leg and by `worker/test/parity.test.js`
for the host socket leg.

That second implementation stopped being part of the package in
[`auth-and-join.md`](./auth-and-join.md): a release never shipped it, the
installer no longer offers it, and what is left of `server.js` is a test
harness until the tests that use it drive the Worker directly. The parity
tests stay, as conformance tests of the one that remains.

The WebSocket framing that used to live in `src/fleet/ws.js` was hand-rolled
for the Node coordinator's accept side and for the sidecar's dial. The dial is
Node's own `WebSocket` now — it takes the proof headers, and the ping it lacked
became the heartbeat frame in `src/fleet/protocol/heartbeat.js` — and the
accept side is `test/helpers/ws-server.js`, a harness outside the package that
leaves with the Node coordinator.

## The rule it must not break

**The registry is a cache with provenance, never the authority.** Each host
stays the sole authority on its own tmux.

fleetwright's whole simplification was collapsing a two-plane design — a queue,
a heartbeat protocol, a stale-row reaper — into one process that asks tmux
directly, every time. Multi-host reintroduces that split unavoidably. What is
avoidable is *believing* the cache. So:

- every fact carries when it was learned and from whom;
- a host we have not heard from is `unknown` **with a reason**, never `healthy`
  by omission;
- a host whose own session manager is unreachable is `degraded`, not healthy —
  its socket being fine says nothing about whether it can start anything;
- capacity from an unreachable host is `null`, never `0`. A scheduler seeing 0
  quietly skips a host; one seeing null can say why.

`GET /api/hosts` always shows the state and the reason together.

## Scheduling

In order (§3):

1. **Resume is pinned.** `claude-<name>` is a host-local volume, so anything
   naming an existing session goes to the box holding it. If no host reports
   that session, the intent is **refused** — never redirected. Redirecting would
   start an empty conversation under a name someone believes is their
   long-running one.
2. **New work is filtered, then ranked.** Round robin is the wrong default:
   hosts differ in capacity and sessions differ wildly in weight. Labels filter
   (a constraint, not a preference), free capacity ranks, load breaks ties, and
   round robin breaks what is left.

A placement claim older than two minutes is refused as `stale_placement` rather
than acted on. Knowing where a session *was* is not knowing where it *is*.

## The API

| | |
|---|---|
| `POST /api/intent` | `{verb, params, actor?, id?}` — the full surface |
| `GET /api/<verb>/<name>` | Shortcut-friendly shorthand, one round trip |
| `GET /api/hosts` | the fleet, with state and reason per host |
| `GET /healthz` | liveness only — the one unauthenticated surface on the *intent* path. The Worker also serves `/docs`, `/install`, `/prereq`, sign-in and the OAuth callback without a fleet credential, each 404 or 503 until its variable is set — see [`coordinator-deploy.md`](./coordinator-deploy.md) and `openapi.json` for the full surface |

An `id` you supply is honoured as an idempotency key, so a phone that retries a
`start` gets the original outcome rather than a second session. One the
coordinator mints is unique per call, which is right for a first attempt and
useless for a retry — that is the caller's to own.

### A word beside every sentence

The coordinator's sentences are written for a terminal and for a machine's
page. A row on a phone has room for one to three words, so beside each
sentence it sends one word, and the phones draw the row from the word and
keep the sentence under a disclosure (`docs/design-system.md`, "Words").
The words are fixed lists in the code, and the phones' tables are held to
them by `test/reasons-in-apps.test.js`:

| Beside | Field | Values | Where |
|---|---|---|---|
| a host's `reason` (`GET /api/hosts`, the snapshot's `hosts[]`, the `host.degraded` push's `data`) | `reasonCode` | `ok` `no_login` `runner_no_login` `pool_no_login` `login_expired` `hub_unreachable` `protocol_behind` `protocol_ahead` `fetching_login` `never_reported` `silent` `dropped` `connecting` | `REASON_CODES`, `registry.js` |
| a refusal with `error.code: host_unavailable` | `error.why` | `offline` `not_yours` `enrolled_by_other` `pools_own` `temporary_other` `no_credentials` | `UNAVAILABLE_WHY`, `scheduler.js` |
| the ready machine that did not come (`vmStandby.failed.text`) | `vmStandby.failed.code` | `not_joined` `refused` `unreachable` | `FAILURE_CODES`, `vm-standby.js` |

Every one is additive: an old phone ignores it, an old coordinator leaves it
out and the phone shows the sentence, and a phone sent a word it does not
know shows the sentence too. `why` is left out when nothing on the list is
true — a named host that is degraded rather than offline, or a name this
fleet does not know — because a title that said "offline" of a machine that
is reporting would be a claim without an answer behind it.

### A copy of the fleet

`GET /api/tenant/export` answers an admin's device credential with every row
the coordinator keeps for the fleet, as one JSON document:
`{ ok, fleet, exportedAt, rows, withheld }`. `rows` holds the people (without
the hash each credential is checked against), the machines and their public
keys, the invitations, the members, tasks, budgets and settings. `withheld`
names every row left out and why: a credential or the hash of one, a pin
or code still good, the addresses notifications go to, or a kind of row the
export does not know yet
(`src/fleet/coordinator/tenant-export.js`, held to that by
`test/tenant-export.test.js`). A member is refused with 403 `not_admin`, and
no credential at all is 401. `fleet` is the fleet's id, short name and
address where the coordinator knows them, and `null` where it does not.

Take this copy before the release that moves your fleet to being one tenant
of several, and keep it somewhere other than Cloudflare. The admin token is
gone, so the way to it is a phone an admin is signed in on: You › This fleet
› *Export a copy of this fleet*, which is there only for an admin. The phone
says how many rows it copied and how many it left out, writes the reply
unchanged to `fleetwright-<the fleet's short name, or fleet>-<UTC date>.json`,
and opens the share sheet, so it can go to Files, Drive or anywhere else. A
reply that is not a copy is said as that and nothing is written
(`docs/app-parity.md`, "a copy of this fleet").

## What it cannot do

It sends intents, never commands, and it cannot express a shell string even to
itself: `place()` routes verbs, and the host validates the verb set again on
arrival. A compromised coordinator is bounded by the VERB SET — which since v2
includes credential writes, so the old "it can start and stop sessions" line
here understated it; see [security.md](./security.md) §4.1. It still cannot run
anything. That is the whole point of §5, and it is why the verb set is small and
boring.

## Both halves this section used to wait on are done

Cloudflare deployment is production ([`coordinator-deploy.md`](./coordinator-deploy.md)),
and host → coordinator **events** shipped: the watcher raises
`session.awaiting-input` / `session.ended` / `session.error`, the sidecar sends
them over the socket it already holds, and the coordinator pushes the
`NOTIFIABLE` ones to registered devices — §3's third meaning of "wake". What
that has been *proven* to do on a phone is
[`app-parity.md`](./app-parity.md#what-is-actually-proven-about-the-apps)'s
table to say, not this page's.
