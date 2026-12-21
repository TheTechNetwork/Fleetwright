# The fleet as an MCP server

```
Claude  ──stdio──▶  fleetwright-mcp  ──https──▶  coordinator  ──ws──▶  host
                    (one device credential)
```

`ROADMAP` said this would be *"a thin adapter over `/api/intent`, not new
architecture"*, and that turned out to be true. The intent protocol was designed
as a fixed set of typed verbs with structured replies and refusals that name a
reason — which is the shape MCP asks for.

## The tools are generated, never written

`src/mcp/tools.js` builds them from `VERBS` in
[`intents.js`](../src/fleet/protocol/intents.js): parameter names, types,
required flags, enum values, length bounds and summaries are all already there.

Writing them by hand would create a second list to keep in step, and it would go
wrong in the worst direction — a tool offering a parameter the host will refuse,
or omitting one the verb needs, found by an agent mid-task rather than by anybody
reading either file. Adding a verb is already free (an old host answers
`unknown_verb`); this makes adding a **tool** free too, and a test asserts the
two lists cannot diverge.

One summary had to change: `start`'s said *"No path — see the note above"*,
which is a reference to a comment in a file no agent will ever open. A string
that is now read out of context has to be self-contained.

## What it is, precisely

**A member of the fleet holding one device credential, with exactly that
person's visibility.** Not an admin channel, not a second authority. The
coordinator decides what a caller may do and has not changed: if the credential
belongs to somebody who can see three sessions, so does the agent using it.

Revoking that credential in the app stops the MCP server, the same as any phone.

That was half true for as long as this endpoint existed, and the failing half is
the one an agent reads. A host answers `list` twice over — as records, and as
the listing a person reads — and the coordinator filtered only the records. The
apps draw the records and were correct; this server renders the text, because
text is what a model gets, so `fleet_list` returned **every session in the
fleet** to any member: names, titles, who started each one, and a live Remote
Control URL into anything running. An invited guest calling the first verb they
would ever call read their host's other work.

The coordinator now writes that listing itself, from the records the caller may
see — `describeSessions` in `coordinator/core.js`, and `test/ownership.test.js`
holds both renderings of the same fact to the same rule. An admin gets the
same listing over every record, with whose each one
is: they used to get the host's own words, and a member's box wrote lines into
them laid out as another host's, with an instruction an admin's agent took for
the fleet's (eighth audit). Whatever else a box says in a fan-out reply is
quoted under its name on one line.

## On a box that takes only what a person signed

An MCP client holds a fleet credential, not a phone's key, so nothing it asks
for carries a person's signature. A box run with `FLEETWRIGHT_REQUIRE_SIGNED`
(`docs/signed-intents.md`) takes its calls only under a **delegation** the
person signed on their phone: under You → Delegations, *Allow for a day* or
*Allow for a week*. It covers the verbs the tools offer below that a box would
want signed, less `exchange` and `update`, on any box, and the phone can revoke
it there. **It starts sessions as no member unless the person chose one.**
Above the two buttons is a switch for each member the fleet lets them start
as (*Start and steer sessions as Debbie*), all off; the ones turned on go into the
delegation as `members`, signed with the rest, and a box refuses a start as
any other member. The same switch is what lets the connection act on a
session that already runs as that member, on a box that takes only signed
requests: stopping it, reading it, answering it, writing to its workspace.
Without it such a call is refused `member_not_delegated`, with where to turn
the switch on. A box from before the field refuses a delegation that names
members as badly signed, and the phone says under the switches to update a
machine that refuses a start as a member. A delegation that names members
says so on its row (*starts and steers sessions as Debbie*). Without one, a call to such a box is refused
with a sentence saying where to allow it. A call for `update`, which the delegation never covers, is
refused with where to do it instead: the machine's page in the app, or
`fleetwright-sidecar update` on the box.

## The organization

Two tools are not generated from a verb, because their subject is the fleet's
own record and no host's ([members.md](./members.md)): `fleet_members` lists
the organization as a tree and says which members the caller may start a
session as, and `fleet_member` adds, changes or removes one member's record.
`fleet_start` takes `member`. An MCP client changes records only. Custody of a
member's vault is filed by a person from the app or the signing page, with
their own sign-in inside the request, which no MCP client holds.

`fleet_member` takes `engines`, the member's engines in the order to try
([engines.md](./engines.md)): each `claude-code`, `codex` or `opencode`, with
a model after `=`. `fleet_members` prints each member's list, and
`fleet_health` prints the engines each machine runs, which is what decides
where a member can be started. The sign-ins those engines run on are vault
items, and like every vault item they are deposited from a phone or the
signing page and never through an MCP client.

An `opencode` model written `openrouter/<model>` or `vercel/<model>` bills
an API key in the member's vault ([api-engines.md](./api-engines.md)).
`fleet_health` prints the API providers a machine's operator turned on,
which is where such an engine can go, and `fleet_budgets` says whether a
start on one waits for approval. Where a box's operator turned on machines
on that box, `fleet_status` lists its image among the VM images, marked as
one of the person's own machines, a container there that ends on a timer,
and `fleet_provision` makes one as it makes a VM.

## Tasks, and handing work on

Three more are the fleet's own record ([tasks.md](./tasks.md)). `fleet_tasks`
lists the tasks the caller may see, or shows one in full. `fleet_task` makes a
task, changes one, hands it to another member, or releases, accepts, reopens
or cancels it; it starts and stops no session. `fleet_start` takes `taskId`,
and the server fills in the task's own words, assignee and branch.

`fleet_delegate` is the loop as one call: make the task, start its assignee
on it, wait, and answer with the result packet the box read from the
session's `RESULT.md`. The brief is the whole handover, and nothing of the
caller's conversation is sent. It is offered only where `fleet_start` is. A
wait that runs out says the work is still going and how to keep waiting; a
session that stops and wrote nothing is an error that says so, and no result
is made up from its log.

`fleet_routing` says how the fleet chooses a member for a task that has none
([routing.md](./routing.md)): its mode, its rules by kind of work, and the
order it decides in. `fleet_set_routing` changes it, for a fleet admin.
`fleet_task` with `action: "route"` asks for a task to be routed, and with
`assignee` as well answers who it goes to. `fleet_delegate` with no `to`
leaves the choice to routing and starts whoever it chose; when it chose
nobody, nothing is started and the reply says why.

`fleet_budgets` and `fleet_approvals` read ([budgets.md](./budgets.md)): what
each member has spent this month against its budget, what the fleet does at
a budget, and the approvals asked for or waiting. **Neither answers an
approval, and no tool changes what needs one.** An approval exists so that a
person looks, so the answer is given in the app. A `fleet_start` that needs
approval comes back refused, with the approval's id and who can give it, and
goes through when sent again after it is given.

## A fleet MCP connection inside a session

**The tools a session gets for starting sessions are not this server.**
Since protocol 26 a person may let a session start sessions of its own
([session-trees.md](./session-trees.md)), and its box gives that session
five tools of its own, `fleet_session_start`, `fleet_session_list`,
`fleet_session_read`, `fleet_session_stop` and `fleet_session_wait`, from a
small server mounted read-only into its container. That server holds no
fleet credential. It reaches only the session's own hook socket, the box
says which session asked and in which tree, and the fleet starts children
under the grant the person signed for that tree: three deep at most, up to
the number a day the person chose, for a day or a week, on the engines an
admin had set for sessions started by sessions when the phone signed.

**A person's own connection to this server, put inside a session, has none
of those limits, and that is left as it is on purpose.** Nothing puts this
server into a session: the session image registers no fleet server, and the
box mounts only the tool above. But a person can put their own fleet credential into a
session, and that session is then an MCP client like any other, acting as
them with their rights. It can call `fleet_start` and `fleet_delegate` with
no depth, no daily count and any engines and model, and on a box that
takes only what a person signed, under the grant they made for an MCP
client, which lasts a day or a week. The coordinator cannot tell that the
client is inside a session. The owner was asked whether to close this, for
instance by leaving `start` out of the phones' MCP grant, and decided to
leave it and say so here and in [security.md](./security.md). So: do not
put your fleet credential in a session unless you mean that session to
act as you, without limit, for as long as the credential and its grant
last.

**`fleet_start` takes a `checkpoint`**, the one parameter of any tool that is
not a verb's own: `{ every: "15m", branch: "cloud-work", public: true }`.
`start` has three flat parameters for it, `checkpointBranch`,
`checkpointEvery` and `checkpointPublic`, because a signed parameter is one
value; the tool leaves those three out and offers the one setting, and the
server turns it into the three before it sends anything, refusing what would
not read (`"15 minutes"` and `"1h"` do, `"soon"` does not) with a sentence
that shows the shape. `branch` is required, `every` is 15 minutes when left
out, and `public` is false unless it is `true`. The tool's description and
the server's instructions say what it is for: work on a temporary machine is
lost with the machine unless it was pushed, and a checkpoint pushes the
session's checkout to a branch of its own while it runs. They also say that
with `public: true` anyone can read what is pushed, and that a checkpoint
never goes to `main` or the default branch. [checkpoints.md](./checkpoints.md)
has the rest.

`fleet_start` offers `tree`, `treeDepth` and `treeParent` because its
parameters are made from the verb table. `tree` from an MCP client is
refused (a session heads a tree only under the grant a phone signs with its
start), and the other two are the fleet's to write and are removed.

## Sending a running session a message

`fleet_send` types a message into a running session's prompt, as its next
instructions (`send`, protocol 34; [`task-at-start.md`](./task-at-start.md),
"v34"). Until 34 the tool descriptions told an agent that nothing could send
a session a second message; they now say how.

- **`name`, `text`, and `interrupt`** (true or false). `text` is words and
  line breaks, up to 8,000 bytes. For a Claude Code session it may not start
  with `/` or `!` or end with a backslash, and the refusal says why.
- **Whose session.** One started in this conversation, or one the fleet
  records as started by the person the client acts for: its creator, or,
  for a session that runs as a member, who started it as that member. Anything else is
  refused before it leaves the MCP server, as `fleet_stop` is.
- **What comes back** is one of three words, and an agent should read which.
  `delivered`: the session took it. `typed`: the keys went in at its prompt
  and nothing has confirmed it yet; do not send it again without looking
  (`fleet_peek`). `queued`: it is working or asking something, the message
  waits, and `position` says where in line. A queued message is typed when
  the session is back at its prompt, is never typed into a question, and is
  dropped after a day, when the session stops, or when it is handed to an
  engine that would not read the message as words; `fleet_events` says
  which. The text is at most 8,000 bytes as UTF-8, which is fewer
  characters than that outside ASCII.
- **`interrupt: true`** stops what the session is doing first. It presses
  Esc only while the session is working, and the reply's `interrupted` says
  whether it did.
- **On a machine that takes only what a person signed**, an MCP client needs
  a grant of its own for this: in the Fleetwright app, You, Delegations, "Send
  messages to my sessions" under An MCP client, then Allow. It is its own
  switch, off until turned on, and the usual grant for an MCP client does not
  cover it. Without it the refusal says exactly that.

## What is not exposed, and why that is a policy rather than a lock

```
reboot, upgrade, restore          restart or unbin what somebody else is using
purge                             destroy a conversation with no recovery
writefile, copyfile, deletefile   the workspace's destructive half
connect, link, unlink, renew      move somebody's credentials around
enginesignin                      sign an engine in for a member: it ends with
                                  a person entering a code under their own account
answer                            ← the interesting one
labels                            where everybody else's work lands
```

**`enginesignin` is offered as `fleet_engine_signin` once allowed**
(`FLEETWRIGHT_MCP_ALLOW=enginesignin`): the one tool whose name is not its
verb's, because one word of twelve letters is not what an agent looks for.
It hands back the provider's page and a code for the person to enter, and
no token ([engines.md](./engines.md), "Signing in on the machine"). It
takes a `host`, the machine to sign in on, and no `tag`: a sign-in is kept
on the machine it is made on, so the machine is named. **Nothing it
answers is verified here**, and it says so after every answer that is not
a refusal, whatever fields the answer has: the page, the code, where the
sign-in stands and the account it is on all reach this server through the
coordinator in the clear, which can read the code and enter it first under
an account of its own. The warning used to follow only an answer that had
a `code` field, which the coordinator writes. Allowing
it here is half of it, and the refusal for the withheld tool says that
too, where every other withheld tool is told that allowing it is the
whole change. This server acts on a delegation, and a box takes
the verb only under one that carries `enginesignin` and names the member.
The delegation the phones make for an MCP client is the verbs this server
offers by default, so it does not carry a withheld one: until it does, a box
refuses, and the refusal says to do it from the app, on the member's
Credentials, and does not send anybody to allow a delegation that would not
cover it.

**The code it hands back is unverified, and it says so.** A machine signs
the page and the code, and a phone checks that signature against the
machines approved for the member's vault before it shows either. This
server holds no vault answer to check against, so it cannot tell a code
the machine made from one the coordinator put in its place. A phone also
has the machine seal the answer to a key of its own (`reply`), which the
tool does not offer, so what comes back here crossed the coordinator in
the clear. The tool's description says the code is unverified, and so
does every answer the fleet gives it, in the words the agent reads: a
sign-in under way, one that is done, and a refusal. Which of those an
answer is, and which fields it has, is written by the party the warning is
about, so the warning does not depend on either. It was once shown only
beside a `code` field, then only on an answer that was not a refusal, and
each time the page and the code were sent the other way with nothing under
them. Only what this server refuses by itself, before it asks the fleet
(a tool that is withheld, a parameter it does not take), carries none.

**`sandbox` is offered and `labels` is not,** which looks inconsistent from the
outside and is the same rule applied twice. The variant decides what the next
session on ONE box gets — a bigger image, a browser in it — and nothing already
running changes and nothing lands anywhere new. A label decides where OTHER
PEOPLE'S work goes: an agent that adds `gpu` to a box with no GPU has silently
redirected somebody's next session to a machine that cannot do the job, and the
misroute reads as the scheduler being wrong.

The read is not lost with the write. `health` carries `labels`, so an agent
deciding where to aim its own work still sees what every box carries — it just
cannot change what everybody else's work matches. Withholding a write and taking
the read with it is the dead end `update` and `forget` were both rehabilitated
out of.

`fleet_provision` is **not** withheld, and it is the one on this list that costs
money — it starts a machine on GitHub's hardware and any session it runs bills
to the runner repository's API key. It is exposed for the same reason `stop`
was: this server exists so a session can hand work to a machine, watch it and
collect the output, and a fleet that cannot be asked for the machine leaves that
loop needing a browser tab. The verb refuses an unattributed caller, the runner
belongs to whoever asked, and it ends itself — so what an agent can do unasked
is bounded by a clock rather than by a policy. The tool's own description says
what it spends. See [runner-central.md](./runner-central.md).

**On your own computer it needs no permanent box.** `fleetwright-mcp` started
with `GH_TOKEN` or `GITHUB_TOKEN` set, or with `gh` signed in, asks the fleet for
a ticket (`/api/runners/dispatch`) and makes the dispatch itself, as you; the
token is used for that and never sent to the fleet. Without one, or against a
coordinator that predates the route, a box with your GitHub connection
dispatches, as before. The hosted server has no token of yours and always asks
a box.

**And `fleet_endrunner` ends one early**, for the same reason a session can
stop what it started: a runner that turned out to be the wrong machine is
otherwise paid for until its minutes run out. It names the runner and nothing
else; the fleet says which Actions run that is, and only to the runner's
owner. With a GitHub token on your computer it asks `/api/runners/cancel` and
cancels the run itself, as you; without one, or against a coordinator that
predates the route, a box with your GitHub connection cancels it. Either way
the reply says GitHub was asked and took it, or that the run had already
ended, never that the machine is gone: it goes when its job does, within about
a minute, and every session on it with it. Collect a session's log first. A
Mac that is only busy booting a simulator is waited out, not ended.

(`update` and `forget` were deliberately taken **off** this list: `update`
because `KillMode=process` means it ends nobody's work, and `forget` because
the seven-day bin made it the recoverable one — `DEFAULT_DENY` in
`src/mcp/tools.js` carries the argument for each.)

**Not a security boundary.** Whoever runs this holds a credential and can call
`/api/intent` directly with `curl`. This is about what an agent *reaches for
unasked*, which is a different question from what a person may do.

`answer` is the one worth arguing about. A subagent answering another agent's
prompt is not a permission question — the prompt exists because a session
stopped to ask a **person** something, and an agent that answers it has decided
on that person's behalf that it knew what they wanted. Sometimes true. Never
true by default.

Allow one explicitly when you mean it:

```sh
FLEETWRIGHT_MCP_ALLOW=answer
```

Allowing one does not open the rest, and a withheld verb says it was **withheld**
rather than that it does not exist — two different situations, and an agent told
only "no" tries again differently instead of stopping.

## Running it

```json
{
  "mcpServers": {
    "fleetwright": {
      "command": "fleetwright-mcp",
      "env": {
        "FLEETWRIGHT_COORDINATOR_URL": "https://fleet.example",
        "FLEETWRIGHT_CREDENTIAL": "fwk_…"
      }
    }
  }
}
```

The credential is a device token from the app — shown once, like every other
secret this fleet issues.

**stdout is the protocol.** Every diagnostic goes to stderr; a stray line on
stdout desynchronises the client, and the symptom is a server that "does not
work" with nothing to read. Even the refusal to start writes nothing there, and
a test asserts it.

**No SDK.** MCP over stdio is JSON-RPC 2.0 with three methods that matter. A
dependency is worth adding when it does something hard — framing
`{"jsonrpc":"2.0"}` is not hard, and js-yaml went in the moment hand-rolling
would have meant *missing* things rather than merely writing more.

## Remote: a URL instead of a binary

Stdio works only where somebody has installed a binary and pasted a credential
into a config file. Every coordinator also serves the same server over HTTP:

```
claude mcp add --transport http fleetwright https://fleet.example/mcp
```

There is no token to paste. The first call gets a 401 carrying
`WWW-Authenticate`, the client follows it to the discovery documents, registers
itself, and opens a browser at a page with two buttons on it — **Apple and
Google, the same sign-in as the app**. Nothing new decides who you are: the same
issuers, the same audiences, the same two allowlists (`FLEETWRIGHT_AUTH_ALLOW`
and the invite list), checked by the same function `/api/session` calls.

| route | what it is |
| --- | --- |
| `GET /.well-known/oauth-protected-resource` | where the authorization server is (RFC 9728) |
| `GET /.well-known/oauth-authorization-server` | what it supports (RFC 8414) |
| `POST /oauth/register` | dynamic client registration (RFC 7591) |
| `GET /oauth/authorize` | the page a person sees |
| `POST /oauth/authorize` | the ID token comes back here |
| `POST /oauth/token` | code + PKCE verifier, form-encoded (RFC 6749) |
| `POST /mcp` | the conversation |

**The access token IS a device credential.** It is an `fwk_…` in the same list
as every phone, named "an MCP client", revoked from the same screen. That is why
there are no refresh tokens: a refresh flow would add a second kind of
credential with a second lifetime to reason about, to solve a problem this fleet
does not have.

**PKCE is required, not offered.** A request without `code_challenge_method=S256`
is refused before the page renders — along with an unregistered `client_id` and
a redirect this fleet will not use. All three are checked *first*, because a
page that collects a sign-in and then discovers it cannot deliver the result has
spent somebody's credentials on a screen that was never going to work.

**Registration survives a restart; codes do not.** A code lives five minutes and
losing one costs a second tap. A registration is what a client wrote into its own
config weeks ago, and forgetting it fails *after* a person has signed in.

### Two origins, and why they are not one setting

The remote endpoint deals with two different addresses, and collapsing them was
a **server-side request forgery**: the coordinator would issue an outbound
request to whatever host an authenticated caller put in the `Host` header, from
wherever the coordinator runs. Guests are semi-trusted here by design
([accounts.md](./accounts.md)), which is exactly the population that has to hold
against.

- **Where the client reached us** — the discovery documents and the
  `WWW-Authenticate` header. Built from the request, and it has to be: a client
  must be pointed back at the address it actually used, and a spoofed `Host`
  only ever poisons the spoofer's own response.
- **Where this coordinator sends intents** — never from a request. The Node
  coordinator uses its own listener address; the Worker uses its public URL.

Set `FLEETWRIGHT_PUBLIC_ORIGIN` when the coordinator cannot reach itself on the
address it bound to — TLS terminated elsewhere, a container with a different
internal address. Everywhere else it needs nothing.

**On a coordinator that holds several fleets, both are the fleet's own
address** ([`tenancy.md`](./tenancy.md)): the URL a client was added with,
`https://<slug>.fltwrt.com/mcp`, picks the fleet, and every URL that fleet
hands out comes from its directory row rather than from the request, which
the Worker resolved before the object saw it. The legacy fleet's row says
`https://fleet.thetech.network`, so a client added at that address keeps
working unchanged, and one reached through `bbb.fltwrt.com` is told the old
address too until the row moves. An access token is a device credential of
the fleet that issued it, and is a 401 at any other fleet's address.

The MCP server speaks to the fleet over HTTP even when the coordinator is
serving it in-process, which is what lets the same code run as a stdio binary on
somebody's laptop. That loopback is the request being protected here.

### What the remote transport costs

**`fleet_await` caps a single wait at 25 seconds** and answers "still running,
call again". A Worker request has a ceiling, and an uncapped wait is a dropped
connection — which a client cannot tell apart from a broken server.

**`notifications/message` has nowhere to go.** Streamable HTTP puts them on an
SSE stream and this transport opens none. It costs less than it sounds:
measured against Claude Code 2.1.251, notifications are not surfaced to the
model at all (see the matrix below), so the courtesy that does nothing over
stdio does nothing here either. `fleet_await` is the path that works — and did
not, until the status reply was being read correctly; see above.

### Configuring it

`FLEETWRIGHT_AUTH_AUDIENCES` already lists the applications this fleet accepts
tokens for, and the web sign-in uses entries from it rather than a second
variable that could disagree:

- **Google** — the entry ending `.apps.googleusercontent.com`, picked out
  automatically. Nothing to set.
- **Apple** — needs `FLEETWRIGHT_AUTH_APPLE_SERVICE`, and it must be a
  **Services ID**, not the iOS bundle ID sitting in the same list. Sign in with
  Apple JS answers `invalid_client` for a bundle ID and explains nothing. The
  Services ID also has to be added to `FLEETWRIGHT_AUTH_AUDIENCES`, or the token
  it mints will not verify here. Until it is set the page shows Google alone —
  an Apple button that cannot work is worse than no Apple button.

**The origin has to be registered, and this is the failure everybody hits
first.** Google Identity Services checks the page's origin against the OAuth
client, and a coordinator serving `/oauth/authorize` is an origin that client
has never heard of:

> **Access blocked: Authorization Error** — Error 400: `origin_mismatch`

Google Cloud Console → **APIs & Services → Credentials** → the Web application
client → **Authorized JavaScript origins** → add the fleet's origin, e.g.
`https://fleet.thetech.network`. Origin only: no path, no trailing slash.

It goes in **JavaScript origins, not Authorized redirect URIs.** GIS never
redirects — it hands the ID token to a callback in the page — so a redirect URI
does nothing for this error, which is the wrong turn that costs an afternoon.

The sign-in page prints its own origin in the footer for exactly this moment,
because the error appears inside Google's popup where the page can neither see
nor explain it.

**A coordinator that holds several fleets registers one origin for all of
them.** Google takes no wildcard, so with `FLEETWRIGHT_AUTH_HOST` set, the
sign-in page on a fleet under `fltwrt.com` opens `/signin` on
`https://auth.fltwrt.com`, the one JavaScript origin the web client lists, and
that page hands the ID token back by `postMessage` only to a window on the
fleet's own address, which checks it as before. Apple's web sign-in there,
on a deployment that turns it on, needs the Services ID's return URL
`https://auth.fltwrt.com/signin` as well; ours has no Services ID, since web
Sign in with Apple is not on, so this does not apply to it.
`fleet.thetech.network` is already a registered origin and keeps its own
buttons; only its browser sign-in stays there, and its GitHub and Cloudflare
sign-ins come back through the auth host with every other fleet's. Without
the auth host, which is a fork's default, each fleet's page signs in on its
own address, as above ([`tenancy.md`](./tenancy.md#sign-in-through-one-address)).
Ours has it set.

Testing against a Node coordinator on a box needs that origin registered too,
and GIS refuses plain http except on `localhost` — so reach it as
`http://localhost:8791`, not by IP.

## Reaching a temporary host

Every tool takes a `host`. It is not a protocol parameter — placement travels
beside the intent — and it is offered on all of them because **naming a box is
the only way to reach an ephemeral one**: the scheduler will not choose a runner
for you, and it belongs to whoever started it
([ephemeral-hosts.md](./ephemeral-hosts.md)).

That is the case this server exists for: hand a job to a Mac that did not exist
five minutes ago, watch it, collect the output.

### What a status reply looks like, and why it is written down here

`/status <name>` answers `{ ok, text, sessions: [record] }`. It has never
answered `{ session: … }` — and both `fleet_await` and the notification watcher
read the second shape. So an await could not see a session end: it polled to its
own timeout and said "still running" about a finished job, and the watcher
emitted nothing, ever.

It passed because `scripts/check-mcp-client.mjs` **invented the shape it was
testing against**. That is a third way that harness has lied, on top of the two
recorded inside it, and the worst of the three — the other two failed loudly. A
fake that answers in a shape the real thing does not use is a test that
certifies the bug.

Anything reading a reply here goes through `sessionFrom()` now.

**What `fleet_await` detects, precisely:** a session that has **come back to
its prompt after working** in this run (`readyAt` later than `createdAt`, both
the host's clock, and `atRest` now), one that has **ended or errored**, and one
that **needs a person**: `awaitingSince` on the reply, which says since when as
a floor (`src/fleet/host/watcher.js`), so the answer says "waiting for an
answer for at least 30 minutes" and quotes `prompt.question`. A host too old to
send `readyAt` or `awaitingSince` is waited on the way it always was, by ending
or by running out the clock.

**That third one was not true until the telemetry round.** This paragraph used
to say the code read `awaiting` "if it arrives" — and no layer of the fleet had
ever sent it. The watcher knew, raised an event, and kept the moment to itself,
so the branch was unreachable on a live fleet and passed its tests because the
fake fleet invented the key: a fourth way that harness certified a bug, and the
reason its fake now answers with `awaitingSince` and `prompt`.

## Completion: reported once, judged by you

The fleet reports one thing about completion, and it is the thing it can see:
a session **coming back to its own prompt after working**. The watcher raises
`session.ready` on that transition, the host records when it last happened for
the run of the session, and `fleet_await` returns on it. A session that never
started working never comes back, so a wait on an idle session runs out the
clock and says so, which is the right answer about a session nobody gave a
job. This used to be the loop's dead end: a finished session does not *end*,
so `fleet_await` waited out the clock and said "still running" about a job
done twenty minutes earlier, and both beta testers named it as what stopped the
product's own pitch from being achievable through the product.

What it does **not** report is whether the work was done well, or at all.
"Back at its prompt" means it stopped working, not that it did what you asked.
The first version of this document called the missing signal a fleet-side
gap; the maintainer's answer still holds for the half that is a judgement:

> you can have the MCP endpoint and documentation handed to the LLM telling it
> to kill, telling it has a 15 minute timeout unless or whatever else

**The thing driving the fleet is a model, and it can be told what it owns.** A
deadline in prose that an agent can act on beats a callback that has to be
built, and it is honest about who is deciding — the fleet says the session
came back; whether that is *done* is read off the log, by the caller.

So `initialize` returns `instructions`, which is the field MCP has for exactly
this:

```
WORK YOU START IS WORK YOU OWN.
Sessions are expected to finish within about 15 minutes. The fleet reports one
thing: a session coming BACK TO ITS PROMPT after working. fleet_await returns
on it. That means it stopped working, not that it did what you asked — deciding
it is over is still your job, and the log is the evidence.

GIVE A SESSION A TASK OR IT COMES UP IDLE. …

A MACHINE FOR A JOB. fleet_provision brings up a macOS, Windows, Linux or
Android runner; once it shows on fleet_status, fleet_start on it by name with
the task. …

  1. fleet_start with a `task` (or a `profile`), naming a host or a tag …
  2. fleet_await — returns when the session comes back to its prompt after
     working, needs a person, ends or errors, or the wait runs out. Do not poll.
  3. fleet_read_log to collect what it produced — BEFORE stopping it …
  4. fleet_stop WHEN YOU HAVE WHAT YOU CAME FOR …
```

(Quoted from `McpServer#instructions()` in `src/mcp/server.js`, abridged — that
function is the source. A task is the words of the session's first message
(protocol 7); a profile is a file on the host, listed by `fleet_profiles`,
whose content does the same. Starting with neither produces an idle REPL and an
empty log, which is the silent failure v3 and v7 were spent removing.)

`FLEETWRIGHT_MCP_BUDGET_MINUTES` sets the number, and it is **stated rather than
enforced**. A timer the agent cannot see produces a session that dies mid-answer
with no explanation; a number it was given produces one that stops on purpose.

The tools carry the reminder too, not only the preamble — a model that read the
instructions twenty tool calls ago is not reliably still holding them.

### Being told, rather than polling

> should mcp be able to notify llm a task needs help or a task is complete?

Yes, and it does — **both ways**, because they answer different halves.

The first version of this section argued that a server cannot reliably wake a
model, so notifications were not worth sending. That was the wrong bar:

> Best effort features are a real thing with documented clients that work better
> or worse or untested — the point is follow a convention.
>
> The bar is implementing the protocols and documenting which clients implement
> them correctly.

A server that stays quiet because support varies has decided on every client's
behalf. Declaring the capability is how a client that *does* support it finds
out there is something to show — and "not guaranteed" is the ordinary shape of
an MCP capability, not a defect.

| | what it is | when it is the right one |
|---|---|---|
| **`fleet_await`** | a tool that blocks until the session needs an answer, ends or errors | always works, in every client. The guaranteed path |
| **`notifications/message`** | the logging capability, emitted when a watched session changes state | reaches a client that is **not** currently in a tool call — an agent that has moved on and would otherwise never look again. A legacy client's only |
| **an MCP task** | the call itself is answered later, and the client follows it | a client that declares the extension: Claude Code in a terminal starts a turn of the model's own with the result. See [MCP tasks](#mcp-tasks-told-when-it-is-done) |

Only sessions started in this conversation are watched — narrower than `stop`,
which also reaches the person's own sessions from other devices. Watching the
fleet would mean narrating somebody else's work to an agent with no business in
it. The watcher stops when the last one ends: a timer
alive after that is a stdio server that will not exit, which a client reads as a
hung process.

**The watcher runs for a legacy client only.** The 2026-07-28 revision forbids
a `notifications/message` nobody asked for, so this server declares no
`logging` to a modern client and sends it none; it answers the call with an MCP
task instead, which is the half that was measured reaching the model. A legacy
client's `logging/setLevel` is honoured now, too: before, a client that asked
for `warning` and above was still sent every `info` line.

`FLEETWRIGHT_MCP_WATCH_SECONDS=0` turns it off. For a client that shows
notifications to the **person** rather than the model, a session finishing is a
line they did not ask for.

### Which clients implement what

**Rows say how they were established.** An untested row says untested rather
than guessing, because a support matrix whose entries are assumptions is worse
than none — it is the same manufactured confidence as a checker that silently
passes.

| | `tools/*` | `logging` (`notifications/message`) | how established |
|---|---|---|---|
| this server | ✅ | ✅ declared and emitted | `test/mcp.test.js` and `test/mcp-remote.test.js`, against the reply shape the coordinator actually sends. It emitted **nothing on a real fleet** until 1 Sep 2026: the watcher read a `session` key no layer produces, and the conformance harness invented that key — so the tests certified the bug |
| **Claude Code 2.1.251** | ✅ **verified** | ❌ **sent, and not surfaced to the model** | `scripts/check-mcp-client.mjs`, 1 Sep 2026 — three scenarios, wire captured |
| **Claude Code 2.1.346** (the pin) **and 2.1.353** | ✅ **verified**, in the 2026-07-28 revision | ❌ **never shown to the model**, solicited or not | `scripts/claude-mcp-tasks-check.mjs`, 20 Dec 2026: it asks `server/discover` first, and in a terminal follows an **MCP task** and starts a turn of its own with the result. See [MCP tasks](#mcp-tasks-told-when-it-is-done) |
| Claude Desktop | untested here | untested here | GUI: see below |
| any other client | untested here | untested here | — |

**Claude Code, measured rather than assumed:**

```
client             : claude-code 2.1.251
protocol offered   : 2025-11-25   agreed: 2025-11-25
client capabilities: {"roots":{"listChanged":true},"elicitation":{}}
tools called       : fleet_list
reached the fleet  : {"verb":"list","params":{}}
result             : "sunlit-harbor running on deb132"   is_error: false
logging/setLevel   : never sent
```

Its capability object has **no `logging`** — and rather than infer from that,
the harness measured it. The server emitted one `notifications/message`
carrying a marker; the model was asked to report any out-of-band content:

```
notifications sent: 1
tools called      : fleet_start, fleet_peek
answer            : "NONE RECEIVED — Everything that came back was a tool
                     result: `started probe` from fleet_start, and `still
                     compiling, nothing to report` from each of the three
                     fleet_peek calls. No server-initiated notification, log
                     message, or other out-of-band content."
```

**Sent, and not surfaced.** That is a fact about a client, not a fault in
either — and it is exactly why `fleet_await` is the guaranteed path and the
notification is the courtesy. On this client, today, the courtesy does nothing,
and a design that relied on it would have looked fine in every unit test.

**The first attempt at this experiment was confounded**, which is worth
recording because a confounded run that looks like a result is how a matrix
fills with confident nonsense. It let the model call `fleet_await`, whose return
value contains the same "is waiting for an answer" text the notification
carries — the model quoted it, and the run appeared to prove notifications
arrive. It proved a tool result arrives.

The fix separates the channels **by verb**: the watcher polls `status`, nothing
the model can call does, and `peek` keeps the turn alive while saying nothing.
The marker then has exactly one route to the model. Finding that also exposed a
real gap — the notification did not carry the session's `detail` at all, so the
experiment would have returned NONE RECEIVED whatever the client did. It carries
it now, which is better regardless: *"probe is waiting… It says: …"* beats
*"probe is waiting."*

**The first run of that harness found a real bug**, which is the argument for
having it. The server answered every `initialize` with a hardcoded
`2024-11-05`; Claude Code opens with `2025-11-25`, reported

```
Client.listTools() called but server does not advertise tools capability
```

and called nothing. Thirty-two unit tests passed throughout. The server was
correct in isolation and invisible in practice — a hardcoded version is not
following the convention, it is ignoring the half of the handshake that exists
to be answered. It negotiates now, and a test holds it.

## Two eras

> we should follow the mcp spec as much as possible … everywhere

MCP's 2026-07-28 revision is a different conversation from the ones before
it. There is no handshake: every request carries its version and the client's
capabilities in `_meta`, every result says what kind it is (`resultType`), and
a client finds out what a server speaks with `server/discover`. Claude Code
asks that first on stdio from 2.1.292, and until 20 December 2026 every MCP
server here answered `-32601`, so it fell back to `initialize` and nothing of
the revision was reachable. Measured on 2.1.346 and 2.1.353.

All three servers now speak both, through one file, `sandbox/mcp-wire.mjs`:
this one, the session-tree tool ([session-trees.md](session-trees.md)) and the
reverse API in the browser image (`sandbox/README.md`). One file because the
three hand-rolled loops had already come to disagree: two of them echoed any
version a client asked for, `2099-01-01` included, one read every line in turn
and the others all at once. It is in `sandbox/` because that is the one
directory all three reach, and it imports nothing, so it bundles into the
Worker too.

| | a legacy client (`initialize` first) | a modern client (`_meta` on every request) |
|---|---|---|
| what it gets | **the same bytes as before**, frozen in `test/mcp-legacy-wire.test.js` on both transports, recorded from the server before the change | `server/discover`; `resultType`, `ttlMs` and `cacheScope`; `serverInfo` in each result's `_meta`; `-32022` with the versions spoken for any other |
| tool list | name, description, input schema | and annotations: `readOnlyHint` on reads, which Claude Code runs side by side and may retry once over HTTP, and `destructiveHint` on `stop`, `forget`, `endrunner` and the rest that cannot be had back |
| `notifications/message` | the watcher, with `logging/setLevel` honoured | never: the revision forbids it unasked, and `logging` is not declared |
| `ping`, `logging/setLevel` | answered | not methods of the revision: `-32601` |
| a batch | answered, before a version is agreed or under one before 2025-06-18; refused after, as that revision removed them | refused |
| MCP tasks | never | where the request declares the extension (below) |

**On every transport and in both eras:** a line that is not JSON is answered
`-32700` with a null id, where this server used to answer nothing and leave
the client waiting; a message with no `jsonrpc` is `-32600`; and on stdio
each request is answered on its own. `bin/fleetwright-mcp` used to read a line
only once the one before it had been answered, so a client's cancel for a
five-minute `fleet_await` was not even read until the wait was over, and a
`ping` waited behind it. Now `notifications/cancelled` ends the call it names,
which answers nothing, and its polling of the fleet stops.

**Over Streamable HTTP** (`src/mcp/routes.js`): `Origin`, when a browser sends
one, must be this coordinator's own address or the request is `403`, before
anything else is read. Claude Code, the SDK client and
`scripts/check-mcp-client.mjs` send none, and are not affected. Anthropic's own
clients may send theirs, and `https://claude.ai`, `https://claude.com` and
`https://www.claude.com` are allowed by name: a claude.ai connector that said
where it came from was refused `403`. A look-alike or a subdomain is not on
the list. A modern request's `MCP-Protocol-Version`, `Mcp-Method` and
`Mcp-Name` must say what its body says, or it is `400` with `-32020`.
`Mcp-Name` is read only in SEP-2243's two forms: as it is, when every
character is printable ASCII, a space or a tab, or `=?base64?…?=` with the
markers in lower case around the name's UTF-8 in base64, which is compared as
the name it encodes. Nothing else names anything: a percent-escape, the
markers in another case, or a character a header does not carry as it is.
Reading more than the revision writes let a gateway that refuses `fleet_stop`
by its header pass `fleet_sto%70` to a server that read it as `fleet_stop`. A
method this server does not have is `404`; an unsupported version and a
missing client capability (`-32021`, an MCP task method from a client that did
not declare the extension) are `400`. The SDK client 2.5.0, pinned to the
modern revision, connects, lists and calls through that check
(`test/mcp-conformance.test.js`). A legacy request is held to none of it.

**One deliberate deviation.** The revision says an unknown tool is the
protocol error `-32602`. This server answers a tool result instead, naming
what is offered, or the setting that would offer a withheld verb
(`FLEETWRIGHT_MCP_ALLOW=…`): the sentence is the remedy, and the person who
reads it may be the one who can apply it. Recorded here, as `CLAUDE.md`
records the one rule this project does not follow, rather than left to look
like an oversight. The two sandbox servers answer `-32602`.

`test/mcp-wire-conformance.test.js` starts all three as programs, the way a
client does, and asks each the same questions.

## MCP tasks: told when it is done

> How to send a notification to the mcp caller when its requested action was
> completed?

**An MCP task**, the 2026-07-28 revision's extension for it
(`io.modelcontextprotocol/tasks`, SEP-2663). Always "MCP task" in what a
person or an agent reads, and ids start `mcpt_`, because the fleet has tasks of
its own ([tasks.md](tasks.md)) and an MCP task is not one: it is an MCP client
following one call it made.

A call answers with a handle instead of a result; the client polls `tasks/get`
at the pace the handle sets; when the work is done the result is in the poll.
What matters is what the client does with it, and Claude Code was measured
doing the whole of it, on 2.1.346 (the pin) and 2.1.353, in a terminal: the
call goes to the background at once, the CLI polls, and **when the task ends
it starts a turn of the model's own, with nobody typing, holding the
result**. See "What the pinned Claude Code does" below for the wire.

| call | answered at once, as before, when | an MCP task when | it ends when |
|---|---|---|---|
| `fleet_send` | the message was typed (`delivered`, `typed`), or the box is under protocol 36 | it has to wait in line, on a box at 36, which says which message it was | the box says it was typed, in the sentence the feed writes; or dropped, the same, as a tool error |
| `fleet_start` | refused, started idle, or the fleet chose its name | it started on a `task` or a `profile`, under the `name` the caller gave | the session is back at its prompt after working, waiting for a person, ended, or failed (a tool error) |
| `fleet_await` | the session is already decided, or sits at its prompt without having worked, which an MCP task would wait on for ever | it is still going: over the MCP task its start made, if there is one | the same |
| `fleet_delegate` | refused | it started, or `task` picks up work already handed over | the fleet task has a result, or cannot have one |

Only for a request that **declared the extension** in its own `_meta`; any
other caller gets exactly the answer it got before, which is what keeps
`fleet_await` the path that always works: `claude -p`, the Agent SDK, a
client on HTTP that takes no tasks, and every legacy client. Claude Code was
measured declaring it in an interactive terminal and not in `-p`. A modern
client is also told, in the instructions, not to wait on an MCP task a second
time.

**The words are fleet_await's.** A run's MCP task ends with exactly what
`fleet_await` would have said of the session, from one function
(`runOutcome`, `src/fleet/coordinator/mcp-tasks.js`), led by what the start
said. A start the fleet named is answered at once, as before, with the name
and the box: a handle says nothing until it ends, and those are what the
caller needs to read or stop the session meanwhile. A session that failed is a
completed MCP task whose result is a tool error: `failed` is for a JSON-RPC
error and nothing else. A message's MCP task never carries the message's
words: the coordinator never had them, and the sentence is the feed's.

**Held on the coordinator, for both transports.** The stdio server runs where
its client started it and dies with it, and Claude Code follows an MCP task
again after `--resume` only if the server still knows it. Both transports
reach the same coordinator, so it keeps them (`/api/mcp/tasks`, one row each
in the Durable Object), written before the handle is given out. Each ends on
the event the coordinator already receives (`session.ready`,
`session.awaiting-input`, `session.ended`, `session.error`,
`session.message-*`); where none came, a poll asks the box once a poll interval
with the same `status` fleet_await reads. A session its box's own list no
longer has, on a box that is connected and listing, has ended, and a run's
poll says so, and nothing about how. What cannot be read leaves it
working and says so in `statusMessage`, never a guess made final. A box
can type a waiting message before its MCP task is made; what boxes say of
messages is kept ten minutes, and an MCP task made after it is told at once.

| | how long it follows | poll every |
|---|---|---|
| a message | a day, which is as long as one ever waits; then it ends saying the fleet heard nothing of it, never that it is still waiting, and an hour to collect the result | 5 s |
| a session or a delegation | a day, then it ends saying it has stopped following, and an hour more | 10 s for ten minutes, then 30 s |
| a session-tree child ([session-trees.md](session-trees.md)) | two hours, then it ends saying so, unless the child's own end came first; a child gone from the tree's list ends it, saying the fleet cannot tell how; and an hour to collect the result | 5 s |
| a reverse API job | three hours, then it ends with the job's result or saying it is still running | 10 s |

**Whose it is.** One is made only over a session the registry lists, on that
box, that the person may act on, and a box's event ends one only when its
person may act on the session the event is about. A name nobody holds yet and
a session somebody else holds are refused in one sentence, so the refusal says
nothing about what a box holds; without that, a person could follow a name
before anybody took it, and be handed the next person's question in the
result. An admin's role, which opens other people's sessions to reading and
stopping, does not make one: an admin awaiting somebody else's session is
answered by `fleet_await`'s own loop.

**A message is its sender's.** A send's MCP task is made only for the person
the coordinator sent that message for, the intent's actor, which is who the
box records as its sender; and a box's word ends it only when it names that
person as the sender, on a session they may send to, or, naming nobody, where
they are the session's own person. That is who a drop's push tells. Managing
a member opens its sessions to be read and stopped, and is not enough.

**A session the registry no longer lists is told its end.** A session stopped,
or a box that restarted, leaves the registry on the box's next health, and the
box then says the session ended or failed, or that a message waiting for it
was typed or dropped. Whose the MCP task is was settled when it was made, and
nobody else's claim is listed, so that end reaches it. A question about a
session nobody holds reaches nobody.

**Who may poll** is the person the credential acts for, on every request, and
nobody else: knowing the id is not enough. Whether they can still see the
session is asked again on each poll. An id that is unknown, expired,
somebody else's, or names a session they no longer steer is one answer,
`-32602`, in one sentence, so it says nothing about which. A person's MCP
task is theirs from any of their credentials, as `stop` treats the sessions
they started from any device. A poll the fleet could not answer, a `5xx`, is
`-32603`, and the MCP task is still there to ask again. A client that did not
declare the extension is answered `-32021`, with the capability it lacks, on
`tasks/get`, `tasks/update` and `tasks/cancel`. `docs/security.md` has the
rest.

**Cancelling one** (`tasks/cancel`, Esc in Claude Code, or stopping it in
`/tasks`) stops following it, and nothing else: the session goes on, and a
message that is waiting still waits. The cancel is acknowledged with an empty
result, as the extension says; `tasks/get` then says `cancelled`, and keeps
saying it whatever the work does next, on all three servers. One that had
already ended keeps its result. **An end is final** on all three: the first
one an MCP task is seen to reach, its result, a cancel, or its time up, is
what `tasks/get` answers from then on, the same to the byte, until its
`ttlMs`, after which it may be unknown and is never a different end. Ending a session is `fleet_stop`, with its
rule about whose and its warning about the output, and a keypress should not
lose a container's output.

**Never `input_required`.** A session waiting for a person ends its MCP task
with the question as the box read it, as `fleet_await` does. So `tasks/update`
has nothing to take: one to a known MCP task is acknowledged with an empty
result and changes nothing. Putting the
question to the person at the client's terminal is attractive, but answering
is `answer`, which is withheld from an agent by default, and that is a feature
of its own.

**Not yet an MCP task:** `fleet_provision`. A runner takes minutes and is
watched on `fleet_status` already; it needs a "host appeared" event wired the
same way, and is next.

### What the pinned Claude Code does

`scripts/claude-mcp-tasks-check.mjs`, a step in `ci.yml`'s `checks`
([ci.md](ci.md)), runs the pinned release against the real
`bin/fleetwright-mcp` and the real coordinator core, under `-p` and in tmux,
in a network namespace with a stub model, and bills nothing. Its run on
2.1.346: what the model was sent 5.2 seconds after a `fleet_send` that had to
wait, with nobody typing (wrapped here; the stand-in box types the message
after four seconds):

```
<task-notification> <task-id>k5v52ljg7</task-id> <status>completed</status>
<summary>MCP task mcpt_pe7bfphygceubn6n2axfp7i7nq (fleetwright/fleet_send) completed.</summary>
<result> Your message to probe, which had to wait: A message of 57 bytes from
owner@example.test was typed at its prompt after waiting 4 seconds, and the
session took it. </result> </task-notification>
```

And on 2.1.353, 10.1 seconds after a `fleet_start` with a task, the same way:

```
<task-notification> <task-id>kwb4o11ga</task-id> <status>completed</status>
<summary>MCP task mcpt_no5risxeuo6m35w35vtju65k2u (fleetwright/fleet_start) completed.</summary>
<result> Started job in /work. On box. job is back at its prompt after working.
That is as much "done" as the fleet can see: it stopped working, not that it
did what you asked. Read what it produced with fleet_read_log — before
stopping it, because stopping discards the container output — and judge for
yourself. </result> </task-notification>
```

Both releases pass all eight checks; the other two quotes match these. Under
`-p` the same calls are answered at once, as before, because `-p` declares no
MCP tasks.

**Never shown to the model, on either release and in any run:** progress,
`statusMessage`, and `notifications/message`, solicited or not. Which is why
the watcher is a legacy client's only and an MCP task is the answer.

## Automating this

```sh
node scripts/check-mcp-client.mjs
```

Three scenarios, each with its own fake fleet on loopback and a tee between
client and server so the **wire is the evidence**:

| scenario | what it establishes |
|---|---|
| round trip | a tool call reaches a fleet and the answer reaches the model |
| refusal keeps its reason | a named refusal survives to the model rather than being flattened into "the tool failed" — the property the whole protocol is built around |
| notifications | whether `notifications/message` is surfaced, measured with a marker that has only one possible route |

Claude Code reported the refusal verbatim — *"deb132: claude is not logged in …
That's the entire message — an error, so no session was created"* — which is the
protocol's central promise arriving intact at the far end. Without the tee a failure is "the
model did not use the tool", which is not something anybody can act on.

**Not part of `verify.sh`.** It needs the `claude` CLI and a working credential,
and a check that fails on a contributor's laptop for want of a login is a check
people learn to ignore. Run it when the server changes or the client updates,
and paste the output into the table above.

### Claude Desktop cannot be driven this way

It is a GUI with no headless mode and no `--mcp-config`. What can be automated is
everything up to it: the config file this document tells you to write is JSON
that either parses or does not, and the command inside it either starts or does
not — both of which `check-mcp-client.mjs` already covers, because Desktop
launches the same binary the same way.

What is left is a person watching what the app does with a notification, which
is why that row says untested rather than a guess.

**A tool that blocks needs no waking.** `fleet_await` returns the moment the
session needs an answer, ends, or errors — and the return value *is* the
notification. It works everywhere, because it is just a tool call that takes a
while. That is why it stays the guaranteed path even now that notifications are
sent as well.

Both signals already existed and already wake a **person**: the host watcher
detects a session blocked on a dialog, and `session.awaiting-input` and
`session.ended` are in `NOTIFIABLE` (core.js). This carries the same two facts
to the other kind of caller.

It polls, deliberately and slowly. The alternative is a streaming endpoint on
the coordinator — a real thing to build and to keep alive through a Worker.
Asking every few seconds is unglamorous and cannot silently stop working.

**Still running at the deadline is not a failure.** Reporting it as one pushes an
agent into stopping work that is going fine.

### `fleet_read_log`, not `peek`

> fleet_readLog to read console output rather than peek

`peek` is the live pane: what is on screen now, and gone when the session is. The
`logs` verb has always also read a session's own console output — which survives
the session ending — but it was summarised as *"the last lines of a service log
on one host"*, so nobody looking for what a job printed had any reason to open
it.

`fleet_read_log` is that verb with the service half dropped and the name saying
what it does. On a runner it is the difference between collecting a result and
losing it, because the machine goes away.

### Tags pick a kind of machine

> Tag Linux or tag macOS — no ephemeral, route if available, or offer ephemeral

`tag: "macos"` finds a permanent host carrying that label. If the only match is
temporary, the refusal **names it** rather than sending work there — offered,
never chosen, because a runner has the most free capacity in the fleet precisely
because it is empty and about to disappear.

A tag travels **beside** the intent, like `host`. It cannot be a verb parameter:
adding one to an existing verb is a flag day, and an old host would answer
`bad_params` after the version handshake had already agreed. The scheduler had
this filter already — reading `intent.params.labels`, which no verb declares, so
`validateIntent` refused every call that tried to use it. Correct, tested, and
unreachable.

### Which is why `stop` is exposed

It was withheld, on the reasoning that ending work is not something an agent
should reach for unasked. That is true of somebody else's work and **false of
its own**: an agent told to clean up after itself and given no way to do it
leaves a paid-for runner idling, and the instruction becomes a lie the moment it
is read.

So the verb is exposed and **scoped in the server** to the caller's own
sessions. Two things make a session theirs: this conversation started it (the
server remembers successful starts, and forgets one as soon as it is stopped),
or the fleet records it as started by the person the credential belongs to,
from any of their devices. The second is what survives: the first is memory, and
over HTTP it is one Worker isolate's memory, which a deploy empties. When that
happened, `stop` refused two sessions the same agent had started an hour
earlier, on a runner billed by the minute, as "somebody else's". Now a name the
memory does not hold is asked about before it is refused: `GET /api/me` for who
is asking, `status` for who started it, and the stop goes ahead when they
agree. The comparison is the person's identity and not their role, so an
admin's agent is still refused the org's other work; and a coordinator too old
to serve `/api/me` leaves the memory as the only evidence, which is where this
started. A refused start does not make its name stoppable — on a fleet where
people choose names, that name is probably somebody's.
