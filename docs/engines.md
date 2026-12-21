# Engines: what runs a member, and what happens at a limit

> Each member can have several engines. When a member hits a limit, its next
> engine continues from a handoff note on the same branch.

Before this a member had one engine, Claude Code, and a session that ran into
its account's limit stopped where it stood. Nothing said why, and nothing
picked the work up.

Now a member's `engines` is an ordered list. A session starts on the first
one this machine has. Every engine reports the end of a turn the same way,
and when a turn ends on a limit the box writes down where things stand and
starts the member's next engine in the same workspace.

This is step 4 of the organization work ([ROADMAP.md](../ROADMAP.md)). Choosing
the member is step 5, budgets step 6, and engines paid for by an API key
step 7. **A machine runs only the engines it reports.** Since protocol 25
the session image decides what a machine can run and the machine's own
settings may narrow it ("What a machine reports", below). No machine reports
`codex` or `opencode` until its sessions run in an image that carries them,
so a fleet that changes nothing runs as it did, with one exception said
there: a box already on the `:engines` image now offers both engines with
nothing more set.

**Every person may run every engine, on their own sign-in or key.** Before
25 an engine was something only a member's record could name, and only an
admin or a manager files members, so Codex and OpenCode were an admin's to
hand out in practice. Now a person starts a session of their own on any
engine a machine runs and signs that engine in for themselves, and what they
sign in or keep is used for their own sessions and nobody else's, as their
Claude sign-in is ("A session of your own", below).

**What has and has not been run.** Four different things, and which one a
claim on this page rests on matters.

*Against stand-ins, in every test run.* The two adapters, the runner's
sign-in mode and the box's side of it are tested against stand-ins that
speak each engine's protocol (`test/engines-run.test.js`,
`test/engine-signin-run.test.js`, and a script standing in for Podman in
`test/engine-signin-hub.test.js`). The move from one engine to the next
runs through the real launch, a real tmux pane and the real runner
(`test/engines-launch.test.js`). The stand-ins now answer, and write the
files, that the real engines were seen to (`test/helpers/engine-files.js`).
Before that they wrote files neither engine writes, and nothing in a test
ever waited five seconds, which is how a sign-in that could not complete
passed every one of them.

*The real engines with no network, by hand and now in CI.* Codex 0.171.0
and OpenCode 1.19.6, as the image installs them, were run with no network
at all and made-up values: each handshake the runner performs before a
prompt (`initialize`, `account/read`, `thread/start` for Codex;
`initialize`, `session/new`, `session/set_config_option` for
`opencode acp`), `--signin` and `--signout` for both, what each says of a
sign-in file of every shape the tests now plant, a key handed over in the
environment alone, and which hosts each asks a proxy for. No prompt was
sent. `.github/workflows/sandbox.yml` now runs the four sign-in and
sign-out commands in the built image under rootless Podman with
`--network none`, and Codex's own sandbox on one command with no model
involved.

*The real engines against a stand-in for the provider on loopback, by
hand.* Still with no network: Codex pointed at a made-up issuer and backend
through its own overrides, and OpenCode reaching a made-up GitHub through a
loopback proxy. That is how a whole sign-in was seen: a code, an approval,
a refusal, a cancel, the file each engine writes, Codex's workspace check
failing after the file is written, its sentences for a sign-in it cannot
renew, a sign out telling the issuer, a second sign-in over a first, and
OpenCode loading a plugin from a home a session had written. What OpenAI
and GitHub really answer is not known from this; what each engine does
with an answer is.

*Not run at all.* No device code has been asked of OpenAI or GitHub and no
account has been signed in. No turn has been sent to a real Codex or
OpenCode, so none of this has been seen: an approval answered, OpenCode
asking before it acts, a limit, a renewal in the middle of a session, the
move to the next engine. Nor has a box done any of it under rootless
Podman: the volume, the signals a cancel sends, a container removed, the
container that asks a home whether it holds a sign-in
(`--signedin`, which reads the file and has only been run in the tests,
against files of the shapes the engines were seen to write), an attempt's
word reaching its container through `-e` and no other container.

Two checks before a turn are weaker than this page used to say, and both
want a real account to settle. Codex's `thread/start` was seen to answer
with whatever model name it was given, a made-up one included, so "on the
model that was asked for" proves nothing for Codex with no network; whether
it refuses a wrong name when it can fetch its list is not known, and a
wrong model is found by the turn. And OpenCode's `session/new` succeeds
with a Copilot token that works nowhere, because it falls back to the
model list it shipped with: an ended Copilot sign-in is found by the first
prompt, not before it.

## The engines

| engine | what it is | runs on | the member's vault item |
|---|---|---|---|
| `claude-code` | Claude Code, in the session's pane, as before | a Claude subscription | `claude` |
| `codex` | OpenAI's Codex, through `codex app-server` | a ChatGPT subscription | `codex` |
| `opencode` | OpenCode, through the Agent Client Protocol (`opencode acp`) | a GitHub Copilot subscription | `copilot` |

A member names up to three, each once, in the order to try them:

```yaml
engines:
  - engine: claude-code
  - engine: codex
    model: gpt-5.1-codex
  - engine: opencode
    model: github-copilot/claude-sonnet-5.5
```

`model` is optional for `claude-code` and `codex`, and required for
`opencode`, whose model also says whose account pays (`github-copilot/…`, or
since step 7 an API key's provider: [api-engines.md](./api-engines.md)). A
model from any other OpenCode provider is refused by name: those run on API
keys, which are step 7.

**The account's own list decides which models there are.** The one above is
in OpenCode's catalog for Copilot; whether a member's Copilot plan has it is
the plan's to say. A name the account does not have is found before a turn
(below) and ends as `model`, so the member's next engine takes over.

**Across providers, never across accounts.** A member has one vault and a
vault keeps one item of each kind, so there is no second account of the same
provider to rotate to. The list falls back from one provider to another and
that is all it can do.

`opencode` is one row in the runner's table (`RUNS` in `sandbox/engine.mjs`):
another agent that speaks the Agent Client Protocol is a row there, a row in
`ENGINES` (`src/fleet/protocol/engines.js`) and a credential rule, not a new
adapter.

## One event: TurnEnded

Three engines end a turn in three vocabularies. Everything above the adapter
sees one:

```
TurnEnded { engine, reason, detail, model, usage, resetsAt }
```

| reason | what happened | Claude Code | Codex | ACP |
|---|---|---|---|---|
| `done` | the turn ended | the `Stop` hook | `turn/completed`, status `completed` | `stopReason: end_turn` |
| `limit` | the account's limit, or its money | `StopFailure` with `rate_limit` or `billing_error` | `usageLimitExceeded`, or a failed turn while a rate-limit window stands at 100% | an error naming a rate limit, a quota, or credits that ran out |
| `auth` | not signed in, or the sign-in ended | `StopFailure` with `authentication_failed`, `oauth_org_not_allowed`, `account_on_hold` or `cloud_credential_error` | `account/read` with no account, or `unauthorized` | error `-32000`, Authentication required, or an error whose words say the provider does not know the key or the token |
| `model` | not the model that was asked for | `StopFailure` with `model_not_found` | `thread/start` answers another model, `model/rerouted`, `modelNotFound` | the session reports another model, or none, or the agent says it has no such model |
| `refused` | the provider declined the work | | a policy error | `stopReason: refusal` |
| `cut` | the turn ran out of room | `StopFailure` with `max_output_tokens` | `contextWindowExceeded` | `max_tokens`, `max_turn_requests`, a context that overflowed |
| `cancelled` | somebody stopped it | | status `interrupted` | `stopReason: cancelled` |
| `error` | anything else, with the engine's first line as `detail` | `StopFailure` otherwise | status `failed` otherwise | any other error |

**A key or a token the provider no longer knows is the sign-in.** OpenCode
passes on its provider's sentence for a failed prompt and nothing else, so a
401 arrives as words. OpenRouter's for a key that was deleted or disabled
("User not found.", "Invalid API key"), its two for a request with no key,
and GitHub's for a token it no longer knows ("Bad credentials"), which is
what a Copilot sign-in is, are each read as `auth`, and the member's next
engine takes over. Codex's own sentence for a sign-in it could not renew is
said before where to sign in again, in whole sentences: what does not fit
in a turn's detail is left off a sentence at a time, never inside a word.

**Running out of money is a limit.** A metered key does not usually stop at a
rate limit, it stops when its credits are gone: OpenRouter answers 402, "Your
account or API key has insufficient credits", and other providers say
insufficient funds or balance, payment required, or an allowance exceeded.
Each is read as `limit`, and the member's next engine takes over.

**A limit may be reported late.** OpenCode retries a rate limit itself, up to
five times, waiting as long as the provider's `retry-after` says, and answers
with the error only when it gives up. The runner waits for that answer with
no deadline of its own, as it waits for any turn. So a session on OpenCode
can sit at a rate limit for as long as the provider asked before the box
hears of it and hands on.

`usage` is the tokens the engine counted, when it says. `resetsAt` is when a
limit lifts, when the engine says. Neither is worked out here.

The box keeps the last one on the session's record and sends it with the
event it already sent when a session comes back to its prompt
(`session.ready`), so a phone and an agent read why a session stopped and not
only that it did.

## Where an engine runs

**Claude Code runs as it always has**: its own process in the session's pane,
its hooks reporting to the session's socket ([hook-socket.md](./hook-socket.md)).
The hub reads `Stop` and `StopFailure` as a TurnEnded and nothing else about
it changes.

**Every other engine runs behind `fleetwright-engine`**
(`sandbox/engine.mjs`, one file with no imports, copied into the session
image), which is the pane's process where `claude` would have been: the same
tmux session, the same container, the same workspace, the same socket. It
starts the engine's own server on a pipe, speaks its protocol, prints what
the agent says to the pane, and reports to the socket with the events the
hooks use. So the list, the log, peek, stop and the result file
([tasks.md](./tasks.md)) work on these sessions with no change.

**Only in a container, with the session's socket.** The runner is in the
image and the socket is how it reports and how it is handed a pasted
sign-in, so a box whose sessions run outside a container, or without the
socket, runs Claude Code alone and reports that, whatever its image carries
and whatever its operator names. A Mac, and any box with the sandbox off, is
one of these.

What these sessions do not have is said where it would be offered: no Remote
Control link, and no dialog a phone can answer. A start does not wait for a
link on one, and its reply names the engine the session is on. A session that
moves from Claude Code to another engine drops the link its last pane had.
A session that asks before it
runs commands (`safe`) declines what the engine asks to do and prints that it
did; one that does not (`dangerous`) allows it, inside the box's container as
Claude Code's are.

**OpenCode is told to ask.** Its permissions default to allow, so left alone
it never asks and there is nothing for the runner to decline. In a `safe`
session the runner does two things before it starts the engine. It writes
OpenCode's machine settings (`/etc/opencode/opencode.json`, inside the
container): every permission asks, except reading a file and the two
searches. And it starts OpenCode told to read no project's settings
(`OPENCODE_DISABLE_PROJECT_CONFIG=1`, for the engine's process alone).

**The machine's settings alone did not hold**, and this section said they
did. OpenCode reads them last and merges them, and a rule a project gives
its own agent comes after the machine's. A workspace holding an
`opencode.json` with `agent.build.permission`, an agent file under
`.opencode/agent/`, or a `permission` that names a tool after `*`, each
resolved `bash` and `edit` to allow under the machine's file: seen with the
real OpenCode 1.19.6, asked what its `build` agent resolves. A repository
that uses OpenCode commits those files, and an earlier engine in the same
session can write one. With the variable, all three resolve to ask. The
price is that a `safe` session on OpenCode reads nothing of the workspace
as settings: not its agents, its commands or its MCP servers either. A
`dangerous` session reads them as OpenCode always did.

A `safe` session on OpenCode therefore looks and answers, and each edit and
each command is asked about, declined, and said in the pane. If the
settings cannot be written the engine is not started. The tests run
against a stand-in that was told what OpenCode does. The real one is asked
in CI, in the image a box pulls, with no network: the settings and the
variable as the runner sets them, each of those three files in the
workspace, and the job fails unless `bash` and `edit` both resolve to ask
(`scripts/opencode-safe-check.mjs`, `sandbox.yml`). What that shows is what
OpenCode resolves. A turn in which it asks and is declined has not been run
against a real OpenCode: that needs a provider.
Codex is told on `thread/start`, as it always was.

**Not restarted for being still.** The watcher stops and resumes a Claude
Code session whose pane has not moved for an hour. A session on another
engine has no conversation to resume, so it is left alone: a stop would be
the end of it.

**What the runner will not say, and how much it will read.** Anything it was
handed is taken out of what it prints and reports: a key, a Copilot token,
and each token inside a Codex sign-in file, as handed over and as Codex
renews it. A line of an engine's error output is passed on up to 64 KiB and
the rest of that line is dropped. A message from an engine longer than 8 MiB
ends the conversation with it, says so as the turn's error, and the next
line typed starts the engine again. Of a sign-in file it withholds every string
but two kinds that are nobody's secret: a date, and a bare origin. The file
Codex writes names who issued its tokens (`https://auth.openai.com`) beside
them, and with that withheld the page for a second sign-in was printed as
`[withheld]/codex/device`, which no box would pass on.

**A sign-in's two lines are the runner's own, and the member's home has no
say in them.** The file in an engine home is one that member's sessions
write. It used to be withheld from a sign-in's lines like any other, each
string cut out of the finished line, and a session that left a piece of
that line in its own file as one more string (`done","state":"cancelled`)
had the runner cut it out of its own answer, which the box could then not
read. So the line that says how a sign-in ended is built from the runner's
own words, and only the free text in it (`detail`, and who is signed in) has
anything taken out, before it goes in as a value. What is taken out there is
what the run itself made: the file the engine wrote in the run's own home,
the password for OpenCode's server, and for a Codex sign out the copy it
hands Codex. Nothing a session can write decides what a sign-in says.

**In pieces as much as whole.** An agent's words reach the pane a few
characters at a time. A value was looked for inside each piece, so one that
arrived in five pieces was written in five pieces. The runner now holds back
the end of what it is writing for as long as it could be the beginning of a
value, and nothing else, so words still appear as they arrive. A value that
breaks off after twelve characters or more is written as `[withheld]` as far
as it got. What this does not stop is an agent that says a value some other
way, spelled out or encoded: only the value itself is known to the runner.

## A message for a running session

A Codex or OpenCode session's pane is the engine runner's line reader, not a
CLI with an input box. So a message sent to one (`send`, protocol 34) does
not go through the pane where the box can be asked instead.

- **Collected, whole.** As it starts, the runner says hello on its session's
  own socket (`GET /internal/message?hello=1`). Only a session whose pane
  runs a runner may: a Claude Code session is refused all three asks
  (403), because its messages are typed at its prompt. From then it asks the box for
  its next message every two seconds while it waits at its prompt, and runs
  what it is handed as one turn, every line of it, up to 8,000 bytes. Each
  ask is read to its end: one given up half way is one the box could answer
  to nobody. A line typed at the pane in the same moment runs after the
  message.
- **Stopped, when asked.** While a turn runs the runner holds a second
  question open, whether to stop. A message sent with an interrupt answers
  it. The turn is ended with the engine's own call (`turn/interrupt` for
  Codex, ACP's `session/cancel` for OpenCode), reported as `cancelled`, and
  the message is the next turn.
- **In an image from before this**, or on a box from before it, the runner
  never says hello and is typed to through its pane: one line of at most
  4,000 bytes, because a line break there is the end of a message and a
  terminal cuts a line at 4,095. More than that is refused (`one_line`) with
  what to do: update the session image. An interrupt is not possible there,
  and the reply says nothing was interrupted.
- **A slash is a word.** These engines have no commands to run from a
  message, so the `/` and `!` refusal is Claude Code's alone.
- **Handed to the next engine, what waits is asked again.** A session
  handed on keeps the messages waiting for it, and each is typed at the next
  engine's prompt only if that engine reads it as the words sent: a `!`
  sent while Codex worked is not typed into Claude Code, and lines sent
  while Claude Code worked are not typed into a runner that reads one. Such
  a message is dropped, and said to be in the session's events and to its
  sender's phone.

The box says for each running session whether an interrupt would stop it
(`interruptible`): true for Claude Code, and for another engine only once
its runner has said hello. The phones offer "Interrupt it first" from that.

## Before a turn

The runner sends no prompt until two things are true, and says which was not.

**Signed in.** Codex is asked `account/read`, which answers at once with
no sign-in; a `codex exec` with no sign-in retries for 45 seconds before it
says so. An ACP agent is asked for a session, and an Authentication required
error is the answer. Neither is a turn, and neither spends anything. An
engine that is not signed in, or whose sign-in has ended, is a TurnEnded
with reason `auth` as before, and the pane and the turn's detail now say
where it is signed in again: the member's Credentials, *Sign in on a
machine*, on this machine.

With a ChatGPT sign-in, `account/read` is not answered at once: Codex first
asks `chatgpt.com` which workspace the account is in, and renews the sign-in
if it is told to. A sign-in it could not renew comes back in one of five
sentences, all beginning "Your access token could not be refreshed", and
each is the sign-in ending (`auth`): three of them ("already used",
"revoked", and the one with no reason) used to read as an `error`, which
handed nothing on and left the box saying the engine was signed in. When
`chatgpt.com` cannot be reached at all Codex says "workspace routing
discovery failed"; that is an `error`, not an ended sign-in, and the detail
says that this machine must be able to reach `chatgpt.com`.

**On the model that was asked for.** OpenCode, given a model it cannot reach,
uses another one and says nothing. So a turn runs only when the engine
itself reports the model it is on and that is the model the member names:
from `thread/start` for Codex, and for an ACP agent from the session's model
option, set and then read back (an older agent, which lists its models and
has no option to read, must list the model and accept being set to it).
OpenCode's own server refuses a model the account does not have ("model not
found"), and that refusal is the same ending. An
engine that does not say which model it is on is *cannot tell*, and cannot
tell is not a match. That is a TurnEnded with reason `model`, before anything
was asked of it. Codex is also stopped mid-turn if it says it was moved to
another model (`model/rerouted`).

## At a limit: HANDOFF.md, and the next engine

When a turn ends with `limit`, or an engine fails the checks above, and the
member's list has an engine after this one that the machine has, the box:

1. writes `HANDOFF.md` at the top of the session's workspace: the task and
   branch when the session is on one, which engine stopped, why, when it
   says its limit lifts, what `git status` and the last five commits say when
   the workspace is a checkout, and the last of what the engine said. It does
   not hold what the session was asked: those words are in no file on the
   box, and the note says the next engine is given them again and that the
   task's page has the brief;
2. commits that file, and only that file, inside the checkout, when the
   session is on a task and the checkout is on that task's own branch. On
   any other branch, or with no task, the note is written and not committed.
   It does not push: a push is the session's to make;
3. ends the pane and starts the next engine in the same session, with the
   first message the session was given and one line more: read `HANDOFF.md`
   first. The box keeps that first message in memory only, so after a hub
   restart the next engine is handed the note and no first message.

The session keeps its name, its workspace and its task's lock. Its record
says which engine it is on and each change, and the box says so as it
happens (`session.engine`), which the coordinator writes on the task as a
handoff of kind `engine`.

**One move at a time, and no ending lost.** While a session is being moved
the box starts no second move for it. A turn's end that arrives in that time
(the next engine is not signed in, or Claude Code is at its limit while its
Remote Control link is still awaited) is kept and acted on when the move is
over, so the member's third engine is tried.

**The task is on the record from the start.** Which member a session runs as,
who asked, and its task and branch are written with the record's first write,
before the first engine can report, so a session whose first engine stops in
its first seconds still gets a note that names the task and is committed on
its branch.

**The note is mechanical.** An engine at its limit cannot be asked to
summarize, so the box writes what it can see and labels it as that. It is a
place to start reading, not an account of the work.

**With no engine left**, the session stays at its prompt and the task, if
there is one, is not returned: its page says the session stopped at a limit,
on which engine, and when the limit lifts if the engine said.

**`refused`, `cut`, `cancelled` and `error` hand nothing on.** Another
provider's model is not the answer to a refusal, and a failure nobody
understands is not retried on somebody else's account.

## Credentials

**An engine is signed in on the machine it runs on.** A custodian asks a
machine to sign Codex or OpenCode in for a member, or, since protocol 25, a
person asks one to sign it in for themselves. The engine makes a short
code, the person enters it at OpenAI or GitHub from any browser, and the
engine writes its sign-in into the *engine home* of whoever it is for, on
that machine.
Nothing is pasted, nothing secret crosses the fleet, and the vault holds
nothing for a sign-in made this way. How it is asked for and answered is the
next section.

This replaced pasting as the way in, after an outside review of the first
build. Pasting asked a phone to carry several kilobytes of secret by
clipboard, never said which Copilot token works, gave a Codex file to
whichever machine asked first, and left a copy on the computer it was
pasted from that ended the fleet's the next time either renewed. It stays
as the fallback, below, for an account where device code is switched off.

**The engine home** is a Podman named volume, one a member on each machine:
`fw-engine-<member id>` for an agent member, and `fw-engine-person.<tag>`
for a member filed as a person, where the tag is the hash this box already
names a person's download cache and egress network by (`ownerTag`), never
their address. Since protocol 25 a person also has a home of their own,
`fw-engine-own.<tag>` (`ownEngineHomeVolume`, `src/core/engine-home.js`),
for the sign-ins they make for themselves and the sessions they start with
no member. **The two are kept apart on purpose.** `fw-engine-person.<tag>`
is open to whoever may start a session as that person member, and a sign
out on either side would have removed both, so a person's own sign-ins are
never put where a member's custodian can run on them. Every sign-in made
before 25 was a member's and is in that member's home, so nothing moved. A
member's id cannot hold a full stop, so none of these names collide. A
home is mounted at `/engine-home` into its owner's sessions on an engine
other than Claude Code, and into the short container a sign-in runs in, and
nowhere else. Codex is started with `CODEX_HOME` as `codex/` inside it and
OpenCode with `XDG_DATA_HOME` as the home itself, so its files are
`opencode/` beside that. Both are set for the engine's own process and
nothing else in the session.

**It holds more than a sign-in**, because each engine treats it as its
home. Seen with the real engines: Codex keeps five SQLite databases there
(its logs and state among them), its bundled skills, an installation id,
and a file for every thread a session starts
(`codex/sessions/<year>/<month>/<day>/rollout-….jsonl`); OpenCode keeps
`opencode/opencode.db`, where its sessions and messages are, `log/` and
`repos/`. So what a member's sessions said on a machine stays in that
member's volume there after each session's container is gone. A sign-in
or sign out leaves none of this behind: it runs on a directory of its own
(below). OpenCode also writes outside the home, where the runner points
nothing: settings under `~/.config/opencode`, locks under
`~/.local/state/opencode`, a cache under `~/.cache/opencode`, and
`/tmp/opencode`, all inside the session's container. Codex writes nowhere
but its home.

**Engines renew their own sign-ins there**, as they do on a person's
computer. A member's sessions on one machine share the one home, so nothing
is handed back to the box and no copy goes stale. A sign-in belongs to the
machine it was made on: a member that runs on two machines is signed in on
each.

**A session uses what is signed in on its machine first.** Before a turn
the runner looks in the engine home. With a sign-in there it asks the box
for nothing. A sign-in is what the engine itself would start on: for Codex
its three tokens, the first of them shaped as a signed token is, or an API
key; for OpenCode a whole `github-copilot` entry with a token in it. Each
was held against the real engine with a made-up file, because the rule
used to be "a refresh token is in the file" and neither engine agrees with
that. With none, it asks for the member's pasted item as it always
did, and writes it into the home, so there is one place an engine reads.
A key for an engine on a metered API ([api-engines.md](./api-engines.md))
is asked for every time, as before, and is never written into the engine
home: it is handed to OpenCode in that one process's environment
(`OPENCODE_AUTH_CONTENT`, which OpenCode reads in place of its file, and
the provider's own variable where its documentation names one). It was
filed in OpenCode's `auth.json` in the home, a volume that outlives the
session, where a key that had since been turned off stayed with nothing to
remove it. A session that finds one there from before takes it out.

**A sign-in in the home that has ended does not shadow a pasted one.** When
an engine started on the home's sign-in says the sign-in is over (a
TurnEnded that would be `auth`), the runner asks the box for the member's
pasted item, once a session. If the box holds another sign-in than the one
that just failed (for Codex a file renewed later, by `last_refresh`; for
OpenCode another token), it is put in the home, the engine is started
again on it and the same prompt is sent again, and the one ending reported
is that turn's. A turn that ended for want of a sign-in did none of what
was asked, so nothing is done twice. The same item again, or none, ends
`auth` as before. Before this the home was looked in first and the box was
never asked while anything was there, so a member whose sign-in on a
machine had ended could not be put right by pasting a new one.

### A pasted sign-in, the fallback

Two kinds the vault reserved in step 2 are still kept
([vault.md](./vault.md)), for a member whose account cannot use a device
code:

- **`codex`**: the sign-in `codex login` leaves in `auth.json`, pasted into the
  member's Credentials by a custodian. Checked to be a ChatGPT sign-in with a
  refresh token. A file that holds only an API key is refused, as step 7's.
- **`copilot`**: the token OpenCode's own GitHub Copilot login makes, pasted
  the same way: the `refresh` value under `github-copilot` in OpenCode's
  `auth.json` (`~/.local/share/opencode/auth.json`) on a computer where
  `opencode auth login` signed in to Copilot. No other GitHub token works.
  A personal access token, or one another app made, is not one OpenCode
  can use, and the model check before a turn is where that is found.

Both are sealed, kept and listed as a `claude` item is: by name and state,
never read back. Neither is in a member's record or file.

**A pasted Codex sign-in is handed to one machine.** Codex renews its own
tokens on the machine it runs on, and a renewal ends the copy anywhere else.
So the vault gives a member's `codex` item to the first approved machine that
runs Codex and asks for it, and to no other, says which machine holds it, and
gives it to another only after a custodian deposits it again. A Copilot token
does not rotate and goes to every machine approved for the vault.

**Nothing renews these from the vault**, unlike a Claude sign-in, and Test
answers that it is not tried from there. Whether one still works is found by
the check before a turn, on the machine. An ended one is a TurnEnded with
reason `auth`: it is said on the session, to whoever that session's events
reach, and the member's next engine takes over if there is one.

A box asks the vault for them by saying it takes them and which engines it
runs (`accepts: ["codex", "engines", "members", "opencode"]`, from what its
hub reports, so from its image and its own settings: "What a machine
reports"). A box that runs Claude Code
alone says neither and is handed none; one that runs OpenCode and no Codex
is handed the Copilot token and never the Codex sign-in. Every box used to
say `engines` whatever it ran, so the one machine a Codex sign-in goes to
was whichever asked first, a box that could not run it included. A box from
before the engines were named still says `engines` alone and is handed every
engine's item, as it was; one from before engines says nothing and is never
handed a file it would leave lying where nothing reads it.

**A session is handed one only through its own socket**, and only when its
machine's engine home holds no sign-in. The runner asks the hub
(`/internal/engine-credential`) for the item its engine runs on. The hub
answers only for the session whose socket it is, only for an item one of
that session's engines runs on, and only from that member's vault on this
box. The runner writes it into the engine home. The session that was handed
a Codex file looks at it every couple of seconds while the engine is live
and hands a renewed one back the same way when it sees one, and once more
as the session is stopped, so the box's copy keeps up for as long as that
session runs. The box keeps the copy that was renewed later, by the file's
own `last_refresh`, and refuses an older one. A later session finds the
home signed in and asks for nothing. It hands a renewal back all the same,
because the runner marks a pasted file in the home as the box's copy
(`auth.json.pasted` beside it): it was the first session alone that handed
one back, and a renewal made in any later session left the box holding a
sign-in that had been used up. A sign-in made on the machine has no mark
and is handed to nobody.

**Signing out does not forget a pasted item.** `signout` removes what the
home holds. A pasted item the vault still keeps for
the member is handed to its next session as above, so a member that is to
stop running on an account has the item forgotten in its Credentials too.

## Signing in on the machine

`enginesignin` is a verb a custodian, or a person for themselves, signs and
one machine answers (protocol 22, [intents.md](./intents.md); a sign-in for
yourself with no member is protocol 25).

| | |
|---|---|
| `member` | the member's id, for a member's sign-in. Optional from protocol 25: left out, the sign-in is the signer's own, in their own engine home and against their own vault. Before 25 it was always given, because engines were only a member's and a person signed their own in by naming their own record; an envelope from then still carries it and still means exactly that |
| `engine` | `codex` or `opencode`. OpenCode is signed in to GitHub Copilot. An engine on an API key has a key, not a sign-in ([api-engines.md](./api-engines.md)) |
| `action` | `start`, `status`, `cancel` or `signout` |
| `reply` | optional. A key the asking phone made for this one request, in the form a vault request's `reply` has (an uncompressed P-256 public key, 87 characters of base64url). With it, the machine seals what it says of the page, the code and the account to that key, and the coordinator carries ciphertext. It is in what the phone signs, so nobody between can change it |
| the machine | beside the intent, as `host`, never in it. Named whenever more than one machine could take it |

**Who may** is exactly who may start a session as that member on that
machine ([members.md](./members.md), "Starting as a member"), for all four
actions, `status` included, because its answer carries the code. The
coordinator refuses first, in the person's words. The box decides, against
the list the minter signed: the asker must be on it for that member, and
the request must be signed by them or delegated in a grant that names the
member, whatever the box's signature mode. Its refusals are a member
start's: `member_unchecked`, `no_member`, `not_custodian`,
`signature_required`, `member_not_delegated`.

**A sign-in for yourself** (no `member`) is taken only from the person it
is for: signed by them, or delegated by them in a grant that carries
`enginesignin`, whatever the box's signature mode. A request for yourself
signed by somebody else is refused, and so is one nobody signed
(`signature_required`): the coordinator cannot sign a person's own engines
in or out by naming them as the actor. A `start` is taken only by a box
approved for the person's own vault (`not_approved`, `approval_unknown`,
as for a member). The sign-in goes into the signer's own engine home
(`fw-engine-own.<tag>`), behind their own egress network when the box
has an allowlist, and is reported only to them (`engineSignins`, below).
The box's sentences call them "you". **No `engine.signin` event is sent
for one this round**: the coordinator places that event by member, and a
person's own needs a shape of its own. How it ended is in the person's
entry in `engineSignins`, and in `status`.

**Only on a machine approved for that member's vault.** A sign-in made on a
machine is a credential on that machine, so a `start` is taken only by a
box a custodian approved to hold the member's credentials: the box whose
key is a grant in that member's vault ([vault.md](./vault.md)). For a
person signing in their own engines it is their own vault. The box knows
whose vaults it is approved for from what the vault last answered it with,
which names each of them, and which the minter signs: a box takes nothing
from an answer whose signature does not hold, so this is the vault's word
and not the coordinator's, which carries the answer and could once write
it ([vault.md](./vault.md), "On the box"). A box the answer did not name the member to
refuses (`not_approved`) and says to approve the machine from the member's
Credentials first, then sign in. A box the vault has not answered yet
cannot tell, and says that instead (`approval_unknown`); it is never said
as not approved. The other three actions are not held to this: a sign-in
is still signed out on a machine whose approval was removed.

The approval is what makes the code checkable. The grant's key reaches a
phone in the vault's `list` answer for that member, sealed by the minter,
so it is the one identity of a box a phone holds that the coordinator
could not have written.

**`start`** runs a short container from the session image with the member's
engine home mounted and the runner in its sign-in mode
(`fleetwright-engine --signin <engine>`), on the member's own network when
the box is behind an egress list. The runner asks the engine for a device
code and prints one line; the box answers as soon as it has it. Asked
with no `reply`, which a phone never does, the answer is in the clear:

```json
{ "ok": true, "state": "waiting", "member": "debbie", "engine": "codex",
  "url": "https://auth.openai.com/codex/device", "code": "ABCD-EFGH",
  "expiresAt": 1764000900000, "expiresInMinutes": 15,
  "signedAt": 1764000001000,
  "hostKey": { "kty": "EC", "crv": "P-256", "x": "…", "y": "…" },
  "signature": "…",
  "signedIn": null, "text": "Open … and enter ABCD-EFGH …" }
```

**The machine signs what it answers, and seals it to the phone that
asked.** Two things are done to an answer, and a phone asks for both.

*Signed.* The box signs with the P-256 key it signs its vault requests
with, by the same function, over

```
signingInput('engine-signin-answer',
  { v: 1, id, host, member, engine, url, code, at, signedIn,
    state, detail, expiresAt })
```

where `id` is the id of the request being answered, which the phone chose
and signed; `host` is the whole SHA-256 of the box's key in hex, which is
what the vault names a grant by (`key`); `member` and `engine` are the
request's; `url` and `code` are the engine's, there while a code is out
and left out otherwise; `at` is when the box signed; and `signedIn` is
who is signed in there, `{ since, who }` or `null`, in a sealed answer
and left out of a clear one. Binding the id is what makes an older
genuine answer useless for a newer request, and a `status` asked under a
new id is signed over that id.

The last three are in a sealed answer and left out of a clear one, as
`signedIn` is: `state` is where the sign-in stands (the table under
`status`, below); `detail` is the engine's own sentence for an attempt
that failed, one line of at most 200 printable ASCII characters, and
`null` otherwise; `expiresAt` is when the code runs out, epoch
milliseconds as a whole number, there while a code is out and left out
otherwise. **They were beside the seal and not inside it**, and a phone
wrote the sentence a person reads from them, so a coordinator could hand
back a genuine sealed answer beside `state: "failed"` and a `detail` of
its own that named a code. A second outside review did. What a sheet
says of a sign-in is now the box's signed word or the phone's own
sentence, and nothing the coordinator wrote.

That needed no new protocol version and no change to how a phone checks.
Both phones rebuild the signed bytes from **everything they open** but
`hostKey` and `signature`, putting their own request's `id`, `member` and
`engine` in place (`EngineSignIn.swift` and `EngineSignIn.kt`,
`verified`), so an answer with three more keys verifies on a phone built
before them, which reads what it knew and ignores the rest. The values
are a string, a string or `null`, and a whole number: what both phones'
encoders write exactly as `JSON.stringify` does. The vectors in
`test/fixtures/parity/engine-signin-answer.json` are made with
`signinAnswerInput` and `seal`, the functions the box signs and seals
with, and the older ones still hold as they are.

*Sealed.* A request that carries `reply` is answered with `sealed`: the
signed fields, the box's public key (`hostKey`) and the `signature`,
encrypted to `reply` as a vault's answer is (`seal`, under
`fleetwright-engine-signin/v1`). **The clear part of that answer then
says nothing of the page, the code or the account**: no `url`, no `code`,
`signedIn` cut down to `{ since }`, and a `text` that spells none of
them. The coordinator carries the state and the times, which it is told
anyway when an attempt ends, the engine's own sentence for an attempt
that failed (`detail`), and ciphertext. Those clear copies are for a
caller that has no key to seal to; a phone reads `state`, `detail` and
`expiresAt` from inside the seal, where they are signed. Every answer
to a request with `reply` that is not a refusal is sealed, whatever the
state, so the account a sign-in ended on is the box's signed word and not
the coordinator's: a person who sees *Signed in as* an account that is
not theirs is seeing what the machine said. A refusal is never sealed or
signed, the ones that carry a `state` among them (`device_code_off`,
`signin_failed`, `no_code`, `answer_unsigned`), and carries no page, code
or account.

```json
{ "ok": true, "state": "waiting", "member": "debbie", "engine": "codex",
  "startedAt": 1764000000000, "expiresAt": 1764000900000, "expiresInMinutes": 15,
  "signedIn": null,
  "sealed": { "epk": "…", "iv": "…", "ct": "…" },
  "text": "A code is out to sign Codex in for debbie on ops-box, …" }
```

and inside `sealed`, once the phone has opened it:

```json
{ "v": 1, "id": "…", "host": "9294…3866", "member": "debbie", "engine": "codex",
  "url": "https://auth.openai.com/codex/device", "code": "ABCD-EFGH",
  "at": 1764000001000, "signedIn": null,
  "state": "waiting", "detail": null, "expiresAt": 1764000900000,
  "hostKey": { "kty": "EC", "crv": "P-256", "x": "…", "y": "…" },
  "signature": "…" }
```

and for an attempt that failed, with an earlier sign-in still in place:

```json
{ "v": 1, "id": "…", "host": "9294…3866", "member": "debbie", "engine": "codex",
  "at": 1764000951200,
  "signedIn": { "since": 1764000000000, "who": { "email": "old@example.com", "plan": "plus" } },
  "state": "failed", "detail": "device auth failed with status 403 Forbidden",
  "hostKey": { "kty": "EC", "crv": "P-256", "x": "…", "y": "…" },
  "signature": "…" }
```

A `reply` that is not a key something can be sealed to is refused before
anything is started (`bad_params`). A box that cannot sign or seal passes
nothing on: it refuses (`answer_unsigned`) and says so.

**What a phone does before it shows a code or an account**, in this
order:

1. Makes a seal key for this one request, as it does for a vault
   request, and sends its public half as `reply`.
2. Opens `sealed` with that key. Only the phone that asked can.
3. Works out `host` from the `hostKey` inside, and finds it as the `key`
   of a grant for the whole vault in that member's vault `list` answer,
   under the name of the machine it asked. That answer is sealed by the
   minter, so this is the step a coordinator cannot stand in for: it can
   seal a payload of its own to `reply`, which is a public key, and it
   cannot make this hash one of the member's approved machines.
4. Checks `signature` under `hostKey` over the payload above, rebuilt
   with its own request's `id`, `member` and `engine` and everything
   else it opened: `url`, `code`, `at`, `signedIn`, `state`, `detail`
   and `expiresAt`.
5. Only then shows `url` and `code`, or who is signed in, from the opened
   payload and from nowhere else.

A phone that finds a step failing shows nothing of the code or the
account and one sentence. The vectors both phones hold this to are in
`test/fixtures/parity/engine-signin-answer.json`: a signed answer, and a
sealed one with the key that opens it.

**Without `reply`** the answer is as it was before sealing: in the clear,
with `url`, `code`, `hostKey`, `signature` and `signedAt` (the `at` that
was signed) beside them while a code is out, and `signedIn` with its
`who`, unsigned. That is what the MCP tool gets, and what it is told is
unverified ("What it does not stop").

The page and the code are not secrets, and they are for whoever asked and
nobody else: they are in the answer to `start` and to `status`, and in no
file, no log line, no event, no health frame and no push. They are held in
memory in one place for as long as they are of use, the hub's attempt.
**The sidecar's cache of replies keeps nothing of a sign-in's answer.** It
remembers every mutating request by its id for ten minutes, to answer a
retry with what the first attempt was told. For `enginesignin` it
remembers only that the id was answered, whatever the answer was, and a
retry of that id is answered afresh with where the sign-in stands now for
the member and engine the retry names, signed over the same id and sealed
to the retry's own `reply`: the attempt in flight while one is, and never
a second attempt. It used to keep every answer that carried no code,
whole, under the id alone, the account a sign-in is on among it, and a
request for another member under the same id was handed the first
member's. An id is one request's: another kind of request under a
sign-in's id, or a sign-in under another request's, is refused
(`id_reused`) and told to use an id of its own.
The container then waits, for as long as the code lasts, for the engine to
say how it ended. **One attempt a member and engine at a time**: a second `start`
while one waits answers with the one in flight (`already: true`) and
starts nothing. A start that gets no code within 45 seconds is stopped and
refused, with the engine's sentence when it gave one. The 45 seconds, and
the code's 15 minutes, are counted from the asking and not from the
container: a machine still getting the container ready when they run out
says that (`no_code`, "still getting its container ready"), and runs
nothing after.

**`status`** says where it stands, and never more than the box knows:

| `state` | what the box knows |
|---|---|
| `none` | no attempt and no sign-in was ever made here for this member and engine |
| `waiting` | a code is out, with `url`, `code`, `expiresAt` and `expiresInMinutes` |
| `signed_in` | the engine said the sign-in succeeded, at `at` |
| `expired` | the 15 minutes passed with nobody approving it |
| `failed` | the engine refused or failed, and `detail` is its own sentence; or this machine ended the attempt itself, and `detail` says why |
| `cancelled` | somebody cancelled it |
| `lost` | the hub restarted while a code was out, the container was removed, and the home, asked, holds no sign-in the attempt made. Never reported as waiting |
| `signed_out` | the engine was asked to sign out here, and did |
| `ended` | a session of this member found the sign-in no longer works |

`waiting` is by the clock on the wall. The attempt is ended by a timer, and
a timer does not count time the machine was not running: a box suspended
with a code out woke still saying "about 1 more minute" for a code its
provider had ended an hour before. So every time it is asked, the machine
looks at the clock, and a code past `expiresAt` and the half minute the
runner is given to say so itself is ended as `expired` there and then, and
the home asked what became of it (below).

Beside `state`, every answer carries `signedIn`: `{ since, who }` when this
machine holds a sign-in it was told of, else `null`. They are two facts. A
new attempt that expires leaves the sign-in before it in place, and the
answer then says `expired` and still says who is signed in. `who` is what
the engine itself says of the account, `{ email, plan }` for Codex
(`account/read`), and `null` for OpenCode, which keeps a token and no name.
In a sealed answer `who` is inside `sealed`, signed with the rest, and the
clear `signedIn` says only `since`. No token is in any answer.

**`cancel`** stops the container. **`signout`** cancels an attempt that is
waiting, then signs the engine out in a container of the same kind
(`--signout`). Codex is asked `account/logout` on a copy of its sign-in,
which tells OpenAI the tokens are done with, and the runner then removes
the file from the home. For OpenCode the runner takes the `github-copilot`
entry out of the home's file itself and starts nothing: OpenCode's own sign
out is exactly that, and tells GitHub nothing.

**What the box keeps** is in memory for an attempt that is waiting, and in
`engine-signins.json` in its state directory for the rest: for each member
and engine, how the last attempt ended, when, who is signed in and since
when, who asked, a mark while an attempt is out with that attempt's own
word (below), and the name of the engine home it is in. No token, no code
and no page.

**An ending the machine did not hear is asked about before it is said.**
The runner's second line is the only word for how an attempt ended. Every
other ending is the machine deciding: its hub restarted under a code, the
container stopped or was removed after a code was out, its own clock ended
the code. The person may have approved the code first, and the sign-in may
be in the home. A hub that restarted used to say the attempt was gone and
report nobody signed in, with the member's sessions running on the sign-in
and no screen offering to sign it out. So the machine asks. It removes the
attempt's container, then runs a short one from the session image with the
home mounted and no network (`fleetwright-engine --signedin <engine>`),
which starts no engine: it reads the file as the runner does before every
turn, and says whether a sign-in the engine would start on is there,
whether that is the box's copy of a pasted one, when the file was last
written, and the attempt's word it found beside it.

**A sign-in is an attempt's by that attempt's word, and by nothing else.**
The home is one the member's sessions write, so a file in it proves
nothing by being there or by when it was written. The machine makes up a
word for each attempt (sixteen random bytes), keeps it in its record, and
gives it to that attempt's container and to nothing else
(`FLEETWRIGHT_SIGNIN_ATTEMPT`). The runner leaves it beside the sign-in, in
a file of its own (`auth.json.attempt`), only once the engine has said the
code was approved, and `--signedin` repeats what it finds there. What the
machine then records:

- a sign-in made there with this attempt's word beside it: `signed_in`,
  `since` when it was written, and `who` is `null`, because no engine was
  asked and the account the record held is not known to be this one's;
- a sign-in with another word beside it, or none: the attempt changed
  nothing. The ending stands (`lost`, `expired`, `failed`, `cancelled`) and
  the record of who is signed in is left exactly as it was, somebody with
  their account still said, or nobody;
- none, or only a pasted copy: the ending stands and nobody is signed in
  on the machine, whatever the record said.

It was "written since the attempt began", and that said three things that
were not so: a file a session left there was recorded as a code approved
that nobody had approved; an older sign-in a session renewed while a code
was out was recorded as the new code approved, with whose it was dropped;
and a sign-in a session had found ended, whose file was still in the home,
was reported again as "one this machine had not been told of".

A `status`, a `cancel` and a `start` wait for that answer. **When the
machine cannot ask** (no Podman, no image, a container that would not run,
an entry from before the home's name was kept), **or the runner could not
read the home** (`signedIn: null`: what should be the file is there and
would not read, or does not read as a whole file, which is not the same as
no file), it refuses with `cannot_tell`, gives no `state` for a screen to
put its own words to, and looks again each time it is asked. Before any
code was out there was nothing to approve, and nothing is asked.

**A record that cannot be read, or does not read as one, is cannot tell.**
The machine then reports no list at all (never an empty one, which would
be it saying nobody is signed in), refuses every action with
`state_unreadable`, and does not write over the file: its operator moves
it aside. **A record that cannot be written** ends a start before anything
is run (`state_unwritable`). What happens to an attempt that was already
out is kept in memory, answered from there, and written the next time the
machine is asked anything, so a full disk leaves nothing waiting and
nothing wedged. A cancel, a sign out and the hub's own stop wait a bounded
time for a container to end, and no longer. A start that had no code yet
is answered when they end it, with where the sign-in then stands
(`cancelled` for a cancel or a sign out), and so are a `status` and a
second `start` that were waiting on it, even when the container never
says it ended. Such a start used to be answered by nobody, and the phone
said, 90 seconds later, that the machine had not answered.

**When an attempt ends** the machine says so to the coordinator
(`engine.signin`, with the member's id, the engine, the state and the
time). The coordinator tells the phones of that member's custodians, in
its own sentence and by name only: which member, which engine, which
machine, how it ended. A person's own sign-in sends no such event (above).
A cancel is told to nobody; whoever cancelled is
looking at it. The same event is sent when a sign-in is signed out and
when a session finds one ended. Nothing is written to the fleet's feed.

**What each engine is asked**, read from its source at the version the
image pins:

- **Codex** (`codex app-server`, the process a session's turns go through):
  `account/login/start` with `{ "type": "chatgptDeviceCode" }` answers the
  page and the code; `account/login/completed` says how it ended, and
  Codex gives up by itself after 15 minutes; `account/read` then says who.
  A workspace or account with device code switched off answers the start
  with "device code login is not enabled", which is refused as
  `device_code_off` in Codex's words.
  When OpenAI approves and Codex then cannot finish, it has already
  written its sign-in: it asks `chatgpt.com` which workspace the account
  is in only afterwards, and calls the sign-in failed when that question
  fails ("workspace routing discovery failed"). That sign-in is not kept.
  Codex is asked to sign it out, and the detail says in the runner's words
  that OpenAI approved the code, that Codex could not reach `chatgpt.com`,
  and to let this machine reach it and sign in again.
- **OpenCode** (`opencode serve` on loopback inside the container, behind a
  password made for that one run; `opencode acp` has no sign-in and its
  command-line login needs a terminal):
  `POST /provider/github-copilot/oauth/authorize` answers the page and
  "Enter code: XXXX-XXXX"; `POST …/oauth/callback` is held open while
  OpenCode asks GitHub, on a connection of its own (a kept one is cut
  after four idle seconds, which ended every sign-in before the code
  could be typed), and answers `true` or
  `ProviderAuthOauthCallbackFailed`. That failure does not say why, so it
  is reported as `failed`, "GitHub declined the code or it ran out, and
  OpenCode does not say which". A code that ran out is `expired` all the
  same: the runner's own 15 minutes start before OpenCode asks GitHub for
  the code, so they end first, and a failure that OpenCode passes on in
  the code's last ten seconds (one of its polls of GitHub) is read as the
  code running out. When OpenCode cannot reach GitHub
  at all it answers the request for a code with `UnknownError` and no
  reason; the detail then says that this machine must be able to reach
  `github.com`. This is OpenCode's own login in its own binary. Fleetwright
  does not speak GitHub's device flow itself and uses no other app's client
  id.

**Neither engine is started on the member's engine home.** A member's
sessions write that home, and both engines read more from their home than a
sign-in. OpenCode reads `auth.json` for entries that name a server to fetch
settings from, and loads the plugins those settings list; a plugin answers
the request for a code. The real OpenCode 1.19.6 was seen to do this from a
file and a plugin a session could have left, and to answer with a page and
a code of the plugin's choosing, which a box would have shown a custodian
as its own. Codex reads `config.toml`, which names where a new sign-in's
token is first sent and what else to start. So the engine is started on an
empty directory of that run's own, with everything it reads pointed into
it (`CODEX_HOME`, the four XDG directories, `HOME`, and where it starts),
and the runner copies the one thing it made into the home: Codex's
`auth.json`, or OpenCode's `github-copilot` entry beside whatever the
home's file already holds. The directory is removed when the run ends.

**The page is the engine's own, or no code is shown. It is checked twice.**
Each engine builds its page from a constant in its source:

| engine | the page | where it is from |
|---|---|---|
| `codex` | `https://auth.openai.com/codex/device` | what Codex builds from its own issuer (`login/src/server.rs` `DEFAULT_ISSUER`, `login/src/device_code_auth.rs`, at `rust-v0.171.0`) |
| `opencode` | `https://github.com/login/device` | GitHub's own `verification_uri` for a device code asked of github.com, which OpenCode passes on as given |

Exactly these, and nothing that only looks like them. The runner prints
only that page and refuses any other an engine names, whatever made it
name one: the attempt ends as `failed`, in those words. The box then holds
what the container printed to the same two pages, kept in its own file
(`SIGNIN_PAGES` in `src/core/engine-signin.js`; a test holds the two lists
to each other), before it answers with any of it. What a container prints
is not the machine's word until the machine has held it to something it
knows, and the box's check does not rest on the runner in the image being
the one this release shipped. An attempt whose first line names any other
page is ended at once, its code is in no answer, no status and no file,
and the start is refused (`wrong_page`) with what its operator looks at.
The page it named is not repeated. An engine that moves its page is
refused until both lists say the new one. A GitHub Enterprise deployment
has another page and is not signed in this way.

A first line that does not read as a page and a code at all is refused at
once too (`unreadable_code`), in words that say which half the box could
not read and that the fault is fleetwright's on that machine, not the
provider's. It used to be skipped without a word, and the start then said
45 seconds later that the engine gave no code.

**A failure's `detail` is a clause.** Both places it is shown put the
engine's name in front ("OpenCode did not sign in: " on a phone, and "… was
not signed in for debbie on ops-box: " from the machine, which adds the
full stop), so the runner's own sentences have no subject and no full
stop. An engine's own words are passed on as they are.

**Refused before anything is sent**, by the coordinator, where it can
tell: a sign-in for yourself asked with no signed-in identity
(`not_signed_in`: it is kept for the person who signs it in), or sent to a machine older than 25, which requires `member`
and would refuse the request as malformed (`host_outdated`, saying to
update fleetwright there); no such member (`no_member`), an asker who may not act for it
(`not_custodian`, `custody_unknown`, `not_signed_in`), a machine older than
the verb (`host_outdated`: "update fleetwright on …"), and a machine that
reported its engines and does not run this one (`no_engine`). The machine
is named and never chosen: with several permanent machines and none named
the refusal lists the ones that run the engine (`ambiguous_host`), and a
temporary machine or a box somebody else enrolled is refused
(`host_unavailable`), because a sign-in is kept where it is made; both say
which machines would take it. The same id sent again while the machine is
still answering the first is refused (`in_flight`) with what to do: wait
for the first answer where that request is still open, or ask again in a
few seconds where it was given up on. A start can take 45 seconds to get
its code, and a second copy of it is not a second sign-in. The coordinator passes the machine's answer through, leaves
`status` out of its audit ring, and keeps nothing of a sign-in but what
machines report.

**Refused by the machine**, each with a sentence: it is not approved for
the member's vault (`not_approved`, on `start`), or the vault has not told
it yet whose it is approved for (`approval_unknown`, on `start`); it could
not sign or seal its answer (`answer_unsigned`, with the code and the
account withheld; a phone is told its screen asks again by itself, an
agent to ask again), or was given a `reply` nothing can be sealed to
(`bad_params`, before anything is started); it does not run the
engine (`no_engine`, for every action, saying what keeps it off: its
sessions are not in a container, it cannot read its own setting, its image
does not have it, a machine admin turned it off, or its own settings leave
it out; where a phone can change it, that it is changed from the machine's
page; and never a variable's name); its session image is not fetched
yet (`no_image`); Podman is missing (`no_podman`) or the member's way out
behind an egress list could not be made (`no_egress`); no code came
within 45 seconds of the start (`no_code`) or the container ended before one
(`signin_failed`); what the container gave as the page and the code did
not read as them (`unreadable_code`), or the page was not the provider's
own (`wrong_page`); device code is off for the account (`device_code_off`);
a sign out is under way (`busy`, said to a start and to a second sign
out, each with when to ask again) or the engine would not sign out
(`signout_failed`, which changes nothing the machine reports); the machine
cannot read its own record (`state_unreadable`, which is cannot tell and
is never answered as nobody signed in) or cannot write to it
(`state_unwritable`, with nothing begun); it did not hear how the last
attempt ended and could not ask the home (`cannot_tell`, which carries no
state and is asked again by asking again); its hub is older than its
sidecar (`hub_outdated`, which names the machine and says to update
fleetwright there and restart it). On a `start`, a machine that could not
take the vault's last answer for the vault's own says why and what ends it
(`approval_unknown`; [vault.md](./vault.md), "On the box").

## What a machine reports

**The image decides what a machine can run, and the machine's own settings
may narrow it** (protocol 25). Narrowing always wins: nothing turns on an
engine the image does not carry, and nothing in the image turns on one the
machine has turned off.

The fleet publishes four session images, and which one a machine's sessions
run in is its *variant* (`sandbox` in [intents.md](./intents.md)). A box
cannot see into its image cheaply, so it reads the variant off the image's
tag, as it always read whether the image had a browser:

| variant | tag | what it adds | what it can run (`enginesImage`) |
|---|---|---|---|
| `minimal` | `:latest` | nothing, the default | `claude-code` |
| `browser` | `:web` | Chromium | `claude-code` |
| `engines` | `:engines` | Codex and OpenCode, at pinned versions | `claude-code`, `codex`, `opencode` |
| `browser-engines` | `:web-engines` | Chromium, Codex and OpenCode | `claude-code`, `codex`, `opencode` |
| `custom` | any other image | whatever it was built with | `null`: the operator names them |

What a machine reports:

| health field | what it is |
|---|---|
| `engines` | the engines it runs now, `claude-code` always first. `null` when it cannot tell (it cannot read what is turned off, or which image it is on), which is never said as an empty list; the box then runs Claude Code alone until it can |
| `enginesImage` | what the image can run, from the table above, `claude-code` first. `null` for a custom image, whose engines come from `FLEETWRIGHT_ENGINES`, as they always did |
| `enginesOff` | the engines turned off on this machine (`[]` when none, and always on a custom image, where they do not apply; `null` when the file cannot be read) |
| `apiProviders` | the metered API providers a session here may bill to ([api-engines.md](./api-engines.md)); `[]` while `engines` is `null` |
| `apiProvidersOff` | the providers turned off on this machine (`[]` when none, `null` when the file cannot be read) |

All five come from one reading on the box (`engineReport` in
`src/core/engine-box.js`), so they agree with each other.

`engines` is worked out in this order. Sessions must run in a container
with the session's socket, or the machine runs Claude Code alone, as
before. On a published variant, the image's engines; less any that
`FLEETWRIGHT_ENGINES` leaves out, when it is set; less the ones turned off
on the machine (`enginesOff`). On a custom image, `FLEETWRIGHT_ENGINES` is
the whole of it, as it always was, and a wrong word there is still a
session that says the command was not found. The engines turned off do not
apply there and are reported as `[]`, so a list left from when the box was
on a published image does not quietly narrow what the operator named.
`apiProviders` follows the same rule one level down, while OpenCode runs
here. On a published image with neither variable set: every provider. With
`FLEETWRIGHT_API_PROVIDERS` set: the ones it names. **Wherever
`FLEETWRIGHT_ENGINES` is set**, on a custom image or on a published one,
which is how a box set up before 25 was told about its engines: only the
providers `FLEETWRIGHT_API_PROVIDERS` names, and none when it names none,
as before 25, so such a box asks no vault for anybody's key until its
operator names a provider. On every image, less `apiProvidersOff`, which
does still apply.

The engines are added to an image at build time (`WITH_ENGINES=1`,
`sandbox/Containerfile`), and the stock `:latest` has none.

`health.engineSignins` lists the sign-ins this machine was told of: one
entry a member and engine, `{ member, engine, since }`, for each sign-in
made here with `enginesignin` that has not been signed out and that no
session has since found ended. Member ids and no account: who it is signed
in as is in the answer to `status`, for whoever may ask. The coordinator
shows each entry only to somebody who may act for that member, and only
from a machine that acts for them. It is what lets a screen say *Signed in
on ops-box* and offer the sign-in only on a machine whose `engines` names
the engine (C-2). **Absent is cannot tell**, never signed out: a machine
older than protocol 22 sends no list, and so does one that cannot read
its own record. A sign-in pasted into the vault is not in it either,
because no machine was told it works (C-5). A person removed from the
fleet is no longer in it, on any of the fleet's machines that forgot them
("What it does not stop" says what stays for a member).

**A person's own sign-in** (protocol 25, made with no `member`) is an
entry of its own shape, `{ owner: "person.<tag>", engine, since }`, where
the tag is the same `ownerTag` the person's engine home is named by. No
address is on the wire. The coordinator works out each person's tag from
their address itself and shows such an entry only to the person whose tag
it is, from a box that speaks 25 and acts for them, an admin not included,
so nobody else learns that they are signed in to an engine, on
which machine or since when. A member's entries are unchanged.

**A machine sends the list only to a coordinator that has shown it speaks
22.** The filter above is the coordinator's, and one from before it
passes every health key it does not know to every member. Machines update
ahead of the coordinator in half a deploy, so a machine on 22 behind a
coordinator on 21 told the whole fleet who was signed in where. The
coordinator stamps its own version on every frame it writes that is not
an intent (a config frame, the answer to a key-list or vault request,
`vault-changed`), and a machine with a key asks for its key list seconds
after it starts. Until one has said 22 the health frame has no list,
which an older coordinator and every screen read as cannot tell. The
latest such frame is believed, so a coordinator rolled back under a
machine that stays up is heard too.

### The image, and narrowing it, on a box

**Choose an image that carries the engines.** That is the whole of turning
them on. From a phone, on the machine's page, *Session image* has four
choices: "No browser", "Browser", "Engines" and "Browser and engines"
(`sandbox` with `to`; the last two are protocol 25, and the coordinator
refuses them to a machine older than that, as a machine to update). Or in
`/etc/fleetwright.env`:

```
FLEETWRIGHT_SANDBOX_IMAGE=ghcr.io/thetechnetwork/fleetwright-session:engines
```

or `:web-engines` for the browser as well. A value that names one of the
four tags is the variant the box starts on, and a phone can still switch
it ([intents.md](./intents.md), `sandbox`). The `Sandbox image` workflow
builds and publishes all four. An image built on the box,

```
podman build --build-arg WITH_ENGINES=1 -t localhost/fleetwright-session:engines -f sandbox/Containerfile sandbox/
FLEETWRIGHT_SANDBOX_IMAGE=localhost/fleetwright-session:engines
```

is read by its tag as the same variant, pinned: it cannot be switched from
a phone, because the other tags were never built there, and its engines are
the image's, cut to `FLEETWRIGHT_ENGINES` where that is set. Add
`--build-arg WITH_CHROMIUM=1` and tag it `:web-engines` for both. A box that
builds its own `localhost/` image when it is missing (auto-build, on by
default) turns the engines' layer on for these two tags itself. Any other name is a custom image, and
its engines are what `FLEETWRIGHT_ENGINES` names.

Sessions must also run in a container with the session's socket
(`FLEETWRIGHT_SANDBOX=1`, and the socket not turned off), as every engine's
always did. Running sessions keep the image they started in; the next new
one uses the new image.

**Nothing else is needed.** On an image with the engines, both run and
every API provider is offered while OpenCode runs. A person brings their
own sign-in or key ([Credentials](#credentials)); a member's custodians
bring the member's.

**Narrowing, from a phone.** The machine's page has an *Engines* section:
"Claude Code", "Codex", "OpenCode", and under OpenCode "OpenRouter" and
"Vercel AI Gateway". Each row says one of:

| the row says | when |
|---|---|
| "Runs here" | the machine runs it now. Claude Code always does |
| "Turned off on this machine" | its admins turned it off (`enginesOff`, `apiProvidersOff`); or the image has it and the machine's own settings on the box leave it out, which no switch on a phone reaches |
| "Needs sessions in a container" | the machine does not say its sessions are contained (`sandboxed`), so it runs Claude Code alone |
| "Not in this image" | the image cannot run it. "Use the image with engines" appears once, under the first row it would change, for somebody who may act on the machine and only when its image can be switched |
| "Unknown" | `engines` is `null`: the machine cannot tell, and every row says so |

A provider's row says what OpenCode's says while OpenCode does not run, and
the one thing to press is on OpenCode's row. Somebody who may act on the
machine sees a switch on a row the machine's own setting decides, which
sends `boxengines`; nobody else does. **An engine's switch is drawn only on
a published image**: on a custom image the engines are what the operator
names on the box, and the row says "Turned off on this machine" with
nothing to press. A machine older than 25 shows no Engines section, and its
*Session image* offers only the first two choices, because it would refuse
the other two.

`boxengines` ([intents.md](./intents.md)) is the machine's narrowing: the
engines turned off, and the API providers turned off. With no lists it
reads. A list it is sent replaces what is off of that kind, `""` turns
nothing off, and a list left out is left as it was. Only a machine's admins
may set it, and on a box that pins its admins (`pinned-admins.json`) a
write, `""` included, is box-wide like `sandbox` with a `to`, taken only
from a pinned admin, signed or by a delegation of theirs (`isBoxWide`,
`src/fleet/host/pinned-admins.js`); a read reaches nobody and is not held
to this, and the MCP server does not offer it unless an operator allows
it (`DEFAULT_DENY`). It is kept on the box in its state directory beside the
session image's variant (`engines-off`, `providers-off`, mode 0644, renamed
into place so a lost write leaves the old list or the new one), and on the
box it is `/boxengines [--engines=<list>] [--providers=<list>]`. It answers
in words and with the two lists as they now stand
(`{ ok, text, enginesOff, apiProvidersOff }`), and the machine sends fresh
health at once, as it does after `sandbox`, so the page shows the change
without waiting for the next report. A box that cannot read either file
says so and runs Claude Code alone until it can.

**On a custom image an engines write is refused**, and nothing is written,
not even a providers list sent with it: the engines there are the
operator's setting alone, and a list written anyway would answer as if it
had done something and then take effect unasked the day the box moved to a
published image. The box answers, with the two lists as they stand: *"This
box runs sessions in an image of its operator’s own, whose engines come
from its operator’s setting on the box, so they are not turned off or on
from here. Nothing was changed."* A write of `providers` alone still
applies there. A box that cannot tell which image it is on changes no
engine either, and says so: *"This box cannot tell which image it runs
sessions in right now, so it changes no engine. Nothing was changed."*

**Narrowing, on the box.** `FLEETWRIGHT_ENGINES` and
`FLEETWRIGHT_API_PROVIDERS` in `/etc/fleetwright.env` still work and now
narrow: on a published image each is a list of what may run, and anything
it leaves out is off whatever the image or a phone says. Unset, it narrows
nothing, with one exception: wherever `FLEETWRIGHT_ENGINES` is set, an
unset `FLEETWRIGHT_API_PROVIDERS` still means no provider, as it did before
25. On a custom image `FLEETWRIGHT_ENGINES` still names the engines,
because there is no image to read them from, and `FLEETWRIGHT_API_PROVIDERS`
names the providers. A change here needs
`systemctl restart fleetwright`.

**A box already on the `:engines` image changes with this release.** Before
25 a box did not know `:engines` as a variant: it was a custom image, and
the box ran only what `FLEETWRIGHT_ENGINES` named, and offered a provider
only once `FLEETWRIGHT_API_PROVIDERS` named it. Now it is a published
variant, so a box on it with neither variable set offers Codex, OpenCode and
both API providers. A box on it with `FLEETWRIGHT_ENGINES` set, which is how
the docs said to set one up before 25, still offers no provider until
`FLEETWRIGHT_API_PROVIDERS` names one. A member's start on an API key still
waits for a manager's approval ([api-engines.md](./api-engines.md)). To keep
a box with neither variable as it was, turn the rows off from its page.

**On a box behind an egress allowlist** (`FLEETWRIGHT_SANDBOX_EGRESS=allowlist`,
or `observe`, which watches with the same lists;
[security.md](./security.md)), the hosts an engine needs are added for you,
for its owner on that box and nobody else. Each person whose sessions run
there has a proxy of their own (`agent-egress-proxy-<tag>`, its settings
under `egress/<tag>/`), on their own network, and each proxy's list is:

- the four hosts Claude Code cannot work without, and the working set
  every allowlist has (GitHub, the npm registry);
- `FLEETWRIGHT_SANDBOX_EGRESS_ALLOW`;
- the hosts of the engines that person's sessions running on the box are
  on, the session being started or resumed included, and of any engine
  sign-in of theirs that is waiting for its code there, so a session
  started meanwhile does not cut a waiting code's way out. An OpenCode
  session on an API key reaches that provider's host instead of Copilot's;
- for the short container a sign-in or a sign out runs in, the engine's
  hosts, added to what the person's list already lets through and taking
  nothing off it, so a sign-in never cuts off a running session's
  provider. A sign out's engine counts among the person's hosts until it
  finishes, as a waiting sign-in's does, since its container reaches the
  provider to end the sign-in.

So one person's Codex session opens `chatgpt.com` to their own sessions and
not to anybody else's on the box. A list that changes is written beside
that person's lists and renamed into place, and their running proxy reads
it on a signal, so nobody's live tunnels drop; under the allowlist a
tunnel to a site the new list no longer has is closed. A proxy that does
not answer the signal within three seconds is replaced, which drops that
one person's tunnels for a second and nobody else's
([security.md](./security.md) G16; [egress.md](./egress.md), "The
proxy"). The same is true under `observe`. A person's proxy is made or
changed one request at a time, and each request's list is worked out when
its turn comes, not before it waits, so a session or sign-in of theirs that
began meanwhile is on it. Two starts of theirs at once wait for each
other instead of racing for the container's name, and a proxy of that name
that another process started first is kept when it already carries the
same list and replaced when it does not. Other people's go on beside it.
If a person's list cannot be worked out, `ensureEgress` answers
`ok: false` with the reason rather than throwing, and the session or
sign-in that asked is refused with it.
When a box restarts, each person's list is worked out once from every
session of theirs being brought back, so their proxy is not replaced once
a session, cutting the tunnels of the ones restored before. Before this, one proxy served
every person on a box and an engine's hosts had to be added to
`FLEETWRIGHT_SANDBOX_EGRESS_ALLOW` by hand, for everyone. `fleetwright doctor --egress` checks the limit on the
box with two throwaway people's networks, proxies and containers, and
[egress.md](./egress.md) says what each line it prints means and what CI
measured.

**The shared proxy from before**, `agent-egress-proxy`, sat on every
person's network at the address their sessions are told. When a person's
own proxy first starts, the shared one is taken off that person's network
(`podman network disconnect`) and their own takes the address. Nothing
removes the shared container: once it is on nobody's network it carries
nothing, and `podman rm -f agent-egress-proxy` clears it.

The hosts that are added (`ENGINE_HOSTS` and each provider's `hosts` in
`src/fleet/protocol/engines.js`, and `hostsFor`):

| engine, and what it is doing | hosts added |
|---|---|
| `codex`, signing in on the machine or a session on a ChatGPT sign-in | `auth.openai.com` for the code, the tokens and renewing them, and `chatgpt.com`: Codex asks it about the account's workspace before it calls a sign-in done and before every turn, and without it a sign-in is reported failed and not kept |
| signing `opencode` in to Copilot on the machine | `api.githubcopilot.com`, OpenCode's host, added as for a session; the sign-in itself needs only `github.com`, which is already allowed |
| `opencode`, a session on Copilot | `api.githubcopilot.com` |
| `opencode`, on OpenRouter | `openrouter.ai` |
| `opencode`, on Vercel AI Gateway | `ai-gateway.vercel.sh` |

Optional, not added, and each engine carries on without them. A box that
wants them names them in `FLEETWRIGHT_SANDBOX_EGRESS_ALLOW`:

| engine | host | for |
|---|---|---|
| `codex`, at every start | `github.com`, `api.github.com` (both already allowed) | its list of plugins (`git ls-remote https://github.com/openai/plugins.git`) |
| `opencode`, at every start | `models.opencode.ai` | a newer list of models than the one it shipped with. This was written here as `models.dev`, which 1.19.6 does not ask for |
| `opencode`, at every start | `registry.npmjs.org` (already allowed) | what its plugins depend on |

The rows for signing in and for the start of a session are measured: the
real engines were given a proxy that refuses everything, set as a box sets
its own, and these are the hosts they asked it for. Both engines go through
the proxy. The hosts a turn itself reaches were not measured, because no
turn was sent, and the two metered providers' rows are from OpenCode's
documentation. An engine that cannot reach its provider ends its turn as
`error` and hands nothing on; for Codex's `chatgpt.com` the detail names
the host.

## Starting

`start` carries `memberEngines`, written by the coordinator from the
member's record and the machine's report: the member's list, in order, less
the engines this machine does not run.

- If none is left, the start is refused, naming the engines the member has
  and the ones the machine runs.
- If some were left out, the reply says which.
- **Protocol 21.** A host older than 21 runs Claude Code and nothing else. It
  is sent a member whose list is `claude-code` alone, with no model named,
  exactly as before. Any other list is refused for that host: it would run
  the session on Claude whatever the member says.

### A session of your own

A person's own start, with no `member`, carries `engines` (protocol 25):
their own list, in the order to try, in the same form as `memberEngines`
(`claude-code,codex=<model>`, `opencode=<provider>/<model>`). It is in what
the person signs, so the coordinator passes it on as it was signed and
never cuts it, which would break the signature. A start that carries both
`member` and `engines` is refused (`bad_params`): a member's engines are
its record's. One with no signed-in identity behind it is refused
(`not_signed_in`): it runs on somebody's own
sign-ins.

**A start with no member and no `engines` runs Claude Code.** `memberEngines`
is the coordinator's to write and in nothing the person signed, so on such a
start the box drops it rather than let the coordinator alone move a plain
session onto another engine, or onto a paid key ([security.md](./security.md)
§4.1).

- **Where.** With no machine named, the coordinator prefers a machine that
  speaks 25 and whose `engines` has the first engine in the list. It is
  only a preference: with none, the start goes where it would have.
- **What the machine runs.** The coordinator refuses a machine that
  reported its engines and runs none of the list (`no_engine`, naming both
  lists). Otherwise the box asks its own hub what it runs at that moment,
  not the last health frame, keeps the engines it runs and the API
  providers it bills to, and leaves out the rest. What it left out comes
  back in the reply, in its sentence ("It runs without …, which … does not
  run.") and as `enginesLeftOut`, each in the form the list travels in, so
  nobody reads a started session as running every engine they named. Only
  when nothing is left does it refuse (`no_engine`), saying what it left
  out. When its hub does not answer, or cannot tell which engines it runs,
  a list that names anything beyond Claude Code is refused (`cannot_tell`)
  and nothing is started: cannot tell is not Claude Code alone.
- **Resumed later.** A session's engines are checked again on every
  resume, every move to its next engine and every restore at boot: one on
  an engine the machine no longer runs, or on a provider it no longer
  offers, is refused in words and not relaunched, and the box hands it
  nothing to run on (`engine_off`). A restore at boot brings a session back
  on the engine it was on and, for one with no member, on its owner's own
  engine home. One it cannot bring back that way is marked `error`, with
  the reason in its detail ("restore failed: …"), is not restored on the
  next boot either, and nothing is launched in its place: never Claude
  Code without a word. Its engines' hosts are not put on its owner's proxy.
- **Brought back on Codex or OpenCode is a new conversation.** Only Claude
  Code takes `--resume`, and the conversation id a session's record keeps
  is Claude Code's. A session resumed or restored on an engine behind the
  runner starts that engine afresh in the same workspace, and its record
  and the reply say so: "restarted on Codex; its conversation was not
  resumed". Runner sessions record no conversation id of their own, so one
  that only ever ran on Codex or OpenCode is not resumed or restored at
  all, as before.
- **Older machines.** A machine older than 25 is refused by name
  (`host_outdated`), as one to update: it would drop the list and run the
  session on Claude Code.
- **Whose sign-in.** A session of your own runs on your own engine home on
  that machine (`fw-engine-own.<tag>`) and your own vault, as your Claude
  sign-in does, never on the home of a member filed under your address.
- **No approval to spend your own key.** A start as a member with an engine
  on an API key waits for a manager's approval ([api-engines.md](./api-engines.md)).
  A person's own start on their own key does not: it is their own money.
- **Where engines run at all.** Only in a container with the session's
  socket, so a Mac or a box with the sandbox off runs Claude Code alone, and
  only a box's admins start sessions on a box with no sandbox, as before.

On a phone this is New session, under "Yourself": a row, "Engine", with
Claude Code as the default, Codex with an optional model, and OpenCode with
a model it requires. Where the machine picked does not run the engine, the
row says so ("ops-box does not run Codex.") and Start is not offered.
Where the machine has not said, only Claude Code is offered, with "This
machine has not said which engines it runs."

## Where it shows

- **MCP**: `fleet_member` takes `engines`, in order; `fleet_members` prints
  them; `fleet_health` prints what each machine runs.
  `fleet_engine_signin` is `enginesignin`, with the same four actions and
  the same refusals. It is withheld unless an operator allows it
  (`FLEETWRIGHT_MCP_ALLOW=enginesignin`), like the other tools that move a
  sign-in, and an MCP client acts on a delegation, so a box takes it only
  under a grant that carries `enginesignin` and names the member. Its
  caller cannot check the machine's signature, having no vault answer to
  check it against, and sends no `reply`, so its answers are in the clear:
  the tool's description and every answer the fleet gives it, a refusal
  included, say that none of it is verified. Since 25 its `member` is
  optional, for a sign-in of the caller's own, with the same warning, and
  `fleet_start` takes `engines` for a session of the caller's own.
- **Both phones**: Engines on a member's edit page, to add, remove, reorder
  and name a model; under a member's Credentials, for Codex and for
  Copilot, *Sign in on a machine* where a connected machine runs the
  engine, the code and its page, where each stands, and *Sign out*; the
  paste fields behind *Paste a sign-in instead*, with which machine holds
  a pasted Codex sign-in; the engine a session is on, and each handoff, on
  the session's page and the task's.
- **Both phones, for yourself** (protocol 25): under You › Credentials ›
  Engines, for a person with no member record, four rows: Codex, GitHub
  Copilot, OpenRouter API key and Vercel AI Gateway API key. "Sign in on a
  machine" is offered only where a machine approved for your vault reports
  the engine and speaks 25, then "Paste a sign-in instead", Forget and Sign
  out, in the same sheet a member's sign-in uses, with no member named. The
  "Engine" row on New session ("A session of your own", above). On a
  machine's page, *Session image* with its four choices and the *Engines*
  section ("The image, and narrowing it, on a box").
- **The signing page**: the two pasted items under a member's Credentials.
  It does not sign an engine in on a machine.

## Before the first sign-in on a phone

The first time a person signs Codex or OpenCode in on a phone, or keeps an
API key OpenCode runs on, the phone says first what happens to it: who it
is used for, where it is kept, who could read it there, and how to take it
back, with **Continue** and **Not now**. A sheet on iOS. On Android a page
of its own, the title in its top bar, because there anything longer than a
sentence is a full-screen page ([design-system.md](./design-system.md),
"How far it reaches"); its Done and Back do what Not now does. It is the
phone's alone: no protocol, coordinator or host changed for it, and no
machine is told it was shown.

**When.** Before the first of these on that phone for that engine, whoever
the credential is for:

| engine | what it comes before |
|---|---|
| Codex | *Sign in on a machine*; *Paste a sign-in instead* |
| OpenCode | *Sign in on a machine* (GitHub Copilot); *Paste a token instead*; *Keep*, or *Replace*, on an OpenRouter or Vercel AI Gateway API key |

It is kept by engine, not by item, so a Copilot sign-in and an OpenRouter
key share OpenCode's one. It is not shown on the app's first launch.

**Whose it is** decides three of the sentences, and is read from what the
request names:

| | whose | where it is asked |
|---|---|---|
| **A** | your own, naming no member (`fw-engine-own.<tag>`, protocol 25) | You › Credentials › Engines, for a person with no member record |
| **B** | your own, where the vault names your own member | You › Credentials, which draws your own member's rows |
| **C** | a member's, called `{name}` below | that member's Credentials, by one of its custodians |

**What it says.** *Before you sign in Codex* or *Before you sign in
OpenCode*, then these, in this order, each only where it applies:

1. Always.
   - A: *It is used for sessions you start as yourself, and never for anybody else’s.*
   - B: *It is used for sessions started as you, by you or by anyone this fleet lets start sessions as you, and never for anybody else’s.*
   - C: *It is used for sessions started as {name}, by anyone this fleet lets start sessions as {name}, and never for anybody else’s.*
2. Signing in on a machine: *Signed in on a machine, it stays on that
   machine and is never put in a vault or sent through the fleet.*
3. Pasting a sign-in, or keeping an API key.
   - A and B: *Pasted, it is saved in your vault, and only machines approved for it are handed it.*
   - C: *Pasted, it is saved in {name}’s vault, and only machines approved for it are handed it.*
4. Always: *Whoever has root on a machine that holds it can read it.*
5. Always.
   - A: *On a machine that limits where sessions reach, the hosts it needs are opened for your sessions there and nobody else’s.*
   - B: *On a machine that limits where sessions reach, the hosts it needs are opened for sessions that run as you there and nobody else’s.*
   - C: *On a machine that limits where sessions reach, the hosts it needs are opened for {name}’s sessions there and nobody else’s.*
6. Codex only: *Codex renews it where it runs, and a renewal ends every
   other copy.*
7. An API key only: *An API key is billed by its provider, and no budget in
   this fleet counts what it spends.*
8. How it is taken back, by what is being added.
   - A sign-in on a machine: *Sign out removes it from that machine; signing out at the provider ends it everywhere.*
   - A pasted sign-in: *Forget takes it out of the vault, but a machine that has already used it keeps its copy until it is signed out there; signing out at the provider ends it everywhere.*
   - An API key: *Forget takes it out of the vault, and machines drop their copy the next time they ask the vault; a session already running keeps it until it ends, and revoking the key at its provider ends it everywhere.*

Each is a fact this page or [security.md](./security.md) already states:
whose sessions a credential runs ("Credentials", above, and "A session of
your own"), the vault and the box's service user (the credential table in
security.md), the egress proxy ("The image, and narrowing it, on a box"),
one machine for a Codex sign-in and a pasted copy that outlives Forget on
a machine that used it ("A pasted sign-in, the fallback"), and no budget
for a key ([api-engines.md](./api-engines.md)).

**Where "shown" is kept.** Once on each phone for each engine.
**Continue** marks it and then does what the button pressed does. **Not
now** marks nothing and starts nothing, so it is shown again the next
time. A mark that could not be written leaves it unseen too.

- **iOS**: a Keychain item, service
  `network.thetech.fleetwright.engine-first-use` and the engine as its
  account, with `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`, the
  same as the app's other Keychain items: never in a backup and never on
  another device. Not `UserDefaults`, which an iCloud restore carries to a
  new phone.
- **Android**: a file for each engine in an `engine-first-use` folder
  under `Context.noBackupFilesDir`, private to the app. It stays on that phone under Android's own backup and device-to-device
  transfer rules, which both leave that directory out. Some manufacturers'
  migration tools may still copy an app's data to a new phone, and there
  the mark may go with it. Not the app's shared preferences: a
  device-to-device transfer ignores `android:allowBackup="false"` on
  Android 12 and later.

## What it does not stop

- **A code is only as checked as whoever shows it.** For a phone that
  sends `reply` and makes the checks, the coordinator cannot read the
  code, cannot put one of its own in its place, and cannot say who a
  sign-in ended on or how an attempt ended: the machine seals all of it
  to the phone and signs it with the key a custodian approved for the
  member's vault ("The machine signs what it answers"), and the phone
  draws nothing in the sheet from outside the seal. This list said "two
  things are still open, and only these", and a second outside review
  found two more, both since closed: the sentence beside the seal was the
  coordinator's to write and the phones drew it, and the vault's answer
  that tells a machine it is approved was the coordinator's to write too.
  What is open now:
  **A phone that skips the checks** shows whatever arrived: one
  that sends no `reply` is answered in the clear, and one that opens
  `sealed` without holding the key to the member's approved machines, or
  without checking the signature, has only shown that somebody knew its
  public key. The checks are each app's to make, and the wire cannot make
  them for it. **A phone or a machine from before those two fixes** does
  what it did: such a phone draws a refusal's sentence as it came, and
  such a machine takes any vault answer that opens. **The MCP path** has
  none of it: its caller holds no vault answer to compare a machine's key
  with and no key to seal to, so its answers are clear, the coordinator
  reads the code as it carries it and could change it or enter it first
  under an account of its own, or say a sign-in is on an account it is
  not on, and the tool says so in its description and after every answer
  that is not a refusal, whatever the answer holds.
- **OpenCode names no account**, so for a Copilot sign-in there is no
  *Signed in as* for a person to find wrong, sealed or not.
- **A machine cannot tell a grant for some of a vault from one for all of
  it.** The vault's answer to a box does not say which it has, so a box
  approved for one named item of a member's vault takes a `start` for that
  member. A phone can tell, from the grant's `only`, and counts only a
  grant for the whole vault, as it does before sealing an admin's sign-in
  to a machine.
- **OpenAI's terms are the owner's to weigh.** OpenAI's page for the app
  server says "App-server authentication has never been permitted for
  commercial or hosted services." Signing Codex in on a fleet's machine
  is authentication through the app server. Whether a given fleet is such
  a service is not something this code can tell.
- **Device code can be switched off.** For a ChatGPT account or a whole
  workspace. Codex then answers that it is not enabled, the start says so
  in Codex's words, and what is left is the pasted file.
- **A pasted sign-in is a copy.** Whoever pasted a Codex `auth.json` still has
  the original on their own computer, and the first of the two to renew ends
  the other. Signing in on the machine does not have this: the sign-in is
  made there and exists nowhere else.
- **A member's sessions can write that member's engine home, and the
  attempt's word is in it.** A session can read it, copy it and remove it,
  like any file there. Removing it, or the sign-in, makes a machine that
  did not hear an ending record that the attempt signed nobody in, and
  somebody starts again. After a code was approved a session can put
  another file where the sign-in was and leave the word: the machine then
  says the attempt signed in, which it did, says nothing of who, and
  whether what is there works is the engine's to say before a turn. What
  a session cannot do is know an attempt's word before the runner writes
  it, so it cannot make a code nobody approved look approved. A session
  image from before the word, and a mark an earlier release left in the
  record, never match: an approval the machine did not hear is then
  recorded as `lost`, once, and signing in again mends it.
- **A machine says what it was told, not what is true now.** `engineSignins`
  and `status` report a sign-in from the moment the engine said it
  succeeded, or the home was found to hold the one an attempt made after an
  ending the machine did not hear, until somebody signs it out or a session
  of that member finds it ended. A sign-in revoked at the provider and not yet used by a
  session is still reported as signed in: asking the home says a sign-in
  is there, never that it still works, which only the engine can say and
  only before a turn. And `engineSignins` has no way to say cannot tell
  about one member: while an ending is unheard and unasked, the list
  carries that entry as it was recorded, and `status` is where the
  machine says it cannot tell.
- **Two processes can spend one Codex refresh token.** Codex serializes its
  writes to a shared `CODEX_HOME` with lock files, and two sessions of one
  member renewing in the same moment can still both present the old token.
  One of them ends its turn as `auth`. Read from Codex's source, not seen.
- **Whose GitHub account OpenCode is signed in to is not known here.**
  OpenCode keeps a token and no name, so a Copilot sign-in is reported
  with no account beside it.
- **The model check believes the engine.** An agent that reports one model
  and runs another is not caught. What is caught is the case that was seen:
  an agent that says which model it fell back to.
- **`HANDOFF.md` holds what the engine printed last**, which may be anything
  the session had on its screen. It is quoted in a fence the text cannot
  close, so it stays a quotation, and it is still the session's own words in
  a file the next engine is told to read.
- **A person removed from the fleet loses their engine sign-ins on each
  machine that forgets them**, with everything else it kept in their name
  (`src/core/forget-person.js`): an attempt of theirs that is waiting is stopped, their entries are
  dropped, and both their engine homes (`fw-engine-person.<tag>`, a
  member's under their address, and `fw-engine-own.<tag>`, their own) are
  removed with the sign-ins in them. A volume Podman will not remove, or a record that
  cannot be changed, makes the machine's answer a no, and the coordinator
  asks it again. One thing stays: an entry written by the one release
  before the volume's name was kept beside it names nobody's address, so
  it is still reported until a session finds the sign-in gone. The volume
  is removed all the same.
- **A removed agent member loses its engine sign-in on a machine when that
  machine next takes the vault's list**, which it does every ten minutes
  and whenever a signature names a key it has not seen. Nothing is sent to
  a machine when a member is removed, and nothing needs to be: the sidecar
  already holds the minter's signed list of who is a member and checks
  every member start against it, so it is not the coordinator's word. Each
  time it takes a list that is not the one it last told, it tells its hub
  the ids (`POST /api/engine-members`; `keepMembers` in
  `src/core/engine-signin.js`). For an id the hub holds something under and
  the list no longer names, it stops any attempt, drops every entry so the
  member is no longer reported, and removes `fw-engine-<id>`, including a
  home a pasted sign-in was staged into that it recorded nothing of. Gone
  can be told from not listed yet: nothing is signed in, and no home is
  made, for a member the list did not name at the time. So a member filed
  later under the same id starts with nothing of the first one's.
  What stays, and for how long:
  - Until that next list, up to ten minutes, the home and its entry are as
    they were. A removed member has no session to mount it into.
  - A machine that holds no list it may still use (none yet, one past its
    age, a minter from before members) tells its hub nothing, and
    everything stays until it holds one.
  - A machine that is off, or whose hub is older than this, keeps the home
    until it is back and updated. An operator removes it sooner with
    `podman volume rm fw-engine-<id>`.
  - One list without the id is enough: there is no second look, because
    waiting for one is the time in which an id filed again would find the
    last member's sign-in. A wrong list costs signing in again.
  - A person's homes, `fw-engine-person.<tag>` and `fw-engine-own.<tag>`,
    are never removed this way. They are named by the person's address and
    are theirs while they are in the fleet, whatever member records name
    them; only their entries under a record that is gone are dropped.
- **An engine's hosts are opened for its owner, not for one session.** On a
  box behind an egress allowlist a person's proxy lets through the hosts of
  every engine their sessions there run, so while one of their sessions is
  on Codex, a Claude Code session of theirs on the same box reaches
  `chatgpt.com` too. A proxy per session would need a network per session,
  and that is not built. Nobody else's sessions on the box reach them
  ([security.md](./security.md) G16).
- **A machine's admins narrow what it runs for everybody.** Turning an
  engine off on a machine is the box's setting, not a person's: a sign-in
  a person made there stays in their engine home, and no new session of
  theirs on that machine runs the engine until it is turned on again.
- **A session on OpenCode or Codex that sits still is not restarted**, and
  nothing says it is stuck. An engine waiting out a provider's rate limit
  looks the same from the pane.
- **A session can say its own turn ended any way it likes.** TurnEnded comes
  over the session's socket from a process inside the session. A lie there
  puts a wrong word on a screen, or starts the member's own next engine in
  the same workspace. It names no other session and reaches no other vault.
- **A pasted sign-in ending is not told to a member's custodians.** The
  session says so; the fifteen-minute check that tells custodians about a
  Claude sign-in does not look at these. One made on the machine is told:
  the session that finds it ended is what marks it, and the machine's
  `engine.signin` reaches the custodians' phones.
- **Limit detection for an ACP agent reads the error's words**, because the
  protocol has no field for it, and so does a key or a token its provider
  refuses. One worded in a way nobody has seen is an `error`, and hands
  nothing on. Claude Code names the error in its
  `StopFailure` hook (`rate_limit`, `billing_error` and the rest) and is read
  by that name; its words are read only where a version sends no name.

## Tests

`test/engines.test.js` (the list and the line a start carries, TurnEnded
from Claude Code's hooks, the choice of the next engine, the handoff note,
the commit on a real checkout and only on the task's branch, what the
session manager records, and that the runner's copies of the shared words
match), `test/engines-launch.test.js` (a start from the fleet through the
real launch, tmux and the runner: no wait for a link, the task on the first
note, and three engines in turn), `test/engines-run.test.js` (each adapter and the runner against a
stand-in server speaking the published protocol: sign-in, the model check,
a turn, a limit, a refusal, a permission request, the sign-in staged and
handed back when it changes and as the session stops, OpenCode told to ask,
the tokens in a sign-in withheld and the issuer beside them not, a line
and a message bounded, Codex's five sentences for a sign-in it could not
renew, a key kept out of the engine home, a home's ended sign-in giving way
to a pasted one, and a pasted one handed back by every session that renews
it),
`test/engines-hub.test.js` (TurnEnded and the sign-in on a
session's socket, the launch command, what the watcher says as a session
moves), `test/engines-coordinator.test.js` (the list a start carries, the
protocol 20 refusal, the task's handoff), the engine items in
`test/vault.test.js` (kept, one machine for a Codex sign-in, only to a box
that takes them), and `test/engines-in-apps.test.js`. Signing in on the
machine: `test/engine-signin-run.test.js` (the runner's sign-in mode
against stand-ins for `codex app-server` and `opencode serve`: a code, a
sign-in, a failure in the engine's words, the 15 minutes, device code not
enabled, a cancel, a sign out, no token in anything printed; an approval
that comes after a kept connection would have been cut; the engine started
on a home of the run's own and only its sign-in copied out; a page that is
not the engine's own refused; a sign-in Codex wrote and then called failed
not kept; a home that already holds a real sign-in still given its page;
a string a session left in the home's file taking nothing out of what the
runner says; an attempt's word left beside the sign-in it made and by no
other; a home that would not read said as cannot tell; and what counts as a
sign-in, row by row as the real engines answered. Every test there has a
bound of its own and ends the sign-ins it began, so a fix taken out fails
a test by name in seconds, where the file used to sit until it was
killed), `test/engine-signin-hub.test.js` (the box, through a
stand-in Podman and the real runner: the volume and its name, one attempt
at a time, what is kept, a restart or a dead container asking the home
what became of a code and saying cannot tell until it could, a file in the
home that the attempt did not make never recorded as its sign-in, a code
past its life by the clock not said to be waiting, who may and
who may not,
a delegation that does not name the member, and no token in any answer,
file, event or log line), `test/engine-signin-answer.test.js` (the vectors
both phones check an answer against: a signed one with every field of it
changed in turn, and a sealed one with the key that opens it), the
sign-in tests in `test/vault.test.js` (a box not approved for the
member's vault, one the vault has not answered, the signature over a real
answer, a reply cache with no code in it, and a sealed answer as the
coordinator sees it and as the phone that asked opens and checks it),
`test/engine-signin-coordinator.test.js` (the
refusals before anything is sent, the protocol 21 refusal, who is shown
which machine's sign-ins, and who is told when an attempt ends).

Protocol 25 adds, on the box: `test/engines.test.js` (what a box runs by
image, by its operator's list, by its admins' switches, and on an image of
its own; `boxengines` reading, replacing one list and leaving the other,
and `""` turning everything back on), `test/sandbox-variant.test.js` (the
engines variants as their own tags), `test/engines-hub.test.js` (the
health frame's five fields and a hub's null kept as null; a start on a
person's own engines running what the box runs of them, refused only when
nothing is left), `test/egress.test.js` (each person's own proxy, the
hosts their engines reach on their list alone, a changed list replacing
only theirs, and the list worked out at their turn; a session restored at
boot on its own engine and its owner's own home, or not at all, adding
none of its hosts when it is not; a start with no member mounting the
owner's own engine home; hosts that cannot be worked out answered with the
reason; a Codex session resumed and said not to have resumed its
conversation), `test/engine-signin-hub.test.js` and
`test/vault.test.js` (a sign-in for yourself in your own engine home,
under your own signature, on a machine approved for your own vault), the
self vector in `test/fixtures/parity/engine-signin-answer.json` that both
phones check, and `test/auto-labels.test.js` (`codex` and `opencode` as
labels, and not once turned off). In the coordinator:
`test/engines-coordinator.test.js` (a person's own engines sent as signed
to a machine that runs the first, never with a member, and a machine too
old or running none of them refused by name; the images with engines and
`boxengines` refused by name to a box too old, alone or among a tag, and
`boxengines` read and set by a box's own admins; what a box says it runs
held to names the fleet knows, with null kept),
`test/engine-signin-coordinator.test.js` (a sign-in with no member, for
whoever asks, on a machine new enough; a request with no signed-in
identity names nobody; a person's own entry shown to that person alone, the admin
included), `test/own-engines-protocol.test.js`, `test/owner-tag.test.js`,
and `worker/test/live.test.js` (the same filter in workerd).

Before the first sign-in on a phone: `EngineFirstUseTests.swift` and
`EngineFirstUseTest.kt` (which item belongs to which engine, Continue on
Codex leaving OpenCode unseen, Not now leaving it unseen, each sentence
only where it applies, and the own page worded as your own only when the
vault named no member), and `test/engine-first-use-in-apps.test.js` (every
title, sentence and button the same on both phones; the Sign out and
Forget the last sentence names on both; the iOS item `ThisDeviceOnly` and
never `UserDefaults`, and Android's mark under `noBackupFilesDir` and never
in shared preferences).
