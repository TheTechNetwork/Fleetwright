# Hosts that are expected to vanish

A CI runner is a host with a job and a clock: it enrols, works, and is
destroyed. Every default the registry has is built for a real box that might
come back — and each of them is wrong for a runner in a way that *accumulates*,
one corpse per build.

**This does not replace permanent hosts, and is not meant to.** Self-hosted
boxes on Linux, macOS and Windows stay the backbone: they hold conversations
across days, they can reach internal resources, and they are where the long
sessions this product exists for actually live. An ephemeral host is for work
that needs **no internal access and no persistence** — build this, test that,
verify it compiles on a platform nobody owns. Deciding which is which is the
whole point of keeping them distinct rather than making all hosts temporary.

## What the framework changes

**Ephemeral is decided when the pin is minted**, not claimed by the host. A host
that could declare itself permanent is a host that never gets cleaned up, and
the pin is already the thing that authorises admission — so it is the right
place to say what is being admitted.

**Placement is opt-in.** An ephemeral host is never chosen for you. It has
plenty of free capacity, being empty, which is exactly why capacity must not be
what selects it — ordinary work placed there is lost when the job ends. It stays
reachable for reads, listable, and addressable **by name** through the placement
preference. A fleet whose only matching hosts are temporary refuses and says so,
rather than quietly starting work that will disappear.

**Naming one is its owner's.** Placing work by name used to skip the owner
check that placement by capacity makes, so a member who read a runner's id off
the host list could start a session on somebody else's machine. Now a named
temporary host takes work only from the person it belongs to, and anybody else
is told it is somebody else's (`scheduler.js`, `place`).

**Not only runners.** A machine cloned from a person's own hypervisor is the
same kind of host, admitted by a VM ticket rather than a GitHub job
(`docs/hypervisors.md`, "Machines from your pool"). Its first health frame can
arrive before it can take work, so a session held for it waits for the next
frame instead of being dropped. And it is gone when its pool no longer has
it: the box holding the pool removes it at its end (`docs/hypervisors.md`,
"It ends on time"), and the next look that box reports, of the pool it was
last listed on, reached and showing its pools and without the machine, retires
it on the spot (`core.js`, `#retireMachinesGone`), as does its socket dropping
after such a look. It used to sit under Machines as "not reporting" for the
ten minutes below, with nothing to say. A look is believed only from a box
that may act for the machine's owner, of a pool it reports as reached with
its pools showing (a pool Xen Orchestra has lost lists no machines either),
and never of a machine still connected; one no box has listed since the
coordinator came up waits the ten minutes as before.

**A disconnect takes it off the list, and a goodbye retires it.** For a real
box, `disconnect` keeps the entry: it may come back, and its last known sessions
are the best guess about where a `resume` would land. A runner's row goes at
once, because one corpse per build is not a fleet — but its key stays, because
a dropped socket is not a finished job. A runner closes with code 1000 only as
it shuts down, and that retires it on the spot (`core.js`,
`ephemeralHostRetired`); any other close is a drop, and the runner dials back
on the key it enrolled with. One that never does is retired by
`retireStranded` ten minutes later.

**A drop is remembered for those ten minutes.** A macOS runner mid-build,
starved by `xcodebuild`, dropped its socket and dialled back two minutes
later. In between the fleet answered "not a host this fleet knows" about it
and "No host reports a session named duo-sim" about the session it was
running — both false. The registry now keeps a dropped runner, with what it
last reported, for `DROPPED_TTL_MS` (`registry.js`): it is not listed, but a
verb on one of its sessions is told the box *dropped its connection 93s ago
and has not dialled back; a temporary host keeps its key and usually
returns*, naming it for new work says the same, and the event ring records
`host.dropped` and, when it comes back, `host.returned`. A goodbye or a
retirement removes it from that memory as well.

**The key goes with it.** Otherwise the registry stays clean and the enrolled
list fills up instead: one dead key per job, for ever, each of them a credential
that would still be accepted if the private half ever leaked out of a build log.

## Running one: `.github/workflows/ephemeral-mac.yml`

> **Superseded, not removed.** This file still works and is the macOS runner
> this repository can start for itself. The four-platform version a fleet
> dispatches lives in [`Fleetwright-Runners-Template`](https://github.com/TheTechNetwork/Fleetwright-Runners-Template)
> and a repository of its own is made from it — see
> [runner-central.md](./runner-central.md).

`workflow_dispatch`. Set the `FLEETWRIGHT_RUNNER_TOKEN` repository (or
organisation) secret once, dispatch the workflow, and a macOS runner joins the
fleet for as long as you asked for — `enrol-actions` presents GitHub's own
OIDC token to prove which repository the run belongs to, and the stored token
only *names the owner*; it cannot admit a machine on its own.

**A pin is the fallback, not the path.** The optional pin input exists for a
coordinator with no Actions repositories configured (`FLEETWRIGHT_ACTIONS_REPOS`
unset): mint one in the app (Machines › Add a machine, marked ephemeral) and type it
into the dispatch. It lasts ten minutes, is single-use, and is minted by a
person looking at what they are doing. There is still no credential in this
repository that can admit a machine — that property moved from "the pin is
typed" to "the OIDC token does the admitting", and held.

### The credential, and why it is an API key

The first version of this said the host arrives with no Claude account and
somebody connects one from the app. That is true of a permanent box and useless
here:

> the concept of runners is MCP hands something off to the runner, watches it,
> and gets output — so user input doesn't work

**A host that needs a human to become useful is not a runner.** There is nobody
at the other end to open a login page and paste a code back, and a design that
requires one has quietly turned an automation surface into a second interactive
box that happens to expire.

So an ephemeral host authenticates with `ANTHROPIC_API_KEY`, from a repository
secret. That is the credential designed for this shape: no browser, revocable on
its own, billed separately, and scoped to one thing rather than being an account
login. (Or, for a person who chose it, with a `claude setup-token` they
deposited for their own runners — made for exactly this, no browser either,
and handed only to runners they started: `runner-central.md`, "Your Claude
login on a runner".)

**It does not break the no-shared-credentials rule**, and the distinction is
worth being precise about rather than waving at. That rule is about somebody's
Claude *account* travelling to a machine or a person who should not have it.
An API key is not an account login: it can be turned off without touching the
account it belongs to, its usage is visible separately, and it admits nobody to
anything except the API. What would break the rule is copying
`accounts/<email>.json` to a runner, and nothing here does that.

**Usage bills to the API account, not to a subscription.** Worth knowing before
running many of these.

It works because credential seeding lives inside `if (cfg.sandbox)` — an
unsandboxed session inherits the environment of the process that started it, so
a key in the job's environment is a key in front of the CLI. No linked account
is involved at any point.

**And the CLI asks before it will use one.** Started interactively with
`ANTHROPIC_API_KEY` set, Claude Code draws *"Detected a custom API key in your
environment. Do you want to use this API key?"* with **No (recommended)**
focused, and waits. Nothing answered that on a runner, the watcher did not know
the dialog, and a session sat at it for the whole of its minutes looking idle —
which read, from the outside, as "the API key does not work". The hub now
answers it the way the person who set the key would: it writes the approval the
CLI itself records (`customApiKeyResponses.approved` in `~/.claude.json`, keyed
by the key's last twenty characters) at startup, and marks the box onboarded,
because a box with a key is authenticated. The watcher also knows the dialog
now, so if it ever does appear it is reported as *waiting* rather than *idle*.
`src/core/trust.js`.

**No sandbox.** Rootless podman on a macOS runner is a Linux VM inside a VM,
slow where it works at all — and the sandbox protects a machine that persists.
This one is destroyed in an hour by something more thorough than a container.

**The job ending is the disconnect.** The sidecar runs for the requested time
and is then asked to stop, so it closes its socket and the coordinator retires
the entry and revokes the key. There is no cleanup step to remember, because
exiting normally IS the cleanup.

**A simulator boot is the heavy phase, and the fleet says so.** Measured three
times on GitHub's standard `xcode-27` runner (3 cores, 7 GB): building a small
SwiftUI app takes 40 s; booting the iPhone Duo simulator takes four to six
minutes with the 1-minute load average between 500 and 700, whether or not the
device was erased first and whether or not crash sampling is running —
`diagnosticd`, in the host and inside the simulator, is the top consumer, and
nothing reaches it. Opening the Duo in DeviceHub adds another four minutes at
a load of 700. Idle afterwards the box settles to a load of 13 to 37, the
session manager answers, memory is fine, and one app launch takes it back to
50. During a boot the session manager cannot answer the sidecar, so the
health frame says `session manager unreachable: … — overloaded: 1-minute load
519 on 3 cores; on a Mac that is what a simulator boot looks like, four to
six minutes, and it answers again after`, and the coordinator carries that
sentence into its "busy" refusal, so an agent waiting on a session there reads
what is happening rather than a timeout. The frame also carries `cpus`, so a
load means something. The cure is a larger runner (`-xlarge`, where whoever
pays allowed it) or a permanent Mac; priority, erase and crash-sampling
settings do not move it.

## Enrolling with no pin: the job proves what it is

`fleetwright-sidecar enrol-actions`, and the workflow needs one line:

```yaml
permissions:
  id-token: write
```

GitHub mints a short-lived token for that job naming the repository, the
workflow file and the run. The coordinator verifies it with the same machinery
it uses for a sign-in — different issuer, and an allowlist of **repositories**
rather than people, because the subject is a job and not a person.

**This beats a stored secret on every axis that matters.** A credential in CI
that can enrol a host is readable by every workflow in the repository, survives
the job, and cannot say which job used it. A token from this issuer expires in
minutes, names the run, and cannot be exported from the job that asked for it.

`job_workflow_ref` is the claim people skip. `repository` alone means *any*
workflow there can admit a host, including one added by a pull request — so
`FLEETWRIGHT_ACTIONS_WORKFLOW` pins the file that is allowed to.

**The host id is derived, never accepted.** A job that could choose its own name
could choose a permanent host's, and re-enrolment replaces a key.

```
FLEETWRIGHT_ACTIONS_REPOS     owner/repo,owner/other   (empty means nobody)
FLEETWRIGHT_ACTIONS_WORKFLOW  owner/repo/.github/workflows/runner-macos.yml@,
                              owner/repo/.github/workflows/runner-linux.yml@
FLEETWRIGHT_RUNNER_REPO       owner/repo               where `provision` dispatches
FLEETWRIGHT_RUNNER_LARGE      1                        larger machines from it (unset: refused)
```

**The workflow pin is a LIST**, and became one when a runner repository grew
one file per operating system: pinning one of four means the other three cannot
admit a host, and pinning none means any workflow there can. A single value
still works and means a list of one, so no deployment's configuration changed
underneath it.

Both are **operator** decisions — which repositories may admit machines at all —
and change about as often as the fleet gains a repository. There is deliberately
no per-person configuration here: a fleet where each new user needs a coordinator
deploy before they can have a runner is not the thing being built.

## Whose runner it is

> Since they are ephemeral they belong to the user whose token started em

Several people may want a runner at once, and they are **not interchangeable**:
each exists because somebody asked for it, for their job, and costs them money
while it lives. Somebody else's runner is not spare capacity — it is a machine
that vanishes when a job you cannot see finishes.

So an ephemeral host records an owner, derived from whatever admitted it and
never claimed by the host:

**Two different questions, answered by two different things:**

| | what proves it | what it costs if it leaks |
|---|---|---|
| is this a real job in a repository we allow? | the OIDC token GitHub mints for the job | nothing — it expires in minutes and cannot leave the job |
| whose runner is it? | a **claim**: an ordinary enrolment code, minted in the app | somebody can give a fleet member a free Mac. Not: put a machine in the fleet |

That split is the point. The code stops being what admits a machine — GitHub's
token does that, cryptographically, before the claim is looked at — so it is no
longer an admission credential at all. It is a name tag.

**A claim is required.** An unowned temporary host is one everybody sees and
nobody is responsible for, and "I cannot tell whose this is" is not the same fact
as "it belongs to nobody".

**The claim is a stored secret now, `FLEETWRIGHT_RUNNER_TOKEN`** — safe to
store precisely because it names an owner rather than admitting a machine;
GitHub's OIDC token is what does the admitting.

**And the fleet dispatches the run itself now**, which is the step this
paragraph used to end by wanting — see [runner-central.md](./runner-central.md).
It does not do it with an installation token, which would need the private key
this project has nowhere to put: it does it with **the asking person's own
GitHub App token**, already stored on a host and already renewed there. That
answers the ownership question before the job exists, so the claim a dispatched
run carries is a **single-use ticket** minted at that moment rather than a
reusable secret. The stored token stays for runs somebody starts by hand, and
both are first-class.

Placement then skips other people's runners entirely, and a fleet whose only
match is one of them refuses with that reason — not `at_capacity`, which is what
it said before about an entirely empty machine.

Ownership does **not** make your own runner a default target. It is empty, so
capacity would choose it every time. Name it.

Permanent hosts have no owner and should not: a box is the fleet's, and one
person owning it would mean nobody else could work.

## What still has to be true for the Actions case

- **A unique host id per run.** Two jobs sharing one identity is the clone bug
  in a new costume, and we have paid for that lesson once already. `run_id` and
  `run_attempt` are both needed — a re-run reuses the id. **Done:**
  `FLEETWRIGHT_HOST_ID: gha-mac-<run_id>-<run_attempt>`.
- **A credential that admits, or one that only names.** The question was which
  credential CI holds, because admitting a machine is not something a workflow
  edit should be able to do. **Answered by OIDC:** GitHub's own job token
  proves which repository the run belongs to, and the stored
  `FLEETWRIGHT_RUNNER_TOKEN` only claims an owner. Nothing in this repository
  can admit a host; the fallback pin, when used, is still typed by a person.
- **The session cannot outlive the host.** `resume` is pinned to the box holding
  the volume, so when a runner goes, its sessions are gone. That is correct and
  needs saying out loud rather than being discovered.

## Sending a session on a runner a message

`send` (protocol 34) works on a runner, and a runner is the case it had to
be built for twice.

A session on a runner runs outside the sandbox, so it reports no lifecycle
hooks: nothing tells the hub when a turn begins or ends. There the screen is
the only witness. The hub reads it for a resting prompt, reads it again two
seconds later, types, and takes the session's screen moving as the sign it
took the message. That path is what `test/send-pane.test.js` runs, on a real
terminal with no hooks at all, and what `scripts/claude-send-check.mjs` runs
against the pinned Claude Code in its first kind of session.

A runner's API key cannot open Remote Control, so until 34 a session started
there with no task could be given none. It now says so: "it sits at its
prompt until it is sent a message".

What is not proven without real hardware: a send to a session on an actual
`gha-…` runner through GitHub's network, and Claude Code on macOS, where the
check has only run on Linux.

## What it is not for

A runner is capped (six hours, no persistence, and Apple's licence still governs
what may run on their hardware). It is right for a build and wrong for the
long-lived session this product is otherwise about. If a piece of work needs to
reach something inside your network, it wants a permanent host — that is not a
limitation of this feature, it is the line that makes the feature safe.

**What a runner's session leaves behind.** The machine is destroyed with
everything on it, so work survives only where it was pushed. Two things push
it without anybody watching: the [archive](./linked-repos.md#the-archive), a
copy of the console, the conversation and a patch in a private repository of
the person's own; and [checkpoint commits](./checkpoints.md), which commit the
session's checkout to a branch of its own repository on an interval, when
the start asked for them. A runner takes one more checkpoint when a session
comes back to its prompt and when the machine is told to end, and a job
killed hard still loses what happened since the last one.

## What this still does not do

The credential was the blocker. The interaction model is the remaining half, and
it is worth writing down before it is built rather than discovered:

**A session here is still an interactive one.** `start` opens `claude` in a tmux
pane and the fleet reads that pane. For hand-off-and-watch, the shape wanted is
closer to `claude -p`: give it the work, let it run, collect the output, know
when it is finished. `peek` reads a pane and `answer` types into one; neither is
"tell me when this is done".

**Completion is reported, as the return to the prompt.** A runner session that
has finished its work used to look exactly like one sitting idle. The watcher now
raises `session.ready` when a session comes back to the CLI's prompt after it was
seen working, and the coordinator pushes it for every session on a temporary
machine — see [runner-central.md](./runner-central.md#what-this-does-not-solve).
It says the session stopped working, not that it did what was asked; that is
still the log's to show.

**MCP is where this landed** — see [`mcp.md`](./mcp.md). The intent protocol
was already the right shape for it (fixed verbs, typed parameters, structured
replies), and the MCP server is a thin adapter over `/api/intent` rather than
new architecture. `fleet_start` on a named ephemeral host exists,
`fleet_await`/`fleet_read_log` cover watching and collecting, and
`fleet_provision` now asks for the machine as well — so the whole loop is verbs
a session can reach rather than a browser tab somebody has to open, and
`fleet_await` returns when a session comes back to its prompt.
