# Linked repositories: three roles, one linking flow

> "I think there are multiple parts"

[#346](https://github.com/TheTechNetwork/Fleetwright/issues/346) started as one
feature, "link a repo", and was rewritten when it became clear there were at
least three, wanting different visibility, different credentials and different
warnings. A single "linked repo" field meaning all three is the design that
lets somebody bootstrap a private thing onto a public scratch repository
because the word "scratch" sounded temporary. So every link carries a **role**,
and the role decides what is checked, what is refused and what is said at the
moment of linking.

| role | visibility | what it is for | what a link does |
|---|---|---|---|
| **archive** | **private**, refused otherwise | where a session goes before its container or its machine does | every session you start is pushed there, on a branch of its own: before it stops, each time it comes back to its prompt (at most once a minute), and every ten minutes while it runs |
| **runners** | **public**, refused otherwise | where your temporary machines start: Actions minutes are free only for a public repository | the runner repository [runner-central.md](./runner-central.md#your-own-runner-repository) already describes, reached from the same list |
| **templates** | either | skills, presets, configs and workflows | stored, checked and shown; a session reads it when asked. Nothing in it runs or is typed into a session by itself ([below](#templates-and-the-bound-that-did-not-move)) |

## Linking one

Both phones have one screen for it, **You › Linked repositories**, with the
three roles in that order and what each one means said above its field. It is
drawn only once the fleet has answered for the person signed in.

```
GET    /api/linked-repos          { links: [{ role, repo, setAt }], fleet: { runners } }
PUT    /api/linked-repos/{role}   { repo: "owner/repo" }  → linked only if the check passes
DELETE /api/linked-repos/{role}
```

**Per person, never per session.** The issue is exact about it: a repository
named per session is a text field on every New session sheet and the
coordinator choosing where somebody's work is written. One link per role per
person, made from a settings screen after a check passes, is a decision the
person made once.

**The check, by role**, asked the way the runner check already was: by the
**minting Worker** as the Fleetwright GitHub App first (`/linked-repo`), and
otherwise by a **permanent box** with the person's own GitHub connection (the
`linkrepo` verb, protocol 11). The answer is data, and null is "cannot tell",
never "no".

| | archive | templates | runners |
|---|---|---|---|
| visibility | private, or refused | either; said which | public, or refused |
| the App reaches it | installed, and the repository given to it | the same | the same, with Actions write |
| its files | Contents **write** | Contents read | — |
| the person | can push (a box can tell; the App cannot, and says so) | — | — |
| also says | — | which of `.claude`, `.github` and a Renovate `default.json` are at its top level | which runner workflows it carries |

**The App answers for a private repository only inside
`FLEETWRIGHT_GITHUB_MINT_OWNERS`.** An archive is private by definition, and a
runner repository has to be public, which the App learns only by reading it:
so outside the owners it answers `runners` for a repository GitHub shows as
public, and for anything else says what it says for an archive. "Does
this private repository exist, and does the App reach it" asked of any account
would make the App's key an oracle over every installation of an App anybody
may install. Inside the owners list it is the fleet's own accounts, which the
key already mints into, and outside it a runner could never be minted a token
to push there anyway. So the minter answers "not mine to say" and the
coordinator asks a box, whose answer is bounded by what the person can see.

`runners` is stored where it always was, in the runner repository store that
admission reads. Moving a value the enrolment route trusts into a new shape to
make a list tidier would be a migration with a security property on the other
end of it, so the list shows it and the old store keeps it.

## The archive

The problem it solves was already filed: a stopped session's console goes with
its container ([#314](https://github.com/TheTechNetwork/Fleetwright/issues/314)),
a runner takes its whole workspace with it when the job ends, and the only way
work left either was a person reading `peek` before the clock ran out. A
returning beta tester recovered their output by luck. The archive is the exit
that does not need anybody watching.

It is a copy for reading afterwards: a console, a transcript, a patch, in a
private repository of the person's own. Work that should carry on as commits
on a branch of the session's own repository is what
[checkpoint commits](checkpoints.md) are for, and a session may have both.

### Where it is decided

`start` gained `archive` (protocol 11, `since: 11`): the starter's own archive
link, **set by the coordinator** and removed from anything a caller sent,
exactly as `provision.repo` is. The host keeps it on the session's record, so a
resume keeps the archive it started with, and unlinking changes the sessions
started afterwards and not the ones running.

A host older than 11 is not handed it. Losing it costs a copy of the session,
not the session, so unlike a `task` the start is not refused; its reply says
the session **will not be archived**, as data (`archived: false`) and in a
sentence, so nobody assumes a push that will not happen.

### What a push holds

One commit, on `fleetwright/<host>/<session>-<when it started>`:

| file | what | when it is missing |
|---|---|---|
| `README.md` | what this is, what is in it and what is not, and why | never |
| `session.json` | name, title, brief, host, who started it, when, why this push, and `workspace`: the commit, branch and remote the patch applies to | never |
| `pane.txt` | the console's scrollback, the part #314 is about | the session was not running |
| `transcript/000.jsonl`, `001.jsonl`, … | the conversation, in pieces of at most 5MB cut between lines, so each is JSONL and `cat transcript/*.jsonl` is the whole of it | before its first turn, or over 64MB. On a sandboxed box it is read out of the session's own volume, which also holds its Claude credential: read-only, no network, and only the one file named for the conversation's uuid, never a link |
| `workspace.patch`, or `workspace.patch.000`, `.001`, … over 5MB | what changed in the workspace, as a binary patch: against `HEAD` for a checkout, every file for a directory that is not one. Pieces join with `cat workspace.patch.* > workspace.patch` | over 50MB: left out and said to be, never cut, because half a patch does not apply. Earlier commits on the branch keep what fit then |

**Pieces, and why.** One file goes to GitHub as base64 inside JSON, held in
memory twice, so no request carries more than 5MB; bigger files are cut into
pieces of that size. Every push also works out each piece's git id and sends
only the ones the branch's last commit does not already hold. A transcript only
grows at its end, so a long conversation costs one new piece per push rather
than the whole of it, and an idle session's ten-minute push sends nothing.

`git checkout <workspace.commit>` and then `git apply --binary workspace.patch` puts
the workspace back; the commit is in `session.json`, and the README names it.
A remote with a token in its URL is written without the token. The patch is made **without writing into the session's
repository**: untracked files are diffed against `/dev/null` with
`--no-index`, and the tracked diff runs against a copy of the index, because a
diff refreshes the index it reads. On a sandboxed box it runs in a container
over the work volume, read-only, with no network, the way the file browser
does.

### When

| | why |
|---|---|
| before `stop`, `forget` and `purge` | the container is about to go. The stop waits up to 150 seconds for the push and goes ahead whatever it says; the reply carries both |
| each time it comes back to its prompt | a turn just ended, so the transcript has something new. At most once a minute: turns that end inside the minute are pushed together when it is up |
| every ten minutes while it runs | a runner is killed when its job ends and nothing gets to run first; a push ten minutes old is the bound on what it can take with it. A push that would commit the tree the branch already holds commits nothing |
| when a runner's hub is told to stop | best effort, for twenty seconds, before the job takes the machine. A permanent box's sessions outlive a hub restart, so it pushes nothing then |
| `/archive <name>` on the box | now |

### The index

The default branch carries `INDEX.md`: one line per session that has ended,
newest first, with its title, host and a link to its branch. A session that is
resumed and ends again has its line replaced. Only the line goes there, never
the session's files: every branch has the same names at its top, and a default
branch that took them all would grow by every transcript.

Each session's page on both phones says where it is archived and how the last
push went, in the host's sentence, and before the first push says that nothing
has been pushed yet.

### As whom, and only where

**Pushed as the person who started the session**, with their own credential and
nothing wider: on a permanent box their GitHub connection there; on a runner a
one-repository, one-hour token minted for its owner through the runner's
broker ([runner-central.md, "Private code on a runner"](./runner-central.md#private-code-on-a-runner)),
with contents write only if GitHub says they can push. Never the box's own
row. So an archive lands only where its owner could already push.

**Only somewhere private, asked at the moment of the push.** The repository
name reached the host from the coordinator, which this project treats as
compromised. So the first thing a push does is ask GitHub, with the owner's own
credential, whether the repository is private, and refuse a public one
whatever the link said when it was made. A repository made public after it was
linked stops being written to.

**Through GitHub's API, not `git push`**: a blob per file, a tree, a commit
whose parent is the branch's last one, and the branch moved to it, never
forced. Four kinds of request a box can make with nothing installed but the
hub, no clone of a repository that only grows, and no credential on a command
line. An empty repository refuses blobs, so it is given one commit first, a
README on its default branch saying what the branches are.

### The starter

[`Fleetwright-Archive`](https://github.com/TheTechNetwork/Fleetwright-Archive)
is an archive to start from: a public GitHub template whose copies are made
**private** from their first commit, which is the reason it is a template
rather than a repository to fork. Nothing in it is needed for a push, since each
session's branch is an orphan commit and an empty repository is seeded, so
what it carries is the setup and, once sessions land, the map: the branch
names, what each file is and when it is missing, and how to put a workspace
back. It has no workflow, because Actions minutes are metered in a private
repository. Linking the starter itself is refused like any public repository,
and the refusal names it as the thing to make a private copy from. One
repository, like the templates starter: an archive is per person and the
fleet keeps none.

**Create one from the starter.** Each role on the phones' linking screen, with
nothing of the person's own linked, has a button that opens GitHub's
new-repository page with that role's starter chosen as the template and the
visibility already picked: private for the archive and templates, public for
runners. GitHub documents the query parameters it takes. The phone opens the
page and does not make the repository itself, because creating one needs the
GitHub App's Administration permission, which `src/core/repo-tokens.js` refuses
to ask for. Installing the App on the new repository, when its installation is
not on all repositories, is the same: GitHub's own page, the person's choice.
They come back, type the name, and Check and link says what is still missing.

### What it cannot do

- **A runner on an owner outside `FLEETWRIGHT_GITHUB_MINT_OWNERS`** has no token
  to push with, for the same reason it cannot clone private code there. The
  push says so on the session's page; on a permanent box with the person's
  connection it works.
- **A runner killed hard** loses what happened since its last push, at
  most ten minutes. GitHub gives a cancelled job's steps a few seconds and a
  job that ran out of time none.
- **A workspace over 50MB of changes, or a conversation over 64MB,** is left
  out of the push that finds it so, and the README says which. The console,
  the record and the earlier commits on the branch still are.
- **What is in the workspace goes into the archive**, a `.env` included. It is
  the person's own private repository, which is why private is the one thing
  the role refuses to compromise on.
- **Windows runners**, which have no repository tokens yet
  ([runner-central.md](./runner-central.md#what-this-does-not-solve)).

## Templates, and the bound that did not move

The three bootstrap profiles shipped in v3 (`renovate-config`, `.github`,
`.claude`) *create* exactly these repositories, and linking one is the other
half: a session that can read it can adopt a preset, install a skill or reuse
a workflow without anybody pasting anything.

The issue names the security question, and it has to be argued rather than
assumed: profiles taken from a linked repository would move the bound on what a
session is told to do from "somebody with a shell on the box" to "somebody with
write access to that repository".

**This round does not move it.** A templates link is stored, checked for
readability and shown, and the files in it are **never** turned into task
profiles, typed into a session, or run. Two things make that the right place to
stop:

- Since protocol 7 the coordinator can already carry a session's first message
  in words (`start.task`). So "start a session that adopts the preset in my
  templates repository" is already expressible, by the person asking, with no
  new bound: what the session reads is what it was asked to read.
- Turning a repository's files into profiles would make every push to it a
  change to what every session started with that profile does. That is a
  reviewed commit rather than an scp'd file, which is not obviously worse, but
  it is a different bound, reaching every box at once, and it deserves its own
  round with its own argument rather than arriving inside a linking screen.

Reading it needs nothing new: on a permanent box a session's git already asks
the credential broker, which answers with the person's own token; on a runner,
the broker mints a one-repository token for it.

### The starter

[`Fleetwright-Templates`](https://github.com/TheTechNetwork/Fleetwright-Templates)
is a templates repository to start from, the way
[`Fleetwright-Runners-Template`](https://github.com/TheTechNetwork/Fleetwright-Runners-Template)
is a runner one. It carries the three shapes above, each as one real example
rather than a placeholder: a Renovate `default.json` with the policy from this
repository's own `renovate.json` and none of its project-specific facts; a
`.claude` with a skill, an agent, a command and a settings file; a `.github`
with issue forms, a pull request template and a check that runs only there.
The check on a link names which of the three it found; the phones' linking
screen and the check's own sentence point at the starter when a repository
carries none of them.

**One repository, where runners have two.** `Fleetwright-Runners` beside
`Fleetwright-Runners-Template` is the fleet's own runner repository, the one a
dispatch goes to for anybody who has not set their own; it is not a second
starter. A templates repository is read by the person's own sessions and
nothing fleet-wide reads one, so there is no fleet instance to keep, and the
starter is the only one.

**A GitHub template, not a repository to fork, on purpose.** A fork of a
public repository stays public and stays tied to its upstream; a repository
made with **Use this template** is the person's outright, with its own
history, and may be private from its first commit. Skills that name internal
systems are exactly what a templates repository ends up holding, so that
choice has to be open, and a README that said "fork this" would close it. The
same reasoning made the runner starter a template, even though a runner
repository has to be public: a fork's jobs carry the fork's `repository`
claim, which is not what a person links, and a template copy's carry its own.

## Runners, from the same list

Unchanged, and described in [runner-central.md](./runner-central.md). Its line
on the linking screen says the issue's one warning for it at the point of
linking: **it is world-readable, Actions logs included**, so it is a launcher
and nothing else, and nothing a session makes belongs in it. That is what the
archive is for.

**macOS billing, read on 6 November 2026.** The issue asked for somebody to
read the current billing page and put a date on it. GitHub's runner reference
says use of the standard GitHub-hosted runners is "free and unlimited on public
repositories", and its public-repository table lists the macOS images this
product dispatches (`macos-26`, `xcode-27` and `macos-15`, arm64, 3 cores; the
Intel labels, 4 cores) beside Linux and Windows; its billing page says the
same of standard runners and that larger runners "are billed for public
repositories". So on a public runner repository a standard macOS runner costs
nothing and an `-xlarge` one is metered, which is the line
[runner-central.md](./runner-central.md) already draws. GitHub has changed this
before, so the date is part of the claim: read the pages again before
repeating it, and nothing in the apps promises unlimited macOS.
