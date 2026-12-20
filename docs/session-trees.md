# Sessions that start sessions

> A person lets one session start sessions of its own, for a day or a week,
> up to a number a day, three deep at most. The phone signs that once; the
> session asks its own machine; the fleet and the machine that takes each
> new session both hold it to what was signed.

Before this, a session could start another only where a person had put
their own fleet MCP connection inside it, and then as that person with no
limit at all ([mcp.md](./mcp.md), "A fleet MCP connection inside a
session"). That is still true and is left as it is, on purpose.

Now a person can say yes to it in New session, with **Let it start
sessions**. That session, and the sessions it starts, and theirs, form a
**tree**: the person's own session is depth 0, the sessions it starts are
depth 1, and the deepest is 3. Each session in the tree can start, list,
read and stop sessions below it, and nothing else, through a tool its
machine gives it. Protocol 26.

This is the owner's decisions 5 and 6: a grant of seven days at most,
depth at most three, a count a day; and what the new sessions run on is an
admin's setting, both fleet-wide and per machine, with the machine's own
winning on that machine.

## What a person turns on

**New session › Other sessions › Let it start sessions**, with two choices
under it: **For** *A day* or *A week* (a day by default), and **At most**
*5 a day*, *20 a day* or *50 a day* (20 by default). The phone draws it only
where it can work: the fleet answered `GET /api/spawning`, whose engines
line the grant signs; the session runs Claude Code; it is not toward a new
machine; and the machine chosen, or with none chosen at least one it could
land on, says `startsSessions: true`.
Otherwise it says which of these is in the way, in one sentence (the phone
words, below).

With it on, the phone signs two things in the one request:

- **the start**, carrying `tree`: a new id, 24 random base64url characters,
  that names this tree and nothing else;
- **a spawn grant**: a delegation ([signed-intents.md](./signed-intents.md),
  "Delegations") with one more signed key, `spawn`. Verbs `start`, `peek`,
  `stop`; boxes `["*"]`; `match` empty; `members` the one member the start
  is as, or left out for a start as yourself; and
  `spawn: { depth: 3, engines, mode, perDay, tree }`. `engines` is the
  engines line the phone read from `GET /api/spawning` as it signed, or
  `""` when no admin had set one, which means Claude Code alone. `mode` is
  `dangerous` only when the person picked Permissions bypassed, and `safe`
  otherwise. It lasts a day or a week.

When no machine is named, the ten-minute grant a phone already signs for a
placed request goes too, as before.

The new sessions **run as the root runs**: as the person, on their
sign-ins, or as the root's one member, on the member's
([members.md](./members.md)). A session cannot name another member. They run **in the grant's mode**: a
bypassed child goes only to a machine whose permissions are bypassed.

## The grant

`spawn` is in the signed bytes, sorted between `members` and `v`, and left
out entirely when absent, so every grant made before it is the same bytes
(`intent-signature.js`, `delegationSigningInput`). A grant with `spawn` is
one shape or none (`grantShape`, `spawnShape` in `spawn.js`): exactly the
five keys, `engines` among them; `depth` 1 to 3; `perDay` 1 to 50; `mode`
`safe` or `dangerous`; `engines` `""` or an engines line in a member's form
([engines.md](./engines.md)); its verbs a subset of `start`, `peek`,
`stop`; boxes exactly `["*"]`; no `match`; at most one member. Anything
else is refused whole, and so is a grant with no `engines`: it would have
nothing to hold a child's engines to, so a box reads it as no grant and
answers H1.

What it covers, checked by `delegationGap` on the box and the coordinator
alike, in these exact words, which the box quotes:

| Not covered when | Gap |
|---|---|
| it runs longer than seven days | *a grant to start sessions lasts seven days at most* |
| a `start` names another tree | *it is for the sessions of another session* |
| a `start` is in another mode | *it starts sessions in {mode} mode only* |
| a `start` has no `treeDepth`, or one deeper than the grant | *it starts sessions at most {depth} deep* |
| a `start` runs on an engine, or a model, the grant's `engines` does not name: its own `engines`, or its member's as the fleet wrote them, or none, which is Claude Code | *it starts sessions only on the engines it was signed with* |
| a `start` names a member it does not list | the member gap every grant has |

And **no other grant covers a child**: a start that carries `treeDepth` or
`treeParent` under a grant without `spawn` is *it does not cover a session
started by a session*, however much else that grant allows. So an MCP
client's grant can never be spent on a tree.

**The coordinator keeps them** beside the others (`delegations.js`), with
an allowance of their own: eight live spawn grants a person, besides the
eight others. One never gives way to make room, because a running session
would be stranded mid-tree. A ninth is refused (C15), and so is one over
seven days (C14). A renewal replaces only a grant for the same tree. And it
is carried **only with a request the fleet makes for that tree, and then it
is the only one** (`cover(intent, host, { tree })`): chosen for anything
else, a person's own MCP `stop` could go under it and be refused by the box
as outside the tree; and a request for the tree must never go under an MCP
grant, which would take it past the limits.

You › Delegations lists each with Revoke. The listing adds `session`,
unsigned and for display only: the root session's name and machine, from
its start's reply, or null when that is not known.

## How a session asks

**The tool.** `sandbox/session-fleet-mcp.mjs`, a stdio MCP server in one
file that imports nothing from the repository. The host release ships it,
and a box mounts it read-only into the container of a Claude Code session
whose record has a `tree`, at `/run/fleetwright/session-fleet-mcp.mjs`, and
starts Claude Code with `--mcp-config=` naming it as the server `fleet`
(`src/core/claude.js`, `buildCommand`). Only a session in a container with
its hook socket gets it, and a resume gets it again from the record. Codex
and OpenCode sessions get none this round, so a child whose member runs
Codex first cannot start sessions of its own.

| Tool | Asks | Notes |
|---|---|---|
| `fleet_session_start` | `start` | `task`, required: the new session's first message; `title`, optional |
| `fleet_session_list` | `list` | every session in this tree: name, machine, depth, state |
| `fleet_session_read` | `peek` | `name`, and `lines` 1 to 500 from the end |
| `fleet_session_stop` | `stop` | `name` |
| `fleet_session_wait` | `list`, every 5 s | `name` and `seconds`, at most 600; returns once the list says the session is no longer `running` (`awaiting`, `ready`, or stopped), or the time is up, with the list as last read |

It holds nothing and decides nothing. Each answer is the box's or the
fleet's own words, passed on.

**Told when a child is done, as an MCP task.** It speaks both eras of MCP
through `sandbox/mcp-wire.mjs`, the same file as the fleet's own server
([mcp.md](./mcp.md), "Two eras"), mounted beside it at
`/run/fleetwright/mcp-wire.mjs`. Where Claude Code declares MCP tasks on the
call (in a terminal, which is how a session runs), `fleet_session_start`
answers with a handle instead of the start's sentence, and `fleet_session_wait`
does the same on its first look if the child is still working. Claude Code then
polls `tasks/get` every 5 s and, when the child is back at its prompt, waiting
for an answer, ended or failed, starts a turn of the parent's own with the
same words `fleet_session_wait` would have used and the tree's list. A failed
child is a tool error; a call that declared nothing is answered as before.

**The handle holds almost nothing either.** It carries the child's name, its
box and when it was asked for, signed with a key the tool makes when it
starts, and `tasks/get` asks the box's list again. So a parent can only follow
a child its own tree holds, the socket still decides which tree that is, and a
handle the tool did not make is unknown, the same `-32602` as any. A
restarted tool has a new key, so its old handles are unknown too, and the
children are untouched. After two hours a handle ends, saying the tool stopped
following; one whose child has left the list ends saying the fleet cannot tell
how. Cancelling one stops following the child, and `tasks/get` says
`cancelled` from then on; the child goes on, and `fleet_session_stop` ends it.

**The socket.** The tool posts `{ op, params }` to `POST /internal/fleet` on
the session's own hook socket ([hook-socket.md](./hook-socket.md)), and
nothing else in the body is read. Which session asks is the socket; which
tree it is in and how deep come from the session's record, which the hub
wrote at its start after the sidecar had checked them against what the
person signed (`FleetAsks`, `src/core/hook-socket.js`). A session can
neither ask in another tree nor say it is shallower than it is. A session
with no tree is answered H6. At most four asks a session are out at once
(H7), and a session asks at most six times a minute (H12), so one session
cannot spend the 30 a minute the coordinator takes from its whole box. The
hub holds the request up to 130 s, past the socket's usual
thirty-second limit, and answers an ask with 200 and `{ ok, text, ... }`,
a refusal included.

**From the hub to the sidecar**, on the loopback, and no new port on either
side: the sidecar long-polls `GET /api/session-asks?wait=` (held at most
25 s) and posts each answer back to `POST /api/session-asks { id, answer }`.
**That route is the sidecar's alone**: the hub takes it only with the
sidecar's own token, as a bearer, and refuses anything that carries
`Sec-Fetch-Site` or `Origin`, which only a browser sends (*A session’s asks
are collected by this box’s sidecar, with its own token, and by nothing
else.*). The operator's token opens the web page, so a page a browser on
the box opened could otherwise collect a session's ask. For the same
reason **a session's place in a tree is the sidecar's to write**: `tree`,
`treeDepth` and `treeParent` on a session the hub starts are taken only
from the sidecar (*A session’s place in a tree is set by the fleet, through
this box’s sidecar, and by nothing else.*). A hub with no sidecar token of
its own, apart from the operator's, says its sessions cannot start
sessions. The sidecar starts listening at the first health read that says
sessions here may start sessions, and stops if the hub refuses it. An ask
nobody collects within 20 s is answered H9: nothing left the box.

**From the sidecar to the coordinator**, on the socket it already holds,
the pattern of `decide` and `decided`:

```
host → coordinator  { v, kind: 'sessionask', id, hostId, session, tree, depth, op, params }
  op 'start'  params { title?, task }
  op 'list'   params {}
  op 'peek'   params { name, lines?: 1..500 }
  op 'stop'   params { name }
coordinator → host  { v, kind: 'sessionanswer', id, ok, text, error?: { code },
                      started?: { name, hostId }, sessions?: [{ name, hostId, depth, title, state }], lines? }
```

`session`, `tree` and `depth` are the hub's record of the asking session.
The sidecar waits up to 120 s for the answer, then says H8: a start may
have gone, and `fleet_session_list` shows what did. Not connected, it says
H9 at once.

## What the coordinator does with an ask

`#onSessionAsk` (`core.js`) answers every ask, in this order:

0. **At most 30 asks a minute from one box** (C10), before anything is
   looked up.
1. **A session this box reports, in that tree, whose person the fleet
   believes.** Only from a box that speaks 26 and says `startsSessions: true`:
   any other box's word about a session in a tree is not taken, and the ask
   is answered C1. The registry must hold the session on that box with that
   tree, and its person is the one the fleet believes created it
   (`believedCreator`), or, for a session run as a member, the person who
   asked for it. Else C1.
2. **That person holds a live spawn grant for the tree.** Else C2.
3. **A start**, as the root runs: the grant's one member or nobody's, in
   the grant's mode, with the task and title the session sent. The child is
   one deeper than **the asking session**, whose depth is the deeper of what
   the ask says and what the box last reported. Past the grant's depth, C3.
   Past the grant's day across the fleet, C4. It goes through the ordinary
   start path, approvals and budgets included ([budgets.md](./budgets.md);
   an approval needed is C11), placed only on a machine that speaks 26, says
   `startsSessions: true`, bypasses permissions for a `dangerous` child, has
   said what its admins set for children (not null), and leaves the child
   something to run on inside the grant's signed line ("What children run
   on", below); a machine that would leave nothing is skipped. The fleet
   writes `treeDepth` and `treeParent` (`<machine>/<session>`), carries the
   tree's grant and no other, counts the start against the grant's day as it
   leaves, and records `session.spawned`, filed under the person. In a
   coordinator that holds several fleets, a child under a grant made without
   the fleet is placed on no machine whose report says it is pinned to a
   fleet: such a machine takes no grant to every box that names no fleet,
   and would refuse the child after it had been placed there
   ([signed-intents.md](./signed-intents.md#what-a-pinned-box-takes-without-its-fleet)).
   A machine reports its pin as soon as it has pinned the fleet it is told,
   not at its next report, so no child is placed on it in between
   ([sidecar.md](./sidecar.md#which-fleet-it-is-in)). C5b names no machine
   as the cause: the phones make a tree's grant without the fleet whenever
   they cannot tell that every machine speaks 27, which may be an older
   machine, a list of machines that was empty, stale or did not load, or a
   listed machine that has said nothing, and the coordinator cannot tell
   which.
   Nowhere to go is C5, or C16 for a member's child left out only for its
   engines, or C5b when a machine that would have taken the child was left
   out only for being pinned; an own child with no machine is C5.
4. **A read or a stop** only of a session below the asking one: the same
   tree, the same person, and its `treeParent` chain reaching the asker.
   Else C9. A sibling, a parent, another tree: none of them.
5. **A list**: every session the registry holds in this tree for this
   person, with its machine, depth (0 for the root), title and state. The
   state is `awaiting` for a session blocked on a person, `ready` for one
   back at its own prompt after working in this run (its phases say
   `ready` and it has spent time working), and otherwise its record's
   status, `running` among them; a box too old to report phases stays
   `running`, never `ready` on a guess. `fleet_session_wait` returns once
   the session it waits on is no longer `running`.

Two more refusals are said in their own words: an `op` that is not one of
the four (*A session asks the fleet to start, list, peek, stop, and nothing
else.*), from the hub, the sidecar and the coordinator alike; and a start
with no task (*A session started by a session needs a task: the words it
starts working on.*).

**A root start** (a phone's, carrying `tree`) is refused C8 unless the same
request carries a spawn grant by the same person for that tree, and from a
start held for a machine that does not exist yet. It goes only to a machine
that speaks 26 (C6 when one under 26 is named) and runs sessions in a
container (C7). Its reply's session is recorded as the tree's root, for
You › Delegations.

`treeDepth` and `treeParent` are the fleet's to write (`setBy: 'fleet'`),
and only on a start it makes for a session's ask; from anybody else they
are removed. `fleet_start` offers all three because its tools are made from
the verb table, and `tree` sent from an MCP client is C8.

**The spawn record** (`org-spawning.js`, one Durable Object value under
`spawning`): the fleet's setting; the UTC day; each grant's count of
children today; each tree's root. Counts and roots are keyed by **the
person and the id** (`<email>\n<id>`), because the ids are a phone's
choice and the coordinator checks no signature: another person filing a
grant under somebody's id spends nothing of their day and renames nothing
of theirs. **A count outlives its grant until midnight UTC**: withdrawn and
filed again, a grant keeps the day it had spent. Roots go with their grant.
At most 512 rows of either.

**What the coordinator does not do** is tell a repeated ask id from the same
box: a box that sent one ask twice is answered twice. Sending one needs that
box's own authenticated connection, and whatever it starts is held to the
grant's day and to 30 asks a minute.

## What the box does with a child

`#treeStart` (`sidecar.js`), for any `start` that carries `tree`,
`treeDepth` or `treeParent`, **whatever the box's signature mode**. A box
that takes unsigned work still takes no tree on the coordinator's word,
because the coordinator keeps grants it never checked, and these checks are
the guarantee:

1. **Only where a session may start sessions** (`startsSessions` from the
   hub: the sandbox on and containing its sessions, `nomap`, no
   `FLEETWRIGHT_SANDBOX_ARGS` that end containment, and the hook socket on;
   never on a Mac). Else H4.
2. **The tree in what the person signed.** A root: the start's own
   signature, a spawn grant for that tree, or a placed grant that signs
   `tree` among its parameters. A child: the spawn grant for its tree and
   nothing else, since its depth and parent are in no signature. Else H1.
3. **That signature or grant holding**, against the minter's key list, now:
   the gaps above, seven days, tree, mode, depth, engines and member. Else
   the box's not-signed sentence with the gap after a colon (H2).
4. **Exactly the grant's member.** A child must name the one member the
   grant names, or none when it names none: missing or extra is refused
   (H13). A child that named no member under a grant for a member's tree
   would run as the person, on sign-ins they did not sign for.
5. **What it runs on: the grant's signed line, narrowed by this machine's
   admins.** Where they set nothing here, the grant's line as signed. Where
   they set a line, only the engines both name, with the grant's model
   where it names one, else the machine's, and not an engine the two name
   with different models. Whatever engines the start carried were the
   coordinator's placement hint, and are replaced by this. The machine's
   setting unreadable, H10; nothing left, H11.
6. **Its own day's count**, after the replay check so a retried start is not
   counted twice, and before anything runs. Past `perDay`, H3.

**The box's own count** (`spawn-count.js`): `spawn-count.json`, mode 0600,
in the sidecar's own state directory beside its key
(`/var/lib/fleetwright-sidecar/` on a packaged box), `{ day, counts }`,
keyed by **who signed the grant and its id**, as the box verified them.
Written by rename before the start runs; read once at boot, so a restart is
not a new day; at most 256 grants a day, past which a grant not yet counted
today starts nothing more here until midnight UTC (H14).
Kept until the UTC day ends, whatever happens to the grant. A file that is
there and cannot be read, or a box with nowhere to keep it, refuses every
child (*{host} cannot keep count of the sessions it starts under a
session’s grant ({why}), so it starts none until it can. Nothing was
started.*): a count that lapsed when its file did is one a coordinator
could lapse.

**Tree scope.** A `peek` or `stop` under a spawn grant is taken only at a
session whose **own record on this box** is in the grant's tree and one
below its root (`treeDepth` 1 or more), never by anything the request says.
The root is the person's own session, theirs to read and stop and not the
grant's. Else H5. A session manager that does not answer
is cannot tell, and refuses (*{host} could not read from its own session
manager which tree {name} is in, so it was not {stopped|read}. Try again in
a moment.*).

The session's record keeps `tree`, `treeDepth` and `treeParent`, and health
reports them on every session, null for none. Every health frame says
`spawnEngines`, null when the hub does not answer; one from a hub that
answered says `startsSessions` too, and a coordinator reads its absence as
cannot tell.

## Who enforces what

**The coordinator enforces depth, the fleet-wide daily count and the model;
the box enforces seven days, mode, its own daily count, members and tree
scope.** Neither trusts the other for its half.

| | Coordinator | Box |
|---|---|---|
| The tree was signed for | shape only: a spawn grant in the same request, same person (C8). It checks no signature | the signature or the grant, against the minter's list (H1, H2) |
| Seven days | refuses to keep a longer grant (C14) | `delegationGap` |
| Depth | one deeper than the asking session, at most the grant's (C3) | `treeDepth` at most the grant's; but `treeDepth` is the coordinator's word |
| A day's count | across the fleet, per person and grant (C4) | its own, per signer and grant, on disk (H3) |
| Mode | sets the grant's mode; bypassed only where permissions are | `delegationGap` |
| Members | the grant's one member, never one the session names | exactly the grant's member or none (H13), the member gap, and the box's own custodian list as for any member start |
| Which sessions may be read or stopped | descendants of the asker only (C9) | the tree's children only, never its root, by its own record (H5) |
| Containment | places only on `startsSessions: true` | refuses without it (H4) |
| What a child runs on | places it only where something inside the grant's signed line is left after the setting that applies, and writes that as a hint | the grant's signed line, narrowed by its own setting, whatever arrived (H10, H11) |

## What children run on

**Two settings** (the owner's answer to Q2), and the machine's own wins
where it is set, always inside the engines the grant was signed with:

- **The fleet's**, set by a fleet admin under You › Organization ›
  Sessions started by sessions. `GET /api/spawning` →
  `{ ok, engines, updatedBy, updatedAt, text }` for anybody signed in;
  `PUT /api/spawning { engines }` for an admin (C12), `engines` an engines
  line in a member's form ([engines.md](./engines.md)) or null for the
  default (a line that does not read is C13). The change is recorded as
  `spawning.changed`. It is the coordinator's word alone: the box cannot tell
  an admin's setting from the coordinator's.
- **The machine's own**, set by that machine's admins on its page:
  `boxengines` with `spawnEngines` (protocol 26), an engines line or `""` to
  leave it to the fleet. Kept on the box as `spawn-engines` in its state
  directory, 0644, renamed into place, like `engines-off`, and checked as an
  engines line before it is written. A write is box-wide (`isBoxWide`), so on
  a box that pins its admins only a pinned admin's is taken. On the command
  line, `/boxengines --spawn-engines=<line>`, and `--spawn-engines=` to
  clear. Health and the reply say `spawnEngines`: the line, `""` when not set
  here, and **null when the box cannot read it**. A machine under 26 sends
  nothing, read as null, and a write to one is refused C17.

**Which applies** (`spawnSettingFor`, `spawn.js`): the machine's, where it
is a line; the fleet's, where the machine says `""`; and where the machine
says null, none: no child is placed there (C-5, cannot tell is never "not
set").

**The grant bounds both.** The phone signs the fleet's setting as it reads
it into the grant (`spawn.engines`, `""` when unset, which is Claude Code
alone), and no child of that grant runs on anything that line does not
name, whoever sets what later. So a change to the fleet-wide setting
applies in full to grants signed after it; to a grant signed before, it can
only narrow what the children run on, never widen it. The same holds for a
machine's own setting.

**What the coordinator places a child on** (`childEngines`, `spawn.js`):
for an own child, the setting that applies, or with none Claude Code on the
model it picks; for a member's child, the member's list kept to the engines
that setting names, in the member's order, each with the setting's model,
or with no setting the member's list as it is. Then it keeps only what the
grant's line names, with the line's model where it names one, and then
what the machine runs. A machine where nothing is left is skipped; with no
machine left, a member's child is C16 and an own child C5. What it writes
on the start is a placement hint.

**What the box runs it on** is the grant's signed line, narrowed by its own
setting where its admins set one: only the engines both name, with the
grant's model where it names one, else the machine's, and not an engine
the two name with different models. It replaces whatever engines arrived,
because health can lag a write by a frame, and a coordinator that is wrong
or lying must run a child neither outside what the person signed nor on
what the machine's admins ruled out. Nothing left is H11.

## Older pieces

| Pair | What happens |
|---|---|
| a 26 coordinator, a host under 26 | never chosen for a child; a root start named there is C6; its `startsSessions` is null and the phones say U8b |
| a coordinator under 26, a 26 host | the phones get no `/api/spawning` and draw nothing; a `sessionask` would go unanswered (H8) |
| a spawn grant at a box under 26 | it rebuilds the grant without `spawn` and calls it badly signed; it is never sent one |
| a new phone, a coordinator under 26 | no toggle, no Organization row, no sentence |
| a new phone, a host under 26 or one that has not said | no toggle; U8b or U8c |
| an older phone, a new fleet | sends no `tree`; a spawn grant made on another phone lists as one sent in your name for `start, peek, stop`, with Revoke, which is true |
| an older phone, a child session | shown as the person's session, without *Started by* |
| an MCP client sends `tree` | C8 |

## What it does not stop

- **A coordinator that lies.** Under a live spawn grant it can start up to
  `perDay` sessions on each box a day, the box's count being the limit; at
  any depth the grant allows, since `treeDepth` and `treeParent` are its to
  write; with any task and title, which no grant signs; on any engines
  inside the grant's signed line, narrowed by a machine's own setting where
  its admins set one; as the grant's member, or as the person where the
  grant names none; and read or stop any child of that tree on a box, since
  the box checks the tree and the coordinator checks descendants, though
  never the root. It cannot use the grant for another tree, another mode,
  another member or none where it names one, another engine, past seven
  days or once the minter lists it revoked, or on a box whose sessions are
  not contained. It cannot head a new tree: a root needs the person's own
  signature or a placed grant that signs the tree. What it says the fleet's
  setting is can change only grants signed after the phone reads it.
- **A box that lies** about its own session's depth makes a deeper tree,
  never a bigger one, because the day's count is the coordinator's and every
  other box's. It can say a session is in a person's tree only where it may
  speak for that person at all (`believedCreator`), and only for a tree id
  it knows.
- **A repeated ask** is answered again, bounded by the grant's day and 30
  asks a minute from the box (above).
- **A person's own fleet MCP connection put into a session** starts sessions
  as them outside every limit here ([mcp.md](./mcp.md)). Left as it is on
  purpose (Q1).
- **Going round the tool gains nothing.** Anything in the session's
  container can post to its socket directly, and can ask nothing the tool
  could not: the mount is read-only, and the socket and the record decide.

## The words

**The coordinator** (`core.js`, `delegations.js`, `org-spawning.js`):

| | Code | Sentence |
|---|---|---|
| C1 | `not_in_tree` | This session was not started with leave to start sessions, so nothing was done. |
| C2 | `no_grant` | This session’s leave to start sessions has run out or was revoked, so nothing was done. Its person gives it again in the Fleetwright app, when they start a session. |
| C3 | `too_deep` | This session is {d} deep, and sessions it starts may go only {max} deep, so nothing was started. Do this part of the work here. |
| C4 | `daily_cap` | This session’s grant has started {n} sessions today, which is its limit, so nothing was started. It may start more after midnight UTC. |
| C5 | `no_machine` | No machine that runs sessions in a container and speaks protocol 26 takes sessions for {person} now, so nothing was started. |
| C5b | `no_machine` | No machine that could take this child can check the grant its session was started with, so nothing was started. That grant was made without this fleet, which the app does when it cannot tell that every machine speaks protocol 27: one is older, or the app had not heard from them all. A machine pinned to the fleet takes no grant made that way. Start the session again once the app lists every machine at protocol 27, or remove a machine that is enrolled but gone. |
| C6 | `host_outdated` | {host} is too old for its sessions to start others — it speaks protocol {n}, and this needs 26. Update it, or pick another machine. |
| C7 | `needs_container` | {host} runs sessions without a container, so a session there cannot start others. Pick a machine that runs them in one. |
| C8 | `bad_params` | A session may start others only under the grant a phone signs with its start, and this start carried none for it. |
| C9 | `not_in_tree` | {name} is not a session this one started, or one those started, so it was not {stopped\|read}. |
| C10 | `busy` | {host} has asked the fleet for too much this minute. Ask again in a minute. |
| C11 | `needs_approval` | the approval's own sentence, then *Nothing was started; ask again once it is given.* |
| C12 | `not_admin` | What sessions started by sessions run on is set by an admin. Anybody can read it. |
| C13 | `bad_engines` | the engines check's own sentence |
| C14 | `bad_params` | A grant to start sessions lasts seven days at most. |
| C15 | `too_many` | You have 8 sessions that may start others already. Revoke one under You › Delegations first. |
| C16 | `no_engine` | {member}’s engines and the ones set for sessions started by sessions have none in common on any machine that could take it, so nothing was started. |
| C17 | `host_outdated` | {host} is too old to set what sessions started by sessions run on there — it speaks protocol {n}, and this needs 26. Update it. |

**The box** (`sidecar.js`, `hook-socket.js`, `commands.js`):

| | Code | Sentence |
|---|---|---|
| H1 | `signature_required` | A session that may start sessions is started on {host} only when {asker} signed for it, or under the grant they signed for its sessions, and this was neither. Nothing was started. |
| H2 | `signature_required` | {host} takes only requests a person signed, and {why}: {gap}. Nothing was done. |
| H3 | `daily_cap` | {host} has started {n} sessions under this grant today, as many as it allows, so nothing was started. |
| H4 | `needs_container` | {host} runs sessions without a container, so a session that may start sessions, or one started by a session, cannot run here. Nothing was started. |
| H5 | `not_in_tree` | {name} on {host} is not among the sessions this grant covers, so it was not {stopped\|read}. |
| H6 | `not_in_tree` | This session was not started with leave to start sessions. Its person gives that in the Fleetwright app, when they start a session. |
| H7 | `busy` | This session already has 4 requests out to the fleet. Wait for one to answer. |
| H8 | `no_answer` | The fleet did not answer in time, so it is not known whether that was done. fleet_session_list shows what this session has started. |
| H9 | `not_connected` | This machine is not connected to the fleet right now, so nothing was sent. |
| H10 | `cannot_tell` | {host} cannot read what its admins set for sessions started by sessions, so it starts none until it can. Nothing was started. |
| H11 | `no_engine` | {member, or the person}’s engines and the ones {host}’s admins set for sessions started by sessions have none in common, so nothing was started. |
| H12 | `busy` | This session has asked the fleet 6 times this minute, as often as it may. Ask again in a minute. |
| H13 | `signature_required` | {host} takes only requests a person signed, and what {asker} delegated does not cover this start here, now: it starts sessions only as {member, or "{person}, as nobody’s member"}. Nothing was done. |
| H14 | `count_full` | {host} is keeping count of as many grants today as it can, so it starts no more under a new one until midnight UTC. Nothing was started. |

The hub answers 403 to anything but the sidecar on its own routes: *A
session’s asks are collected by this box’s sidecar, with its own token, and
by nothing else.* and *A session’s place in a tree is set by the fleet,
through this box’s sidecar, and by nothing else.*

A line on `/boxengines --spawn-engines=` that is not engines answers the
engines check's sentence and *Nothing was changed.*; a write that fails,
the existing *{message} Nothing was changed.*

**The phones**, the same words on both (ENGINES-BC 2.7 and 2.10, held by
`test/session-trees-in-apps.test.js`):

| Where | Words |
|---|---|
| New session, header and switch | *Other sessions*, *Let it start sessions* |
| New session, choices | *For*: *A day*, *A week*; *At most*: *5 a day*, *20 a day*, *50 a day* |
| New session, footer, as yourself | *It may start sessions of its own, and they may start more — three deep at most — only on machines that run sessions in a container. They run as you, on your sign-ins, until the grant runs out or you revoke it under You › Delegations.* |
| New session, footer, as a member | the same, with *They run as {name}, on {name}’s sign-ins* |
| New session, mode | *They bypass permission prompts, as this one does.* or *They ask before acting, with permission prompts on.* |
| New session, engines | *Sessions it starts run on what admins set for them now, and keep to it if that changes: {words}.*, or with nothing set *Sessions it starts run on what admins set for them now, and keep to it if that changes: Claude Code with the model it picks.*; on a chosen machine whose admins set their own, after it, *On {machine}, only those its admins also allow.* Where the fleet's setting could not be read: *What sessions it starts would run on could not be read, so it cannot start sessions now.*, and no switch is offered, since the grant would have no engines to sign |
| New session, why not | *{machine} runs sessions without a container, so they cannot start others.* / *{machine} is too old for its sessions to start others. Update fleetwright on it.* / *{machine} has not said whether its sessions can start others.* / *Only a Claude Code session can start other sessions.* / *No machine this could land on lets its sessions start others.* |
| You › Delegations | *A session starting sessions*, and *{session} · {perDay} a day, {depth} deep*, without the session when it is not known |
| A session's page | *Started by {parent name} on {machine}.* |
| You › Organization | *Sessions started by sessions*: *Sessions started by sessions run on {words}. A change applies to leave given after it.*, or with nothing set *No admin has set this, so sessions started by sessions run on Claude Code with the model it picks.*, said by the phone from the fleet's `engines` (the fleet's `text` says less), then *A machine’s admins may set their own on the machine’s page, and it wins on that machine.* For an admin, *Engines, in order*, *Written as a member’s engines are: claude-code, codex or opencode, each with its model after =, joined by commas.*, *Save* and *Use the default*; for anybody else, *An admin sets this.* While it loads, *Loading…*; when the fleet did not answer, *Your fleet did not answer. It may need an update.* with *Try again* |
| A machine's page | *Sessions started by sessions*, after Engines, on a machine that says `startsSessions: true`: *Sessions started by sessions that land on this machine run only on {words}, as its admins set.* / *Not set on this machine, so the fleet’s setting applies.* / *This machine has not said what sessions started by sessions run on here.*; for its admins the same field, *Save* (a quiet button) and *Use the fleet’s setting* |
| Recent activity | *Started by a session* (`session.spawned`), *Child session engines changed* (`spawning.changed`) |

`{words}` is each engine as *Claude Code*, *Codex* or *OpenCode*, with its
model in brackets when it has one, joined by *, then*.

## Tests

`test/session-trees-coordinator.test.js` (a root only with its grant, only
on a 26 container machine; a child placed, carried and run as the root runs;
depth however shallow the box says; the day's count and a race for its
last; reads and stops below the asker only; asks only from a believed
session in its tree; the two settings and their precedence; another
person's grant or tree under the same id; a count that survives a refiling;
`spawning.changed`), `test/session-trees-host.test.js` (no tree on the
coordinator's word; the grant's gaps and forgeries; no container; the box's
own count across a restart and when its file cannot be read; the machine's
own setting and when it cannot be read; tree scope; health; `/boxengines
--spawn-engines=`; the tool mounted and named; an ask in the session's own
name; four in flight; the stdio tool against a socket),
`test/intent-signature.test.js` (the gaps with a real signature),
`test/signed-carry.test.js` (`cover` and the allowance),
`test/hook-socket.test.js`, `test/pinned-admins.test.js` (a `spawnEngines`
write is box-wide), `test/host-package.test.js` (the tool ships),
`test/do-key-bounds.test.js` (`spawning` at its bound),
`test/protocol-appendonly.test.js`, the `delegations` case in
`test/fixtures/parity/intent-signing.json` run by both phones, and
`worker/test/live.test.js` (the setting survives the Durable Object in
workerd). The phones' words: `test/session-trees-in-apps.test.js`,
`SessionTreesTests.swift`, `SessionTreesTest.kt`.

Not yet: no session has started another on a real box, and no real Claude
Code has loaded the tool.
