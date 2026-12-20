# Task at start

The highest-ranked thing in either beta report. **Decided and shipped in v3** —
the reasoning is kept in full below, because the decision was a judgement about
when to spend a coordinated release and that is worth being able to re-read.

## v34: a message for a session that is already running (19 Dec 2026)

v7 let a session be started on words and kept the last line: nothing typed
into one that is already running. The owner asked for that line to move, on
19 December 2026, in these words:

> Today there's no way to give a running session new instructions.
> fleet_start takes one task, and answer only picks a numbered option. Add a
> fleet_send verb (and matching MCP tool) that types a text message into a
> running session's prompt, as if a person typed it.
>
> - Only the session's owner, or someone with a delegation that covers it,
>   can send. Same signing rules as start.
> - If the session is mid-turn, queue the message and deliver it when it next
>   returns to its prompt. Don't interrupt a running tool call. Add an
>   optional interrupt: true that sends Esc first.
> - Return whether it was delivered immediately or queued, plus queue
>   position.
> - Max length the same as task (8000). Log every send in the session's event
>   log with who sent it.
> - Works on ephemeral runner hosts too.

That overturns `plan.md` §4 for a running session, and `security.md`
SEC-PROTO-3.1 for one verb. It was the owner's decision to make, and it is
recorded here as theirs. What follows is what was built, and the two limits
it was built inside.

**The verb.** `send { name, text, interrupt? }`, protocol 34, MCP tool
`fleet_send`. `text` is raw, as a task is, up to 8,000 bytes, and is words and
line breaks: a tab, a carriage return or an escape is refused before it
leaves the coordinator, and again at the machine's own door. A machine under
34 is refused by name (`host_outdated`), never handed a send it would not
know.

**Whose session.** The person it belongs to, and nobody else: the one who
started it, or for a session that runs as a member, somebody the minter lists
as able to start as that member. An admin can read and stop another person's
session and cannot type into it. The coordinator refuses first (`not_yours`);
the machine refuses again from its own record of the session, whatever its
signing mode, because the coordinator is the party a machine does not have to
believe.

**Limit one: signed as a plain start is.** `send` is carried under the rule a
plain start is carried under, not a stricter one of its own. A machine that
takes only signed work takes a signed send or one under a grant; a machine
that takes unsigned work, which includes a temporary machine from a
hypervisor that holds no key list, takes an unsigned send from the session's
own person as it would take their start. The owner's words were "same signing
rules as start", and a rule that required a signature everywhere would have
made the feature unusable on exactly the machines the last bullet names.

**Limit two: an MCP client sends only under a grant of its own.** The grant a
phone keeps for an MCP client does not name `send`. A second grant names that
one verb and nothing else, and it is signed only when its switch, "Send
messages to my sessions" under An MCP client, is on. The switch is off each
time the page opens. On a machine that checks signatures, an MCP client
without that grant is refused, and the refusal says where the switch is. On a
machine that takes unsigned work, an MCP client's send is taken as its start
would be: the switch is enforced where signatures are, and nowhere else.

**When it is typed.** At a resting prompt, and only there. Never into a
permission dialog or a question, where a digit is an answer; never while the
session works; never over words somebody is typing. A message that cannot go
in waits in a line of at most eight, is typed one a turn when the session is
back at its prompt, and is dropped after twenty-four hours, or when the
session stops, or when the machine's hub restarts, or when the session is
handed to an engine that would not read it as the words sent. A dropped
message is said to be dropped, in the session's events and to its sender's
phone, and to the session's person's when that is somebody else
([`push.md`](push.md)). The words
are held in memory only, so nothing can be typed late or twice.

**What comes back.** One of three words. `delivered`: the session confirmed
it took the message, by its own hook where it has hooks and by its screen
where it has none. `typed`: the keys went in at a resting prompt and nothing
has confirmed it yet; it is not typed again. `queued`, with a position and
what it waits for.

**An interrupt** presses Esc only while the session is working. At a dialog,
Esc would answer the question, so the message waits behind the answer, first
in line. At a resting prompt Esc opens the CLI's rewind, so none is sent. Esc
is sent once, never twice.

**What a message may not be.** For Claude Code, one whose first character is
`/` or `!`, or whose last is a backslash: the first runs one of the CLI's own
commands, the second runs a shell command with nobody asked, and the third is
not sent at all. Each is refused in words that say why. There is no list of
allowed commands.

**Other engines.** A Codex or OpenCode session collects its messages whole
over its own socket and can be stopped mid-turn (`engines.md`, "A message
for a running session"). In a session image from before this, it takes one
line of at most 4,000 bytes through its pane and cannot be interrupted, and
says so.

**What is written down.** Every send, in the coordinator's events with who
asked and how many bytes. What became of it, in the session's events, with
who sent it. Never a word of the message, in any record, log or event.

**What it widens** is in `security.md` §4.1 and §6.3: a compromised
coordinator can type into a running session on a machine that takes unsigned
work, where before it could only start one.

## v7: the words travel too (4 Oct 2026)

v3 answered the tester with profiles, and kept the rule that the coordinator
may name one and never carry one. That held for permanent boxes, where somebody
with a shell can write a profile. It did not hold for the case the tester
quoted — "hand a job to a Mac that did not exist five minutes ago" — because a
runner is minutes old and has no profiles. Every session started on one came
up idle, nothing in the fleet could give it work, and the phone could only
offer a Remote Control link a runner's credential cannot open.

The owner's call, given three options (task text on runners only, profiles
read from the runner repository, or task text everywhere): **task text
everywhere.**

- `start { task }`: the session's first message, raw so its lines survive, up
  to 8000 bytes, either a task or a profile. Protocol 7.
- A host older than 7 is refused rather than handed a start without its task.
  Dropping it would start the idle session this exists to end, with a reply
  saying it started.
- A start held for a new runner carries its task to the runner's first health
  frame, so New session on a phone and `fleet_provision` then `fleet_start`
  from an agent both hand a fresh machine its job.
- The record keeps `tasked: true` and none of the words, so the phone hears
  when a job handed over comes back, the way it does for a profile.
- **What it widens** is in `security.md` §4.1: a compromised coordinator can
  now write an unattended session's instructions, on any host.
- **What it still does not open:** text into a session that is already
  running. `answer` still takes an ordinal, for the staleness reason below.
  *(Opened by v34, above, on the owner's decision of 19 Dec 2026. `answer`
  is still an ordinal.)*

## What was wrong

`fleet_start` took a `brief`. It was stored and never delivered — the session
came up as an idle REPL. So the loop the MCP server's own instructions teach
(start → await → read_log) produces an empty log, an idle prompt, and **no
error anywhere**, which is the worst shape a failure can have.

The tester's summary, which is sharper than a bug report:

> "The product's own MCP pitch — hand a job to a Mac that did not exist five
> minutes ago, watch it, collect the output — is not achievable through the
> product."

They read `docs/plan.md`'s argument against free-text input and answered it
rather than being talked round:

> The never-build argument is strongest about *mid-session* free text —
> answering a question the model asked twenty minutes ago, blind. A prompt
> supplied **at creation, before the session exists**, has none of the
> staleness problem.

That distinction is real. `answer` refuses free text because a stale reply
reaches a live agent at an unknown moment. A prompt at creation reaches nothing
that exists yet.

## What is already decided

`docs/wanted.md` settled the security half before this came up, and it holds:

> **The coordinator may NAME a profile; it may never CARRY one.**

Injected text is instructions to an agent with root in a container. A
coordinator that chooses the content writes that agent's instructions, which is
a much larger capability than the verb set — the `reply { text }` argument in
different clothes. The content lives on the host; the intent selects among
things the host already has. `start` already takes a bounded `enum` for `mode`,
so the shape has precedent.

**Nothing below revisits that.** It is the delivery that needs deciding.

## The decision: v3, taken 2 Sep 2026

> "And screw it we can v3 it"

`start { profile }` needs a **new parameter on an existing verb**, and this
project's rule is explicit: adding a verb is free because an old host answers
`unknown_verb`, while adding a parameter is a **flag day** — an old host answers
`bad_params` *after* the version handshake has already agreed. `title` and
`brief` cost a version bump for exactly this reason.

It is not hypothetical. A beta tester met a host two releases behind that
refused `fleet_files`, on this fleet, this week.

The three ways, and they were not equivalent:

| | Cost | Objection |
|---|---|---|
| **`PROTOCOL_VERSION = 3`** ← taken | A coordinated release of coordinator, Worker and every host | The honest one, and the expensive one. v2 was done this way |
| **A new verb** (`launch`) | Free — an old host answers `unknown_verb` | Two verbs that mean "start a session", diverging forever |
| **Host-side default only** | No protocol change at all | Does not solve it: every session gets the same profile, and the ask is per-session |

The middle one was tempting and wrong: `start` and `launch` would accumulate
separate parameters, and the second one exists only to dodge a version number.

`profiles` shipped in the same version, and it is the free half — an old host
answers `unknown_verb` to it. It is here because a `profile` you can only name
by guessing is not a feature.

**The apps are not part of this flag day.** `PROTOCOL_VERSION` is the
coordinator↔host contract; a phone speaks HTTP to the coordinator and is
unaffected by the number. Hosts first, then the coordinator — a v3 host answers
`unsupported_version` to a v2 coordinator and vice versa, so the window is
loudly broken rather than subtly wrong.

## What shipped

- **A host-side profile store**, `src/core/profiles.js` — `<name>.md` files
  under `FLEETWRIGHT_PROFILE_DIR` (default `/var/lib/fleetwright/profiles`). Content
  never crosses the wire. The name charset has **no dot**, so `..` cannot be
  spelled, and the resolved path is compared to the directory anyway.
- **`start { profile }`** as a bounded name, **refused** when the host does not
  have one — with the refusal listing what it does have, which is what the tag
  refusal already does well. Starting idle when a profile was asked for would be
  the `brief` failure a second time, deliberately.
- **The prompt delivered at creation**, as the CLI's own final positional
  argument. Never typed into a live pane: `sendKeys` would race the TUI's
  startup and put the text through tmux's key parsing.
- **`profiles`**, a read verb, so the list can be asked for rather than guessed.
- **`fleet_start` says which of the two things happened**, every time. "Started"
  reads as "working" either way and only one of them is.

The last of those did not wait on the decision and shipped a commit earlier.

## What this deliberately did not open (until v7)

*Superseded at start by v7, above, and for a running session by v34, on the
owner's decision of 19 Dec 2026. Kept as the record of what was decided
before either.*

There is still **no way to send text into a session** — at start or later. The
set of things a session can be started with is exactly the set of files on that
host, and enlarging it needs a shell on it. That is the bound, and it is the
same one `docs/wanted.md` set before any of this was built:

> **The coordinator may NAME a profile; it may never CARRY one.**

## Status

**Done.** [#325](https://github.com/TheTechNetwork/Fleetwright/issues/325) for profiles; `start.task` in protocol 7; `send` in protocol 34.

