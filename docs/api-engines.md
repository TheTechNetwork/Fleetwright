# Paid API models, and machines on a box of your own

> API-key engines as vault items, and a machine that is a container on a
> box you already have. The API-key half is built and tested with stand-ins
> only.

Before this a member ran on subscriptions: a Claude sign-in, a Codex sign-in,
a Copilot token ([engines.md](./engines.md)). A machine was one you
enrolled, a GitHub runner, or a VM on your own hypervisor
([hypervisors.md](./hypervisors.md)).

Now a member's engine may run on **a metered API key** kept in its vault,
and since protocol 25 so may a person's own, on a key in their own vault.
That spends money by the token. A machine offers every provider while it
runs OpenCode and its own settings may narrow that, and a start as a member
on a key waits for a manager's approval, which is on unless an admin turns
it off. A person may also make a machine **on a box of their
own**, out of one of that box's containers, which spends nothing and
involves nobody else ("A machine on a box of your own", below).

This is step 7 of the organization work ([ROADMAP.md](../ROADMAP.md)).

**What has and has not been run.** Nothing here has called OpenRouter or
Vercel. The provider ids and the key file are from OpenCode's own
documentation, as read on 24 November 2026; the tests run against servers
that stand in for both. No key was used and nothing was billed. The first
real run is for somebody with a key and a reason.

## An engine on an API key

### The providers

| provider | what it is | the member's vault item | OpenCode's name for it |
|---|---|---|---|
| `openrouter` | OpenRouter | `apikey:openrouter` | `openrouter` |
| `ai-gateway` | Vercel AI Gateway | `apikey:ai-gateway` | `vercel` |

A member's `opencode` engine, or a person's own, may now name a model from
either:

```yaml
engines:
  - engine: claude-code
  - engine: opencode
    model: openrouter/anthropic/claude-sonnet-5.5
```

The model is `<OpenCode's name>/<the provider's own model id>`, which may
itself contain a slash. `github-copilot/…` is as it was. Any other prefix is
refused by name. Adding a provider is a row in `API_PROVIDERS`
(`src/fleet/protocol/engines.js`) and nothing else.

### The key

`apikey:<provider>` is kept as the other engine items are: pasted by a
custodian into a member's Credentials, or by a person into their own (You ›
Credentials › Engines, since 25), sealed, listed by name and never read
back. It is checked only to be one unbroken run of printable characters of a
sane length. Nothing tries it against the provider, so Test answers that it
is not tried from the vault.

**Only a box that asks for keys is given them.** A box says so in its signed
vault request (`accepts` names `apikeys`), and it says so only while it
reports at least one provider (`health.apiProviders`, below). A box from step 4 that takes `engines` and
not `apikeys` is handed a Codex sign-in and never a key.

**On the box**, a key is kept with the member's other items and handed to a
session over its own socket, only for an engine that session's member names
on that provider, or a person's own session for an engine the person named
([engines.md](./engines.md), "Credentials"). The runner
hands it to OpenCode in that one process's environment and writes it
nowhere: in `OPENCODE_AUTH_CONTENT`, which OpenCode reads in place of its
key file, and for OpenRouter also in the variable OpenCode's documentation
names. It is not written into the member's engine home, which outlives the
session. On a box with no engine home it is written where OpenCode reads
its keys inside the session's own container, as it always was.

**A session with no key to be handed is told which of two things it is**,
in the words its turn ends with. The box holds none for the member: *"This
machine holds no OpenRouter API key for this member. To keep one: this
member's Credentials in the Fleetwright app, OpenRouter API key."* Or the
provider is not one this machine offers, whatever the vault left there
(`provider_off`), in one of two sentences, by which of two things keeps it
off. A machine admin turned it off: *"OpenRouter is turned off on this
machine, so no session here runs on its API key. A machine admin turns it
back on from this machine's page in the Fleetwright app."* Or the
operator's list on the box leaves it out: *"The operator of this machine
has not turned OpenRouter on, so no session here runs on its API key. It
is turned on in FLEETWRIGHT_API_PROVIDERS on this machine."* A box says what it holds and not what the vault keeps: a key
kept there that this box was not handed is the first sentence too. A session
on a provider the machine no longer offers is not resumed on it, nor moved
onto it at a limit, and is told so in words; one whose engine the machine
no longer runs at all is handed nothing for it (`engine_off`)
([engines.md](./engines.md), "A session of your own").

**A key is never said back.** How a turn ended is the engine's own words,
and a provider that quotes a key in its refusal would otherwise put it in a
notification. The runner takes any value it was handed out of everything it
reports or prints: the turn's ending, the agent's own words in the pane,
whole or a few characters at a time as a model streams them, and the
engine's error output, which is where a handoff note is cut from.

### On wherever OpenCode runs, and narrowed per provider

**Every provider is offered on a machine that runs `opencode`** (protocol
25). Before 25 a provider was off until a box's operator named it in
`FLEETWRIGHT_API_PROVIDERS`; now the image decides, as it does for the
engines ([engines.md](./engines.md), "What a machine reports"), and two
things narrow it:

- **the machine's own setting**, from a phone: on the machine's page, under
  *Engines*, "OpenRouter" and "Vercel AI Gateway" sit under OpenCode, and
  a machine's admins turn each off or on (`boxengines`, whose `providers`
  is the list turned off). Each row says "Runs here" or "Turned off on this
  machine"; while OpenCode does not run, it says what OpenCode's row says
  ("Not in this image", "Needs sessions in a container", "Unknown"), and
  the one thing to press is on OpenCode's row;
- **`FLEETWRIGHT_API_PROVIDERS`**, when it is set: the list a box may
  offer, and a provider it leaves out is off. Wherever `FLEETWRIGHT_ENGINES`
  is set, on a custom image or on a published one, it is still the whole of
  it, as before 25: only the providers it names, and none when it names
  none. A box set up before 25 named its engines that way, so it does not
  start billing to a provider nobody named. The machine's own setting
  applies on every image.

A box reports what is left as `health.apiProviders`, and what it turned off
as `health.apiProvidersOff` (`[]` when nothing is, `null` when it cannot
read its own setting). `apiProviders` is `[]` while the box cannot tell
which engines it runs. OpenCode itself still
needs an image that carries it and sessions in a container with the
session's socket.

**A box already on the `:engines` image** with neither variable set offers
both providers after this release. One that ran OpenCode before 25 did so
because `FLEETWRIGHT_ENGINES` named it, and it still offers no provider
until `FLEETWRIGHT_API_PROVIDERS` names one. A member's start on a key
still waits for approval (below); a person's own start uses only the
person's own key.

**The providers themselves needed no protocol version** (step 7). The
coordinator already cut a member's engines to what a machine runs. An `opencode` engine on an API provider is
kept only for a machine that reports that provider, so a box that does not
(every box from before this) is never sent one: the engine is left out and
said, or the start is refused when it was the member's only one. A box that
were sent one anyway would refuse it, as step 4's check refuses any model
that is not Copilot's.

### What it costs, and who is asked

A session on an API key reports tokens and no price, so the fleet counts it
as a session **whose cost is unknown** ([budgets.md](./budgets.md)): the
member's spend says "at least", and a budget does not see it. That is the
one place a budget is blind, so it has its own guard.

**A start as a member with an engine on an API key needs approval**, by
default, from somebody who manages that member: a new reason, `paid-api`,
beside `over-budget`, `dangerous` and `risky-work`. The setting is
`paidApi`, and unlike the others it starts **on**, because it guards
spending that did not exist before and so changes nothing for a fleet with
no API engine. An admin turns it off. It asks whenever any engine in the
member's list is on an API key, whichever machine the start goes to and
whether or not that machine runs the provider: a limit on the first engine
hands the session to the next with nobody there to ask, and the question is
about the member, which is what a manager approves.

**A person's own start on their own key is not asked about** (protocol 25).
The key is theirs and so is what it spends, as their Claude sign-in is.
`paidApi` is about a member's spending, and a session of a person's own is
not a member's.

## A machine on a box of your own

Asked for, reading the design of a machine rented from a sandbox provider:
*"why sandbox provider and not our sandboxes we built?"*, and then: *"our
own with no third party I mean both are okay but I feel like allowing to be
fully on prem plus third party is the better route"*. This makes a machine
from what the fleet already has. The rented kind is not in this release:
[ROADMAP.md](../ROADMAP.md) says where its code is kept and what it still
lacks.

### What it is

A third place a machine can be made, beside a VM on either hypervisor:
**a container on a box that is already in the fleet**, from the fleet's own
machine image. No hypervisor and no key. It is behind the same seam as the
two hypervisors, so to the coordinator and both phones it is one more
source of a machine image.

| | a VM on your hypervisor | a machine on a box of your own |
|---|---|---|
| where | your pool or cluster | a box you enrolled |
| what it is | a virtual machine | a rootless Podman container |
| the credential | a limited token the setup made | none |
| the vault item | `hypervisor:<address>` | none |
| an image | a template the setup built | one, which the box builds from its own release |
| it enrols | from a ticket in its boot data | from a ticket written into its own volume |
| its life | minutes, extended or ended | minutes, kept by the box |
| who else can read it | nobody | nobody |

### What a machine there is

The box's hub runs it, as it runs the container a sandboxed session works
in: rootless, in the same user namespace arrangement, under the same limits
on memory, processors and processes that box gives a session. Inside is
Debian, Node and the fleet's own host, which joins the fleet with the
ticket it was started with and then takes sessions like any machine.
Sessions inside it run as plain panes: the container is the sandbox, and
there is not a second one inside the first.

**The hub inside counts its sessions against the machine's own memory
limit.** A hub takes sessions while there is memory for them, and what a
container reads as available is the box's: allowed 8 GB on a box with 60
free, it would have taken sixteen sessions into the eight, and the kernel
ends a container that passes its limit, with every session in it. So what
is available is the less of what the box has and what the hub's cgroup
still allows it (`src/core/cgroup-memory.js`, cgroup version 2), and at the
limit a session is refused for memory in words, as on any full box. This
holds for any hub under a limit, a unit's `MemoryMax` included. The load
it reads is still the box's, and what its sidecar reports as its memory
is too.

**Not on a box that keeps its sessions behind an egress allowlist.** A
machine dials the fleet itself, and its sessions reach what it reaches, so a
container made there would be one that is not behind the list. Such a box
refuses to make one and says why, and it neither builds the machine image
nor offers it: an image there would be a button for something every press of
is refused. Putting a machine behind the list is not built.

It is a temporary machine like any other, so the rules for one hold with no
new code: **it holds its owner's sign-in only**, a member is never started
there, it is never chosen for work that did not name it, and nobody but its
owner starts a session on it ([members.md](./members.md), "Where").

### The image is built on the box, from the box's own release

The hub builds the image when the box's operator turns this on, from
`sandbox/machine/Containerfile` and the release that box is running, and
again when the box's release changes. So a machine runs the version its box
runs, and nothing of the fleet's is pulled from a registry. What the build
does fetch is Debian's and Node's own packages and Claude Code's installer,
as a box's own install does. A box whose operator has an image already
names it in `FLEETWRIGHT_MACHINE_IMAGE`, and the hub builds nothing.

**Nobody waits for the build.** It takes a few minutes, so it is started in
the background at the sidecar's first look and not when a person asks for a
machine. Until it is done the box offers no image, and its place on the
phone says why: it is building, or the build failed and what Podman said. A
build that failed is tried again half an hour later, not every minute.

**A release is not one shape**, so the build's context is not the release
itself. A packaged box has `lib/` with everything bundled in and no `src/`
but the web pages; a checkout has `src/` and `node_modules`, and an `apps/`
and a `.git` that have no business in an image. The hub copies the parts
that exist into a directory of its own and builds from that
(`stageMachineContext`). The image's tag is made from the bytes of the
files a host runs from, so a release that changed is another image, and the
one before it is removed once no machine uses it. It is the bytes and not
each file's size and time, because a release has no times: the packager
stamps every file 2020, and a fix that kept a file's length would have kept
the tag, and the old host in every machine. The same bytes unpacked again
are the same image, and nothing is rebuilt.

Two things that are not bytes are in the tag too, because the image differs
by them: the major of the Node the hub runs on, which is the Node the build
installs, and whether each file may be run. **A checkout's `node_modules`
is not read.** What npm installed is listed in `node_modules/.package-lock.json`,
and that one file stands for the directory, through a link when
`node_modules` is one (a second worktree's). A `node_modules` with no such
file stands for nothing: a dependency changed there, by another installer
or by hand, is the same tag and the image is not built again. A release has
no `node_modules`.

### Off until the box's operator turns it on

The switch is `own` in `FLEETWRIGHT_SANDBOX_PROVIDERS`, the one value it
takes in this release. `e2b` there is ignored, and the sidecar says so in a
line when it starts. With `own` not named the box makes no machine, reports
none and builds no image. It also needs Podman on the box, which a box that
runs sandboxed sessions already has.

A box makes these **for the people whose vault it is approved for**, and
nobody else. Those are the people who already said this box may hold their
sign-ins, and a machine on it is handed one.

At most `FLEETWRIGHT_MACHINE_MAX` run on a box at once (two unless set):
they share the box's memory with its sessions, and a box that is asked for
a third says so rather than starving the first two.

### What the driver does

The sidecar never touches Podman, so its driver
(`src/fleet/host/own-pools.js`) asks the hub, which owns the box's
containers (`src/core/machines.js`), over the loopback API it already uses:
`GET /api/machines`, `POST /api/machines`, `POST /api/machines/control`,
behind the hub's token like every route there.

- **Report**: for each person the box makes these for, one place named for
  the box (`own:<box>`), its one image once that is built, and the machines
  it made for that person, each with its state, when it was made and when
  it ends. The coordinator passes it on as a `sandbox` place marked `own`,
  and passes on no `sandbox` place that is not. A hub or a Podman that
  could not be asked is reported as not reachable, with why, and never as
  "no machines": the coordinator retires a machine that a reachable place
  no longer lists.
- **Make**: the hub is asked to start a container named for the machine
  (`vm-<12 hex>`, from the ticket), for 5 to 350 minutes and 60 unless
  said. The ticket is written into the machine's own volume first, as the
  join file a VM has, by a container that lives just long enough to read it
  from standard input. So it is in no command line, where every user of
  the box could read it, and in no environment, which Podman keeps a record
  of. The machine then starts with only the coordinator's address. A hub
  that stopped between those two steps leaves a volume with an unspent
  ticket in it and no container, so each look at the machines also lists
  the volumes and removes one that is a machine's by its name and that no
  container has. It asks Podman without forcing, and Podman refuses a
  volume a container has; the volume of a machine being made at that
  moment is left alone.
- **Extend** adds minutes to its end, as on a hypervisor, and never past
  the longest a machine lives counted from when it was made, so asking
  again and again does not keep one, and its place on the box, for ever. At
  that limit more time is refused in words. **End** stops it and removes
  it with its volume. Both are its owner's alone: to anybody else the
  machine is not there.
- **Its timer is the box's.** The hub looks once a minute while it has a
  machine and ends one whose time has run out. Who a machine is for and
  when it was made are labels on its container; when it ends is in the
  hub's state, because more time changes it. A hub that lost that state
  ends a machine by its labels, and a machine whose container stopped by
  itself (its sidecar ended, or the box restarted) is cleared away with
  its volume. A look takes an end out of that state only for a machine it
  removed itself, or one that had no container when the look began. An
  end written while a look is under way, for a machine made or given more
  time in that moment, is left for the next look.
- **Why one stopped is kept, for an hour.** A machine's log goes with its
  container, and it is the one place the machine said why. So before the
  hub removes one that stopped by itself it reads the last twenty lines of
  that log, in the order they were printed (by the time Podman puts on
  each, read as a time and not as text), and writes them to its own
  log. The last line that says something is kept for an hour and shown on
  its owner's place for this box, where that place says why it has no
  image, as *"This machine found vm-… stopped 12 minutes ago and removed
  it with its disk. Its log ends: …"*. Nobody else is shown it. Anything
  in those lines that looks like a ticket or a token is withheld before
  they are logged or kept, and so is any long unbroken run of a token's
  letters, which costs a long path or host name too. A shorter secret is
  withheld by where it stands: whatever is before the `@` of an address,
  and what follows a word that names one (key, token, secret, password),
  whole when it is written as an assignment and otherwise when it has a
  digit in it or is twenty characters or more. A secret of no known shape,
  under thirty-two characters, in neither place, is not caught. A log
  Podman could not read, or an empty one, is said as that. A machine the
  box ended, on its owner's word or when its time was up, is not said: its
  owner knows.
- **Asked first, by name.** For more time, an end or a sign-in, this
  driver is asked before a hypervisor's: the hub is on the box and answers
  at once whether a machine is its own, where a pool that is down would
  have to be waited out first.
- **Gone when the box says so.** A machine that enrolled and is no longer
  among the box's containers is retired at the box's next report, as a VM
  its pool no longer has is.
- **Hand the Claude sign-in**: as to a VM the box made, since the box holds
  it and the machine is the box's own.

### Only with a hypervisor

Some of what a VM has, a container on a box has not, and that is said
rather than faked: *"its okay to have some features only avail with a
hyprovisor"*. Refused in words, on the machine's page and from an agent:

- a network, a group or a lab of its own, and the edge router in front of
  one. It is on the box's network, as that box's sessions are;
- restart and resize;
- a console.

And two things it is not:

- **Not a second kernel.** It shares the box's, as a sandboxed session
  does. It keeps one person's work off another's and off the box, and it is
  not the boundary a virtual machine is against somebody who breaks out of
  a container.
- **Not kept.** Its disk is a volume that goes when it ends.

### What has and has not been run

In the tests, Podman is a program that stands in for it and remembers what
it was told (`test/helpers/stub-machine-podman.js`), under the real hub
routes with the real client and the real driver above them. That proves
what Podman is asked and what the fleet then says, and nothing about what
Podman does.

So CI runs the real one (`machine-image.yml`, `scripts/machine-smoke.mjs`),
through the hub's own code, twice: it builds the image from a checkout, and
from a packaged release unpacked as a box has one, which are the two shapes
a host comes in. Each time it checks the host in the image is that shape and
that a start with nothing to join is refused in words, makes a machine with
a ticket and a fleet that does not exist (`https://fleet.invalid`), reads in
its log that the hub inside started and the sidecar tried to enrol, then
lists it, gives it more time and ends it, and checks nothing is left. Then
it makes another and stops its container under the hub, and checks the hub
removes it, says how its log ended, and removes a volume no machine has.
It runs when anything the image is built from changes, the host's own code
included. It built from a checkout only, and ran only when the image's own
directory changed, which is how a path that was wrong only in a release
(the SessionStart hook's) was never seen here.

**A session is started in the machine, in both legs.** The release leg was
added for the hook's path and then started no session, so it never looked
at it. A plain program stands where Claude Code would be, with no engine
and nothing signed in: it runs the SessionStart hook the session's settings
name, as Claude Code does, and the hub inside is asked whether it heard.
A hook that names a file the machine does not have fails there. That part
was run before CI, against the hub of a packed release on loopback with no
network, both as it is and with the hook's file taken away.

**The three limits are applied where the runner will grant them.** A limit
needs the user's own cgroup controllers, which a CI job's shell does not
have, so the workflow asks for them (a manager of the user's own that
outlives a login, told to hand it memory, processors and processes) and the
smoke asks Podman before it leans on them (`--limits-if-granted`). With
them, each limit is read back out of the machine's own cgroup as the number
it was made with, and the hub inside is asked how many sessions it would
take: no more than its 4 GB leaves room for, on a runner with several times
that free. Where Podman still refuses, the run goes on without limits and
says so, as a warning on the run and a heading in the job's summary. A run
that says the limits were not applied shows nothing about them, and until
one says they were, that Podman honours them and that the hub inside counts
against one are still only read from a stand-in
(`test/cgroup-memory.test.js`).

**The limits, the step that asks for the controllers, and the session inside
a real container were written without a Podman to run them on, and have not
run until CI runs them.**

**No machine has been made on a real box, and none has joined a fleet.**
What is left unproven is the last step: a machine enrolling with a real
coordinator, being handed its owner's sign-in, and running a session.

**What the first real run found.** The ticket was first handed to Podman
as an environment file on its standard input. Every test passed, against a
stand-in, and a real Podman refused it: the hub gives a child process a
socket for its standard input, and a socket cannot be opened by path. The
ticket now goes into the volume as above, which is also better than what
was meant: it is in nothing Podman keeps of the container. The CI run
checks that with `podman inspect`.

The image's entrypoint still takes a ticket from its environment, as
`FLEETWRIGHT_TICKET`, when no join file is there. A machine started from
the same image that way, by hand or somewhere else, still has the ticket
in the environment its first process was started with, which root inside
can read. It is spent the moment the machine enrols and is worth nothing
after; a VM's ticket sits in its boot data in the same way.

## Where it shows

- **MCP**: `fleet_member`'s `engines` takes the new models; `fleet_health`
  prints a machine's API providers; `fleet_status` lists a box's own image
  among the machine images, marked as one of the person's own machines;
  `fleet_budgets` says whether a paid engine needs approval.
- **Both phones**: API keys under a member's Credentials, offered for the
  providers its engines name; and since 25, for a person with no member
  record, "OpenRouter API key" and "Vercel AI Gateway API key" under You ›
  Credentials › Engines, beside Codex and GitHub Copilot; the two providers'
  rows on a machine's page; the OpenCode model field accepts the new
  prefixes and says what each bills to; Approvals' settings gain the
  switch. A box of your own is a row under Machines › Hypervisors titled
  with its name and *One of your machines*, its machines under *On one of
  your machines*, never said to be readable by anybody else, with why it
  offers no image yet while it builds one, and with the line that a
  network, a lab, a restart, a resize and a console need a hypervisor. The
  same line says, for an hour, that a machine of yours there stopped by
  itself and how its log ended; neither phone changed for it. Before the
  first key kept for OpenCode on a phone, the phone says once what happens
  to it, in the confirmation a Copilot sign-in shares: billed by its
  provider and counted by no budget here, and ended by revoking it there
  ([engines.md](./engines.md), "Before the first sign-in on a phone").
- **The signing page**: the same API keys. A box of your own has no item:
  there is nothing to keep.
- **The API**: `GET /api/hosts` marks a place, an image and a machine with
  `own` ([openapi.json](../openapi.json)).

## What it does not stop

- **A key is a spending limit set somewhere else.** The fleet does not know
  what a key may spend. Set that at the provider.
- **A budget does not see an API key's spending**, as above. The approval
  is the guard, and an approval is one start.
- **Nothing guards a person's own key but the provider.** A person's own
  start is not asked about, so what their key may spend is the limit they
  set at OpenRouter or Vercel, and nothing in the fleet counts it.
- **A key in a vault is a copy.** Whoever pasted it still has it.
- **A machine on a box is a container, not a second computer.** It shares
  the box's kernel. And it is made by whoever the box is approved for, on
  that box's memory: the cap is how many, and the three limits are how much.
- **A box behind an egress allowlist makes none**, as above, and that is
  a refusal and not a guard somebody could turn off.

## Tests

`test/api-engines.test.js` (the providers, the model rule, which credential
an engine runs on, what a machine is sent), the API-key tests in
`test/engines-run.test.js` (the runner staging a key for a stand-in
OpenCode, and no engine started for a member with no key on the machine),
`test/api-engines-coordinator.test.js` (a start cut to a machine's
providers, the box from before this, the `paid-api` approval and its
default), the key items in `test/vault.test.js` (kept, never read back,
only to a box that asks for them; and a `sandbox:` item kept before this
release, which can be forgotten, is not kept anew and is given to no box),
the new lines in `test/mcp.test.js` and `test/budgets-mcp.test.js`, and
`test/api-engines-in-apps.test.js`.

For a machine on a box of your own: `test/machines.test.js` (the hub: the
build from either shape of release, in the background and never waited
for; the ticket into the volume from standard input, in no command line
and no environment; the cap; the box's clock; more time and end; a volume
a making left behind; a machine that stopped by itself and how its log
ended, with no ticket or token in what is kept; what is refused in words;
the API with its token), `test/own-pools.test.js` (the driver over the
real hub routes: off unless named, a place per approved person, the image
offered once built, the sign-in sealed to the machine's key and to no
other, a stopped machine said on its owner's place and nobody else's, a
hub that cannot be asked, and its place behind the one seam), `test/machine-image.test.js`
(the entrypoint run for real against stand-ins for the hub and the
sidecar), `test/own-coordinator.test.js` (marked `own`, named for the box,
why it has no image yet, retired at the box's next look and not when the
box could not look), and the on-box case in
`test/mcp.test.js`. And `test/cgroup-memory.test.js` for the memory a hub
under a limit may still take.
