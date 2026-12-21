# Checkpoint commits

A session on a machine that ends takes its work with it unless it pushed. A
runner is destroyed when its job ends, a machine from a hypervisor when its
minutes run out, and the session inside either is not told first. The
[archive](linked-repos.md#the-archive) keeps a copy for reading afterwards: a
console, a transcript, a patch. A checkpoint keeps the work where the work
lives: **commits, on a branch, in the session's own repository**, which
somebody or some other session can check out and carry on from.

A session started with a checkpoint has its git checkout committed as a WIP
commit and pushed to a branch of its own, on an interval, by the machine it
runs on. The session does not do it and cannot stop it. It is off unless the
person who starts the session turns it on.

```
checkpoint: { every: "15m", branch: "cloud-work", public: true }
```

That is how `fleet_start` takes it, and how a person would say it. On the
phones it is New session's **Checkpoints** section; on a machine,
`/new --checkpoint-branch=cloud-work --checkpoint-every=15`.

It has three rules that no setting changes. It **never pushes to `main`,
`master`, `gh-pages` or the repository's default branch**. It **never
forces**: a branch that holds somebody else's commits is left alone. And it
**never writes to the session's repository**: the session's branch, index,
stash and working files are as it left them.

## Turning it on

Three parameters of `start` (protocol 35), flat because a parameter is one
value and a phone signs every one of them:

| parameter | what | when absent |
|---|---|---|
| `checkpointBranch` | the branch checkpoints go to. Naming it is what turns them on | no checkpoints |
| `checkpointEvery` | whole minutes between them, 5 to 240 | 15 |
| `checkpointPublic` | `yes` lets them go to a public repository | a public repository is refused |

**Signed with the rest of the start.** None of the three is set by the fleet,
and a machine that takes only what a person signed rebuilds the signed bytes
from what it was sent, so a parameter added on the way fails the signature. A
session cannot give one to a session it starts: the grant a session's
sessions run under covers no checkpoint at all, and a grant made for a start
covers a checkpoint only when it names each checkpoint parameter that start
carries (`delegationGap`). So a session cannot turn the public switch on for
itself, and neither can a fleet somebody has taken over. An MCP client's
standing grant names no parameters and covers any start its person could
make, this among them; that grant is the person's own leave
([mcp.md](mcp.md#on-a-box-that-takes-only-what-a-person-signed)).

**The branch** is a plain name of its own, up to 100 characters of letters,
digits, `.`, `_`, `/` and `-`, starting with a letter or digit: `cloud-work`,
`wip/nina`. `main`, `master`, `HEAD` and `gh-pages` are refused by name
everywhere a start is read, in any letter case, and so is anything under
`refs/`, with `..`, `//`, `/.`, a `.lock` component or a trailing `/` or `.`.
On a [task](tasks.md), the task's own branch is refused too: the session
pushes that one itself.

**Where it is offered.** A start with a checkpoint is refused, never sent
with the setting dropped, toward a machine that cannot do it:

| the machine | what the fleet says |
|---|---|
| speaks less than 35 | `<host> is too old to push checkpoints — it speaks protocol N, and this needs 35. It would start the session and never push its work. Update it, pick another machine, or start without a checkpoint.` |
| says it cannot (`checkpoints: false`) | `<host> cannot push checkpoints: <why> Pick another machine, or start without a checkpoint. Nothing was started.` |
| has not said | `<host> has not said whether it can push checkpoints, so nothing was started there with one. Pick another machine, or start without a checkpoint.` |

When the fleet picks the machine, it prefers one that says it can. A machine
says it cannot for one of two reasons, each a word in its health
(`checkpointsWhy`): `no-git`, git is not installed; `windows`, a Windows
machine is given no repository tokens yet. The phones draw the section only
on a fleet that speaks 35, toward a machine that says `checkpoints: true` or
a new Linux, macOS or Android machine; anywhere else they say why in one
sentence, and "has not said" is never said as "cannot".

**A new machine.** The setting travels with the start held for a machine that
does not exist yet, on the ticket, and is signed into the grant for the start
that machine is given when it joins. Before this the held start kept only its
title, brief, mode and task, in three places; they are one list now
(`HELD_START_KEYS`). A held start for a new Windows machine is refused when
it is asked for, not when the machine joins.

## What a checkpoint is

One commit, made by the machine:

```
WIP checkpoint: <the session's title> on <machine>, <when, ISO 8601>
```

authored and committed by `Fleetwright <fleetwright@localhost>`, not by the
session's git identity and not by the person: nobody wrote it. Its
body names the session, the machine, what was left out and why.

It holds the checkout as it stands: tracked files as they are in the working
directory, staged or not, and untracked files that `.gitignore` does not
exclude. Its parent is the branch's last checkpoint when there is one, and the
session's `HEAD`, so **the session's own unpushed commits are in the branch's
history**, not flattened into the WIP commit. When the session has committed
and the working directory is clean, no WIP commit is made: the branch is
moved to the session's commit itself. When nothing changed since the last
checkpoint, nothing is committed and nothing is pushed.

**Left out, and said:**

- **Files whose name looks like a credential**: `.env` and `.env.*` (but not
  `.env.example`, `.sample` or `.template`), `*.pem`, `*.key`, `*.p12`,
  `*.pfx`, `id_rsa*`, `id_ed25519*`, `id_ecdsa*`, `id_dsa*`, `.netrc`,
  `.npmrc`, `.pypirc`, `credentials.json`, `.secrets.env` and
  `.aws/credentials`. A file by one of these names that the repository
  already tracks stays as it was committed; the session's change to it is
  what is left out. This is a list of names. It is not a secret scanner, and a
  token pasted into `config.js` goes with the rest.
- **A file over 50MB**, which GitHub would refuse at 100MB and which makes
  every later push slow.
- **A checkout inside the checkout** that is not a submodule.

The machine's sentence names the first few of each and counts the rest, and
the commit's body lists them. A checkpoint that would be over 100MB as a
push is not sent at all, rather than half.

**One checkout, pinned.** A checkpoint follows one repository: the checkout
at the top of the session's workspace, or the only one inside it. Several
with none at the top is refused until something says which (`The workspace
holds several checkouts (a, b) and nothing says which one to checkpoint, so
none was pushed. A checkpoint follows one repository.`). The one chosen is
pinned at that first sight, by repository and by where it was. A second
checkout that appears later is not pushed, a pinned one that moves inside the
workspace is found again, and one whose origin is changed to another
repository is refused: `This
session's checkpoints go to acme/app, and its checkout's origin now names
acme/other, so nothing was pushed.` A session on a task is pinned to the
task's repository before it clones anything.

## When

| | why |
|---|---|
| every `checkpointEvery` minutes while it runs | counted from the start, then from the last try. The machine looks once a minute |
| before `stop`, `forget` and `purge` | the container is about to go. The reply carries how it went, beside the archive's |
| when a session on a temporary machine comes back to its prompt | a turn just ended and the machine may not be there for the next interval. At most once in five minutes |
| when a temporary machine's hub is told to stop | every session with a checkpoint, once, inside the twenty seconds the hub has. Best effort: GitHub gives a cancelled job a few seconds and one that ran out of time none |
| `/checkpoint <name>` on the machine | now |

There is no "checkpoint now" on the phones or over MCP. Stopping the session
takes one.

A pass has three minutes. One that runs out pushes nothing and says so.

## How it is made, and what that protects

The session's repository belongs to the session, which may be running
anything. The machine's GitHub token belongs to the person. The two never
meet.

**The build** reads the checkout and makes the commit. It runs in a git
directory the machine owns, outside the workspace, which borrows the
session's objects (`objects/info/alternates`) and points its work tree at the
checkout. The session's `.git/config` is never read as configuration, so a
hook, an alias, a `core.fsmonitor`, a `core.sshCommand` or a filter the
session wrote runs nothing; and nothing is written into the session's
repository, so its index, its branch, its stash and its reflog are untouched.
On a machine that runs sessions in a container the build runs in one too:
the workspace mounted read-only, no network, every capability dropped, no
token in its arguments, its environment or any file it can read, and a `PATH`
of the system's directories only, because a session's image puts the
workspace's own tools first. It starts under the image's `tini` and runs
`node` directly, never the image's entrypoint: that script prepares a
session, and run for a build it stopped every pass before the build began.

**The push** is made by the hub itself, not by git. It speaks git's
smart-HTTP protocol to github.com with `fetch`: it asks what the branch is
at, and sends the pack with the update *from that commit to the new one*.
GitHub applies it only if the branch is still where the hub saw it. There is
no force flag to set by mistake, because the protocol the hub speaks has
none: a branch that moved is refused by the server and left as it is.

**As whom.** The token is the one the machine would use for the session's
owner on that repository, the same broker the archive and a task's push use
([linked-repos.md](linked-repos.md#as-whom-and-only-where)). It never leaves
the hub.

Before each push the hub asks GitHub three things and refuses on any of them:

| | the machine's sentence |
|---|---|
| the repository's default branch is the checkpoint branch | `<branch> is the default branch of <repo>. A checkpoint never goes to the default branch, so nothing was pushed.` |
| GitHub would not say which branch is the default | `GitHub would not say which branch of <repo> is its default (<status>), so nothing was pushed: a checkpoint never goes there on a guess.` |
| the repository is public and the start did not allow it | `<repo> is public, and this session was not started with “Allow a public repository”, so nothing was pushed: anyone can read what is pushed there.` |

and on what the repository itself says:

| | the machine's sentence |
|---|---|
| it has no branches yet | `<repo> has no branches yet, and the first branch pushed to an empty repository becomes its default. Nothing was pushed.` |
| the branch holds commits that are not this session's | `<branch> in <repo> holds commits that are not this session's (it is at <sha>), so nothing was pushed over them.` |
| the branch is the one the session is on | `<branch> is the branch this session is working on. A checkpoint goes to a branch of its own.` |

With the switch on, a push to a public repository says so every time:
`Pushed a checkpoint to <branch> in <repo> (<sha>), which is public: anyone
can read it.`

The other things a pass can find, each with its own sentence on the
session's page: no checkout yet (not a failure: `Nothing to checkpoint yet:
the session has not cloned a repository into its workspace.`), several
checkouts and none pinned, a checkout with no origin, an origin that is not
on github.com, no GitHub sign-in to push as the owner, a credential that can
read and not push, GitHub unreachable, a push GitHub refused (in GitHub's
words, which is where a protected branch, a ruleset or push protection says
what it wants), a checkout that could not be read, and one too slow to read.

## What a person sees

**On the session's page**, on both phones, one line under the archive's:

- `Checkpoints to cloud-work every 15 minutes. Nothing pushed yet.`
- `Checkpoint pushed 12 minutes ago to cloud-work in acme/app (3f9a2c1).`
- `Checkpoint not pushed: <the machine's sentence> Last pushed 47 minutes ago.`

"Pushed" is said only with the time and the commit the machine recorded. A
try that failed is in the error colour and in words, never colour alone, and
` A public repository is allowed.` follows any of them when the switch was
on. The same lines on both phones, from one table both run
(`test/fixtures/parity/checkpoint-line.json`).

**One notification, not one each pass.** A session whose checkpoints are not
being pushed sends `session.checkpoint-failed` once when the failing begins:
at the first refusal for something a person has to act on (the repository is
public, the branch is the default, another history, no credential), and at
the second in a row for something that may pass by itself (GitHub
unreachable, a slow read). It is sent again only if the reason changes or
after a push has landed in between. The sentence is the fleet's own, from the
machine's reason code and never the machine's words: `is not pushing its
checkpoints: the repository is public, and the session was not started to
allow that. Its page in the app says what the machine found.`

**Where a machine is ended**, End it now adds, when a session on it pushes
checkpoints: `Work since a session's last checkpoint may be lost when this
machine ends. Stop the session first to push one more.`

**On the machine**, `/status <name>` has a `checkpoints:` line, and
`/checkpoint <name>` takes one and says how it went.

## What it does not do

- **It does not save what git does not see.** A file `.gitignore` excludes is
  not in a checkpoint. `node_modules`, a build directory and a `.env` are
  usually among them, which is mostly the point and sometimes not.
- **It is not a secret scanner.** Files are left out by name. With the
  public switch on, whatever else is in the checkout is published on the
  next pass; that is what the switch means, and why it is off unless turned
  on for that start.
- **It does not push a workflow file from a temporary machine.** The token a
  runner is minted has no `workflows` permission, so GitHub refuses a push
  that adds or changes a file under `.github/workflows`, in its own words
  ([runner-central.md](runner-central.md)).
- **A machine killed hard loses what happened since the last checkpoint**, at
  most the interval. Five minutes is the shortest.
- **Windows machines** are given no repository tokens yet, so a start with a
  checkpoint is refused there.
- **Two sessions, one branch.** The second is refused: the branch holds
  commits that are not its own. Give each session its own branch.
- **It does not open a pull request or merge anything.** The branch is there
  for whoever picks the work up.
- **Only github.com.** An origin anywhere else is refused in a sentence.

## Where it lives

| | |
|---|---|
| `src/fleet/protocol/checkpoint.js` | the words every end shares: the branch's pattern, the minutes, the reason codes, what a machine's report is held to |
| `src/core/checkpoint.js` | the pass: which checkout, the refusals, the record, when |
| `src/core/checkpoint-build.js` | the build, run as text inside the container or as a child with two environment variables |
| `src/core/git-receive.js` | git's receive-pack over `fetch`: the advertisement, the pack, the server's answer |
| `apps/ios/Fleetwright/Checkpoints.swift`, `apps/android/…/Checkpoints.kt` | the section, the line, the words |
| `test/checkpoint*.test.js`, `test/git-receive.test.js` | real git, a real remote over HTTP, and in CI a real container |
