# Packaging a host

Today a host is a **git checkout of the whole monorepo**, and `/update` is
`git pull`. That was right when the repository was one thing. It is now two
apps, a Worker, a coordinator, a sandbox image and documentation — and a host
runs a fraction of it.

## What is wrong with a checkout

**A host is told about work that is not its own.** `rev-list HEAD..@{upstream}`
counted every commit, so a README edit made every box report "1 commit behind",
and `/update --restart` bounced three services to deliver a paragraph. Scoping
the count to `HOST_PATHS` fixes the lie (shipped), but the *shape* is still
wrong: the box is still tracking a branch that mostly is not about it.

**There is no version to name.** "Which version is deb132 on?" answers with a
commit hash, which is precise and says nothing. A box cannot be pinned, a
rollback is `git checkout <sha>`, and two boxes on the same feature can be on
different trees.

**Updating is a build.** `git pull` plus `npm ci` on the box means every host
needs git, npm, a network path to the forge and the registry, and enough disk
for the whole history. A packaged host needs none of that.

**The tree is writable and therefore drifts.** Everything in `/opt/fleetwright-src`
can be edited in place, which is occasionally useful and permanently a source
of "works on that box only".

## What replaces it

**A versioned tarball containing exactly `HOST_PATHS`**, published by CI on
merge, with a manifest:

```json
{
  "version": "2026.08.29-1",
  "url": "https://.../fleetwright-host-2026.08.29-1.tar.gz",
  "sha256": "…",
  "minSandboxImage": "sha256:…",
  "protocol": 3
}
```

(`protocol` is read from `PROTOCOL_VERSION` by the builder, never written as a
literal — v0.2.1 shipped with a literal `2` against v3 code, which is the exact
stranding this field exists to prevent, caused by the field. `CHANGELOG.md`
0.2.2 is the incident report.)

- **`HOST_PATHS` is already the manifest.** It lives in `src/core/update.js`
  today because that is where it could act; the package is built from the same
  list. Getting it right early is work that carries forward.
- **`protocol` in the manifest** lets a host refuse an update that would strand
  it from its coordinator, instead of discovering the mismatch afterwards. The
  version is exact-match; the flag day should be visible *before* it happens.
- **`minSandboxImage`** ties the two artifacts together. They are already
  coupled — the entrypoint and the credential seeding live in the image — and
  today nothing says so.

**Install is atomic.** Unpack beside the current release, verify the digest,
swap a symlink, restart:

```
/opt/fleetwright/releases/2026.08.29-1/
/opt/fleetwright/current -> releases/2026.08.29-1
```

A failed download changes nothing. A rollback is one symlink. Two boxes on the
same version are byte-identical, which "the same commit" never quite promised
once `npm ci` was involved.

## The order to do it in

1. **Path-scoped "behind"** — shipped. Hosts stop reporting updates that are
   not theirs, and stop restarting for them.
2. **Publish the tarball and manifest in CI**, alongside the current git flow.
   **Done** — `tools/build-host-package.mjs` builds it and
   `.github/workflows/host-release.yml` attaches both to every release, after
   re-building and comparing digests. Two builds of one commit are
   byte-identical (`--sort=name`, fixed mtime, no owner), which is what makes
   the digest a statement about the code rather than about a build machine —
   and step 3 consumes them now, so they can no longer be wrong quietly.
3. **Teach `/update` the manifest**, preferring it and falling back to git. One
   box at a time, and the fallback is the thing that makes that safe.
   **Done** — `release.js` decides, `release-apply.js` fetches and swaps, and
   `/update` branches on which kind of install it is. The git path is
   untouched, which is what makes it a fallback rather than a second
   implementation.
4. **Switch the installer** to fetch a release rather than clone, keeping
   `--from-source` for development boxes. **Done** — `install.sh` detects
   which shape it is running from (`lib/fleetwright.mjs` exists or it does not),
   skips npm entirely when packaged, and removes the install it replaced. The
   **layout** is done — a release is copied to `releases/<version>` and
   `current` is moved onto it atomically, with the units pointing at `current`.
   And the FIRST install is done: `bootstrap.sh` fetches the manifest, checks
   the tarball's sha256 before unpacking it, and hands over to the `install.sh`
   inside, so a fresh box is packaged from its first minute and never needs
   git. See "A fresh box starts from a release" below.
5. **Drop the git path** once no box reports using it. Not yet, and not soon:
   it is what `--from-source` gives a box somebody edits, and what a
   repository off GitHub gets because there is no release address to derive.

Steps 2 and 3 are where the value is: after those, a docs change publishes
nothing, and a host update is a download and a symlink.

## The layout is the rollback

```
/opt/fleetwright/releases/main-41/    the one before
/opt/fleetwright/releases/main-42/    unpacked, verified, complete
/opt/fleetwright/current -> releases/main-42
```

The units point at `current`, so applying a release is **one symlink** — no
daemon-reload, no edit to anything root owns, and no window where the tree a
running process is reading is being written to.

`ln -sfn` then `mv -Tf`, not `ln -sfn` alone: replacing an existing symlink in
place is not atomic on every filesystem, and a symlink that briefly does not
exist is a service that briefly cannot start.

A checkout install still runs where it sits. A checkout is a thing somebody
edits, and moving it under them would be its own kind of rude.

**The hub's unit points at `current`; the sidecar's does not.** The tree above
is the service user's, so the sidecar — a different account, holding the host
key — runs from root's own copy instead:

```
/usr/local/lib/fleetwright-sidecar/releases/main-41/   the one before
/usr/local/lib/fleetwright-sidecar/releases/main-42/   root's copy of a verified release
/usr/local/lib/fleetwright-sidecar/current -> releases/main-42
/usr/local/lib/fleetwright-sidecar/launch.mjs          what the unit runs
```

Root writes it only from a release it has verified and the service user cannot
reach, which makes it part of root's half below rather than of the symlink
swap: an update applied without root moves the hub and leaves the sidecar on
its release until the heal (or apt, or the one-liner) runs. `launch.mjs`
follows `current` whenever root holds a copy of that release, so a rollback
moves both. `hardening.md` has the reasoning.

## Root's half follows the release

Everything above is unprivileged, and that is the design. But an update also
has a root half — the units, the Claude hook, the sudoers rules and the migrate
helper are what the **installer** writes, and a symlink swap does not touch
them. Until it did, a box on the newest release could be running units from
three releases ago, and the only cure was somebody with a shell running
`install.sh --repair`.

Whatever the helper does next is written down, not only logged. The reply
that promised the repair has left by the time sudo runs it, so the heal
records how it went (`src/core/update-outcome.js`): ran with `--repair`; a
helper older than the release that exited 0 without running the installer,
with the one command that refreshes it; or a run that stopped, with why.
`/updates` says it on the machine's page until an update finishes the step,
beside the restart that happened regardless.

**Why it stopped is the box's own sentence, not an exit code.** A Debian 13
box's phone said `sudo exited 1 running the helper` and named
`sudo /usr/local/sbin/fleetwright-migrate`; run by hand, that printed the
installer's refusal (every node 24+ on the box was one the service user can
replace, and this heal runs node as root) and stopped at the same place. The
heal had read that line and kept it only for the journal. The helper and the
installer both stop with a `FAIL` line, so the heal now records the last one
in their words (`src/core/migrate.js`, `healStopped`), with a code beside it
in `last-update.json` for anything that reads the record rather than the
sentence:

| `reason` | when | what the sentence says to do |
|---|---|---|
| `system-node` | install.sh refused a node the service user can replace | install a system node 24 or newer; then `fleetwright-migrate` finishes it, and before that it stops at the same place |
| `stated` | any other `FAIL` | the reason, in its words; once that is fixed, `fleetwright-migrate` finishes it |
| `sudo` | sudo would not run the helper for the service | run it on the box, where sudo can ask for a password |
| `unknown` | nothing printed says why | says so, and that running it on the box shows the reason |

The command is named for what it does at that moment. A reason the heal could
not read is said to be unknown rather than guessed. Both phones let the
sentence be selected, because it names paths and the command is typed on the
box.

So `/update --apply` on a packaged box ends by calling the one root grant it
has, `fleetwright-migrate`, which on a box already on the manifest's version
downloads that release again, checks its sha256 against the manifest, unpacks
it somewhere only root can reach, and runs **that copy's** `install.sh --repair`
with `current` as the payload. Root runs only what the operator's manifest
vouched for — never `current`, which the service user swaps, and never the
checkout, which the service user owns. The installer restarts the services on
its way out; the hub replies to the phone first and starts the heal after the
reply has left, which is why the message says "in a moment".

**The restart marker is written before the helper runs, not after**, and the
order is load-bearing. A fleet showed a box as `main-88 · up to date` while the
box itself said "already on main-102": the heal had failed, the hub had
restarted itself with a bare exit, and the marker the sidecar polls for
(`restart-watch.js`) was never written, because only `restartSelf` wrote it and
a scheduled heal skips `restartSelf`. The sidecar stayed on main-88 and said
so on every frame. Now the hub writes the marker the moment the heal is
scheduled — a complete new tree is already on disk by then — so a sibling the
installer restarts starts *after* the marker and ignores it, and one the
installer failed to restart started *before* it and picks it up within a
minute. Written after the installer returned instead, every sibling it had
just restarted would restart a second time for nothing.

**Exit 0 from the helper is not the installer having run.** A box on main-103
had a hub that restarted and a sidecar that did not, and its journal said "the
release's installer ran with --repair" on every heal. Run by hand, its helper
printed `already on the packaged layout, running main-103 — nothing to do` and
exited 0: it was the helper from before the heal existed, which exits there,
and the hub had taken its exit code for the installer. Two fixes. The heal now
reads the helper's own words (`running the installer from the verified
release`, printed on both of its routes) before it claims anything, and
otherwise logs which helper it found and the one command that refreshes it.
And the installer now writes `/usr/local/sbin/fleetwright-migrate` from the
release's own copy on a packaged box, not only on a checkout — the old gate
dated from when converting a checkout was the helper's only job, and left a
packaged box with the helper it converted with, forever. A stale helper could
not fix itself: refreshing it is the installer's job, and the stale helper was
the one thing on the box that would not run the installer. A box on a release
from before this change refreshes it once, with a verified installer run:

    curl -fsSL <your coordinator>/install | sudo /bin/sh -s -- --repair

(or `sudo apt-get install --reinstall fleetwright` on an apt box). This page
used to say `sudo install … /opt/fleetwright/current/install/fleetwright-migrate
/usr/local/sbin/fleetwright-migrate`, and so did the hub: that is the service
user's file, installed by root at the one path sudoers lets the service user
run as root.

A checkout gets no heal, deliberately: there is no verified copy of its
installer for root to run. The update says so and names the command.

The same rule holds for the other route through the helper — bringing a
converted box forward to a newer release. That path used to prefer the
checkout's own installer, so that an installer fix could reach a machine
without a release; it also meant root executing a script the service user
owns, which is the grant the helper's own header refuses. Both routes now run
the installer out of the verified copy. The cost is that a release has to carry
a working installer, which CI checks before one ships.

`releasesToPrune` keeps the live release **and the one before it**. A rollback
target that was tidied away is not a rollback target.

## Updating, in one order that does not change

```
1. ask the manifest, and decide          protocol, then version
2. download
3. VERIFY THE DIGEST                     before anything is unpacked
4. unpack into staging                   a name that is not a version
5. RUN IT ONCE                           the last moment this is free
6. move the symlink                      atomic
7. prune, keeping the one before
```

**Every step before 6 is reversible by doing nothing.** That is the property to
preserve when editing `release-apply.js`: a failure at 1–5 leaves the box
exactly as it was, and a failure after 6 leaves the previous release on disk to
point back at.

Step 5 is the one that is easy to leave out. A bundle built against a newer
Node, or broken in a way a digest cannot see, fails there — where the running
box is still untouched — instead of after the swap, where systemd restarts the
corpse every three seconds and the box is unreachable by the tool that would
fix it.

**`/update --restart` on a box already on the newest release still restarts.**
It used to answer "already on main-209" and stop, which is the one answer
that cannot help the person asking: the release is on disk, and a service that
started before it landed (most often the sidecar) is still running the one
before. A hypervisor setup run on such a box went to the old sidecar and kept
the pool's token on the machine. An explicit restart now restarts onto the
release already there, as the git path always has, and it does so through the
heal an update runs: `fleetwright-migrate` runs the release's installer with
`--repair`, then the services restart. A bare restart is not enough on Linux,
where the sidecar runs root's copy of a release and only that installer
refreshes it; it once brought a sidecar back on v0.4.16 under a hub on
main-1507. On a box already on the release the repair changes nothing that is
right. Without the helper the restart still happens, and the reply says that
root's copy stays where it is.

**And the version a box reports is the one each process runs.** The reason
nobody could see that sidecar was that every version read went through
`<base>/current`, which follows the symlink to the disk: `head` and
`installed` were the same read, so a sidecar on the old release reported the
new one. The sidecar now reads `head` from its own tree (`INSTALL_ROOT`,
symlinks resolved) and `installed` from `current`, and `/updates` says so in
words when they differ, for the hub and for the sidecar separately
(`versionDrift` in `src/core/release-apply.js`).

Step 1 checks **protocol before version** so a host one flag day behind is told
that, rather than told it is up to date. And it downloads nothing on a
mismatch: there is no point spending bandwidth on a release that is going to be
refused.

### What the digest proves, and what it does not

It proves the bytes are the bytes the manifest named — corruption, a truncated
download, a cache serving something stale.

**It does not prove the manifest is honest.** The manifest is fetched over the
same TLS connection from the same host, so whoever serves it chooses what a box
installs. That is the same trust as the git remote it replaces, bounded the
same way: by who can write to that host. Signing the manifest is the thing that
would change it, and it is not built.

### Configuring it

```sh
FLEETWRIGHT_RELEASE_MANIFEST=https://releases.example/fleet/manifest.json
```

The tarball is fetched **relative to the manifest's own URL**, so one setting
cannot point at another deployment's build, and moving a release host is one
value rather than two that have to agree.

Unset on a checkout, which updates by git and always will.

**Two copies, and root reads only one.** The hub reads the value above from
`/etc/fleetwright.env` for its own unprivileged update. The migrate helper,
which runs as root, reads it only from `/usr/local/etc/fleetwright/release-manifest`,
because the env file belongs to the service user and an address they choose
would be a release root runs. The installer writes root's copy from a value it
is given, keeps it otherwise, and puts the env file back to match it, so editing
the env file by hand changes nothing for long. A box that had nothing to seed
it from, every apt box among them, keeps an empty record, which the migrate
helper refuses, rather than seeding it from the env file on a later run. To move a box to another release
host, tell the installer as root. The one-liner takes it as `FLEETWRIGHT_MANIFEST`,
verifies the release there, and hands that address down; a repair through the
one-liner without it records the address it verified against, which is ours.

```sh
curl -fsSL <your coordinator>/install | sudo FLEETWRIGHT_MANIFEST=https://releases.example/fleet/manifest.json /bin/sh -s -- --repair
```

## Channels and staged rollouts

Two fields on the manifest, both defaulting to "everybody", so a release built
without thinking about either behaves exactly as releases always have.

```json
{ "prerelease": true, "rollout": 0.25 }
```

**`rolling` is opt-in per host.** `FLEETWRIGHT_RELEASE_CHANNEL=rolling`
takes them; the default `stable` skips them. That is the point of marking a
release: it reaches the machines somebody chose to expose, so a bad build is
found before the whole fleet takes it. CI sets the field from GitHub's own
prerelease checkbox — the same box that decides TestFlight-only versus the App
Store — so the manifest cannot disagree with the release. A build from a push
to `main` is a prerelease by definition: nobody published it.

**`rollout` is a fraction, and the host decides only where it falls.**
`rolloutPosition(hostKey, version)` maps a machine into `[0, 1)`, and the host
takes the release if it lands under the line. No coordinator involvement, no
list of who has it, nothing to keep in sync — a box can work this out offline.

Three properties it has to have, and each one is a test:

- **Widening only ever adds.** A host that qualified at 25% still qualifies at
  50%, or raising a rollout would take a release away from machines that had it
  and the fleet would oscillate.
- **Each release reshuffles who leads.** The version is in the key, so the same
  boxes do not take every risk while others never see a release until it is
  proven. This is why the hash needs a finaliser: without one, `v2.0.0` and
  `v2.0.1` put 37 of 38 hosts in the same order, because FNV moves a one-bit
  change into the low bits and the position is the high ones.
- **A host with no stable name waits for 100%.** Guessing a position would move
  it between rollouts at random; the fraction only ever rises, so waiting is the
  answer that cannot be wrong.

FNV-1a with MurmurHash3's `fmix32`, not SHA-256 — nothing here is secret, and
both a Worker and a Node process must compute it identically without an
`await`. `crypto.subtle` is async and would make the whole decision async for a
guarantee nobody needs.

The rollout comes from a repository variable (`RELEASE_ROLLOUT`), so widening
one is a setting somebody changes rather than a commit.

### Two addresses, and the channel picks one

**The channel is `rolling`, and the tag is `rolling`, and neither is `main`.**
Both were, for one afternoon. A tag named `main` beside a branch named `main`
makes every bare `main` in git ambiguous — and git resolves `refs/tags/` first,
so `git checkout main`, `git diff main` and `git log main..` silently used the
commit the last rolling build was cut from, one merge further behind on every
run. It warns and then does the wrong thing anyway.

The channel was renamed with it, for a different reason: GitHub already has a
field called `prerelease` — the checkbox on a release, which the manifest
carries — so a channel of the same name meant one word for two questions,
*which address does this box poll* and *was this release marked as not final*.
`FLEETWRIGHT_RELEASE_CHANNEL=prerelease` is still **read** as `rolling`, because
it was documented briefly and falling back to `stable` would be the silent wrong
answer. Nothing writes it.

| Channel | `FLEETWRIGHT_RELEASE_MANIFEST` | What it gets |
|---|---|---|
| `stable` (default) | `.../releases/latest/download/manifest.json` | Published releases only. GitHub's `latest` pointer skips prereleases, so this address cannot serve a main build even by accident |
| `rolling` | `.../releases/download/rolling/manifest.json` | The newest build of `main`, replaced on every merge |

**The rolling channel is `main`, not "a release somebody marked".** CI has
built a host package on every push for weeks and uploaded it as a workflow
artifact — which expires and has no stable URL, so nothing could poll it. A
rolling release at a fixed tag gives it a permanent address whose contents are
replaced on every merge.

**It is still a package, not a pull.** The box fetches a tarball, checks the
sha256 *before* unpacking, unpacks beside what is running, and moves a symlink.
Identical mechanism to a published release; only the address differs. The git
path stays what `docs/packaging.md` has always called it — a fallback, kept
untouched so it remains one.

**The channel MOVES the address; the installer does not have to.** A box is
installed pointing at the stable manifest, and `manifestUrlFor` derives the
other address from it by recognising GitHub's two release paths. Filtering the
manifest without moving the URL would have been the trap: `releases/latest/download`
skips prereleases by GitHub's own definition, so a box switched to `rolling`
would have reported the new channel and gone on taking stable builds forever.
A URL matching neither shape — a mirror — is left alone, and `/channel` says
so rather than letting somebody discover it from a box that never updates.

**The URL selects and the flag verifies.** A stable host pointed at the main
manifest by hand is still refused, because the manifest says `prerelease: true`
and `decideRelease` checks the channel. Two independent mistakes have to line
up for a stable box to take an unreleased build.

## Stable releases through apt

A box can also be installed with `apt install fleetwright`, and then apt is
the only thing that updates it. The repository is `fleet-apt.thetech.network`, a
Cloudflare Worker that serves the signed metadata and streams each package from
Cloudflare's cache, filled from its GitHub release asset (`apt/`, and
docs/ci.md for why not Pages). Its `stable`
suite carries **stable releases whose rollout is complete, and nothing else**,
and that is the line every box is installed with; the `rolling` suite is for
machine images built from main (below).

```sh
curl -fsSL https://fleet-apt.thetech.network/fleetwright.gpg \
  | sudo tee /usr/share/keyrings/fleetwright.gpg > /dev/null
echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/fleetwright.gpg] https://fleet-apt.thetech.network stable main" \
  | sudo tee /etc/apt/sources.list.d/fleetwright.list
sudo apt update && sudo apt install fleetwright
```

**`arch=` names the box's own architecture** so apt asks for exactly one
index. Raspberry Pi OS keeps `armhf` enabled beside `arm64`, and without the
option every `apt update` on a Pi printed a notice that this repository does
not carry armhf, which is true and not news.

**Signed, never `[trusted=yes]`.** That option switches off the one check apt
has, and makes whoever serves the URL root on every box that trusts it: less
than the manifest, which at least verifies a digest. The key is fetched from
the same host the first time, which is trust on first use; every update after
that is checked against it. `tools/build-apt-repo.sh` has no unsigned mode.

### A rolling suite for machine images

**The repository has a second suite, `rolling`: the newest builds of main.**
Nothing installed by hand uses it. It is for a pool's machine image whose owner
chose to build it from main (docs/hypervisors.md, "Built from main"), so a
change merged reaches the pool's machines without a release being cut first.

- **Built on every merge.** The deb job already built a package on every push
  to main; the rolling job now uploads it to the `rolling` release beside the
  tarball (`host-release.yml`), named the way GitHub keeps it (a `~` becomes
  `.`). The previous build's pair stays, because a box may have read the index
  that names it a moment before the suite is republished.
- **Published on every merge.** `apt-repo.yml` runs when a merge's build
  finishes as well as a release's, collects the rolling release's debs and
  writes them as `dists/rolling` beside `dists/stable`
  (`tools/build-apt-repo.sh`). Stable is still drawn only from published,
  non-prerelease releases whose rollout is complete; a run with no rolling
  debs writes stable alone.
- **Kept apart by suite, and versioned as prereleases of the next release.**
  A build of main is `<next>~main.<run>`, with `<next>` the version in
  `package.json` at that commit plus one patch, the same `~` an rc gets:
  `0.4.12~main.330` sits above 0.4.11 and below 0.4.12, where the code is, so
  `apt list --upgradable` on a rolling box reads as a version and moving stable
  to rolling is an upgrade. Each `<run>` is higher than the last, so a box on
  rolling takes every build in turn. A release that raises the minor instead
  still outranks them; the name guessed the number, not the order. It was
  `0.0.0~main.<run>`, below every release, while a box could carry both suite
  lines; since `/channel` moves the one word, nothing needed that, and what it
  cost was "0.0.0~main.325 is waiting (this box has 0.4.11)" about the commit
  0.4.11 was cut from.
- **Each suite dated by its own Release.** The Worker's Last-Modified for a
  file under `dists/<suite>/` comes from that suite's signed Release, so a
  rolling index republished on a merge is never answered "not modified" with
  stable's date.

### The deb is a courier, not the layout

dpkg owns `/usr/lib/fleetwright` and nothing else: the release tarball, its
manifest, and the Node that runs it. The postinst checks the tarball against
the manifest's sha256 (the digest the pipeline built twice to prove), unpacks
it somewhere temporary, and hands over to the `install.sh` inside, which is the
same handover `bootstrap.sh` makes. So an apt box has the layout every other
packaged box has: `releases/<version>`, `current`, run-before-swap, and the
previous release kept for rollback. dpkg unpacking into `/opt` itself would
have written over the tree a running process reads, which is the thing the
symlink exists to prevent.

The postinst prunes `releases/`, keeping the live release and the one it
replaced, because on a manifest box `/update` does that and here nothing else
would.

### One updater

A box installed from the package gets `FLEETWRIGHT_RELEASE_SOURCE=apt` in
`/etc/fleetwright.env`, and every question about releases goes to apt from then
on (`src/core/apt-release.js`, through `checkRelease`). The manifest is never
fetched. Asking it as well would report versions apt has not been given yet,
offer a button that installs past apt, and leave the next `apt upgrade` to move
`current` back. Two updaters take turns.

So on such a box:

- **`/update`** reports apt's candidate, and **Apply update** installs the
  package alone: `install/fleetwright-package-upgrade.service` runs
  `apt-get install --only-upgrade fleetwright` and nothing else, started with
  `--no-block` because the package's postinst restarts the hub that started
  it. Offered only when the box has the upgrade grant.
- **`/upgrade`** is the operating system, and on such a box that means
  **everything but fleetwright**: `fleetwright-upgrade.service` holds the
  package for its run and lets it go afterwards (a hold the operator set
  themselves is kept). The OS count leaves the package out too, so one release
  is not reported twice. Two buttons, two disjoint sets of packages.
- **`/channel`** is the suite its apt line names: `stable` for a box
  installed from the package, `rolling` for a machine made from an image
  built from main. **Changing it is a unit**, because the sources line is
  root's and the hub is not: `fleetwright-apt-channel@stable.service` or
  `@rolling.service`, granted as two exact lines beside the upgrade units and
  installed with them, runs `install/fleetwright-apt-channel`, which rewrites
  the one suite word, pins the package to the stable suite above priority
  1000 on the way back (a build of main is a prerelease of the next release
  and outranks the last one, so returning to a release is a downgrade apt
  would otherwise refuse) or removes the pin on the way to rolling, and runs
  `apt-get update`. The hub then reads the line
  again and reports the suite the box is on, not the one it asked for. The
  next **Apply update** installs from the new suite when that is an upgrade.
  **The way back to stable is not one:** the pin makes the last release apt's
  candidate, but the package unit runs `apt-get -y install --only-upgrade`
  without `--allow-downgrades`, and apt refuses a downgrade under `-y`. So the
  box keeps the build of main it has until the next release is published,
  which is an ordinary upgrade, and both `/channel` and `/update` say so
  rather than offering an install that would fail (`apt-release.js`,
  `candidateIsOlder`). Without the upgrade grant the channel is pinned and the
  answer says which command grants it.
- **The one-liner refuses**, and names the apt commands for each thing it
  would have done.
- **Removing the package** and re-running the installer clears the source line,
  but only when dpkg agrees the package is gone, so running the installer by
  hand on an apt box cannot quietly hand it a second updater.

Staged rollouts still happen: they happen **before** apt. A release published
at 25% reaches the boxes on the manifest first, and `apt-repo.yml` adds it to
apt only once its manifest says `rollout: 1`. apt's own phased updates are an
Ubuntu mechanism and are not used.

### Joining a fleet under apt

**`sudo fleetwright join fleet.example.com`** is the way a person does it, on
any packaged box, apt or not. It checks the address answers `/healthz` as a
coordinator before anything is written, then hands over to the installer's
wizard with the fleet already named, which asks for the pin (or takes
`--pin`). A bare name means `https://`, because a Worker answers on nothing
else; `localhost` and `127.x` mean `http://`, because the local coordinator has
no certificate; a scheme somebody typed is kept. `src/core/join.js`.

debconf asks the same two things during the install itself, on a first install
and on `dpkg-reconfigure fleetwright`, and never on an upgrade:

| question | priority | |
|---|---|---|
| `fleetwright/coordinator-url` | high | blank installs without joining |
| `fleetwright/pin` | high | spent once, then **cleared from debconf's database** |
| `fleetwright/user` | low | who the sessions run as; blank is the installer's own rule |
| `fleetwright/upgrades` | low | allow system updates from chat; default **yes**, the wizard's own default |
| `fleetwright/reboot` | low | allow reboot from chat; default **no**, because it ends every session |

Preseed them for Ansible or cloud-init:

```sh
echo 'fleetwright fleetwright/coordinator-url string https://fleet.example.com' | sudo debconf-set-selections
echo 'fleetwright fleetwright/pin password 123456' | sudo debconf-set-selections
```

With a URL, the installer runs its wizard with those answers and every other
question at its default: the same as pressing enter through the one-liner.
That means sandboxing on when podman is there, system updates from chat
allowed (apt needs that grant to update the box from the app), reboot from
chat refused, and the services started.

**Changing a grant later is one line, on the box**, and the same line whether
the box came from apt or the one-liner:

```sh
sudo fleetwright grant reboot on        # or: reboot off, upgrades on, upgrades off
sudo fleetwright grant                  # what this box allows now
```

It writes or removes the sudoers rule, installs the units the upgrade rule
names, records the answer in root's own file,
`/usr/local/etc/fleetwright/system-upgrade` or `system-reboot`, and in
`/etc/fleetwright.env`, which the hub reads to decide what it offers, and
restarts the service; sessions keep running. On a deb box `sudo
dpkg-reconfigure fleetwright` asks the two questions again and does the same.
**Those are the only ways to change an answer.** The rules are written from
root's files, beside the release address and for its reason: the env file is
the service user's, so editing it changes nothing, and the installer's next
run puts it back to root's answer and says so. A box from before root kept
these files takes its answers once from the rules already in
`/etc/sudoers.d`, which only root writes, and the env file can add only a
refusal ([security.md](./security.md) G10). A machine the fleet makes on your
pool is born with the answers chosen on the pool's policy, which its first
boot applies with this same command (`docs/hypervisors.md`, "Machines made
here"). The refusal a phone or a chat gets
when a grant is off names this line rather than the rule to type by hand.
There is deliberately no way to do it from the app: the grant is a root-owned
rule that lets an unprivileged service run `systemctl reboot`, and a service
that could write that rule for itself would already hold the privilege. The
apps show the state, from `updates.grants` in the health frame, and the line. The Claude login is skipped, because
it needs somebody to paste a code; connect an account from the app. A
**loopback** URL is read as "run the coordinator here", as it is everywhere
else.

Without a URL the release is laid out and left stopped, and the output says
`sudo fleetwright join fleet.example.com`.

**No apt-get inside the postinst.** dpkg holds the lock for the whole of it, and
the installer's habit of installing what is missing would wait on that lock
forever. What it would reach for is in `Depends` (tmux, curl, sudo) or
`Recommends` (podman, uidmap), and `FLEETWRIGHT_NO_INSTALL_DEPS=1` tells it so.

### Node comes with it

Debian's nodejs is older than `package.json`'s floor, so the package carries
Node's own build: `bin/node` and its licence, about 29 MB of the deb.
`tools/build-host-deb.mjs` checks it against the `SHASUMS256.txt` nodejs.org
publishes beside it. The version is `install/deb/node.env`, which Renovate
moves with `versioning=node`: LTS lines only, and a Node security release skips
the three-day soak like every other advisory.

Node's build is linked against libc, libgcc_s, libstdc++ and, from Node 25,
libatomic, which a stock Debian 13 does not install. `Depends` names all four
packages, and the builder reads `bin/node`'s NEEDED entries and refuses a Node
that wants a library the control file does not cover, naming the package to
add (`SHARED_LIBRARY_PACKAGES` in `tools/build-host-deb.mjs`).
`test/host-deb.test.js` holds the Node running the tests to the same table,
so a bump that links something new fails before the deb is built.

It lives in `/usr/lib/fleetwright/node`, off `PATH`, so it neither shadows nor
is shadowed by a distro nodejs. The units name it outright, and the CLIs in
`/usr/local/bin` are short wrappers that name it too. It is also the node root
runs: the installer will not execute one the service user can replace, and
`fleetwright-migrate` hands this one to the installer it runs.

**`fleetwright` in `/usr/local/bin` is root's own on a packaged box.** The
release tree is the service user's, so the command does not point into it for
root: as root it runs root's copy of the release from
`/usr/local/lib/fleetwright-sidecar` (the sidecar's store, above), and as
anybody else it runs `current`. That is what makes `sudo fleetwright grant`
and `sudo fleetwright join` safe to tell somebody to type. A box with no
root-owned copy refuses them as root, and says how to make one.

### Remove and purge

`apt remove` stops and disables the services (the node they name is about to
go) and keeps `/etc` and the box's identity, as removing any Debian package
keeps its conffiles. `apt purge` runs the release's own `uninstall.sh --purge`:
units, sudoers rules, the host key, and every release under `/opt/fleetwright`.

## What this does not solve

**The sandbox image is a second artifact** and stays one. It is versioned by
digest, refreshed by `/update` and by a session start, and `minSandboxImage`
is how a host release says which one it needs. Merging them would mean
shipping a container layer to update a JavaScript file.

**A release has to carry a working installer, and CI checks that it does.**
This went back and forth, and the reason is worth keeping. A migration first
ran the installer *inside* the release, so a broken one could not be migrated
to and could only be **superseded**: one afternoon produced three releases that
way, each fixing a bug the previous one had hidden, in code that had never
executed. `FLEETWRIGHT_PAYLOAD` was the answer for a while — the helper ran
the installer **the box already had**, refreshed by `curl … | sudo /bin/sh`, and
pointed it at the release as payload. That also meant root executing a script
out of a checkout the service user owns, which is the grant the helper's own
header refuses. So both routes through the helper run the installer out of a
**verified copy of the release**, unpacked where only root can reach, and the
payload option is what lets that copy's templates point at `current`. The cost
is the one this paragraph started with, paid differently: a release's
installer must start, `test/packaged-installer.test.js` runs it before one
ships, and the helper's `--help` smoke check refuses a release whose installer
cannot start before `current` moves.

The release still ships `install/`, and that is what somebody unpacking a
tarball by hand runs, what the helper runs, and since the heal, where the box's
own copy of the helper is refreshed from.

**A fresh box starts from a release.** `bootstrap.sh` used to clone the
repository — it had to, because `install.sh` lived in it — so the installer
always ran from a checkout, `PACKAGED` was always 0, and *every* install by the
documented one-liner produced a git working tree that the installer's last act
was to offer to convert into the layout it could have started in. Now the
one-liner fetches `manifest.json` (the latest GitHub release; `FLEETWRIGHT_CHANNEL=rolling`
takes the tag every merge republishes; `FLEETWRIGHT_MANIFEST=` names one
outright for a fork or a mirror), fetches the tarball it names, checks the
sha256 **before anything is unpacked**, unpacks it somewhere temporary and
hands over to the `install.sh` inside — which lays the release out under
`/opt/fleetwright` exactly as it does for a migration, and is told the manifest
address so `/update` reads from the same place the tarball was verified
against. The temporary copy goes on every exit, refusals included. No git, no
clone of the monorepo, no writable tree to drift.

Three boxes still get a checkout, on purpose. `--from-source`, for a box
somebody **edits**. A box that already has one at `/opt/fleetwright-src`, which is
kept the shape it was — laying a release beside a checkout the units still
point at would be two installs arguing over one box, and the installer's own
conversion offer remains the way across: a **fresh** checkout defaults to yes,
a box that was **already running** defaults to no, and with no terminal it
never converts and names the command. And a repository that is not on GitHub,
where there is no release address to derive and a guess would be a 404 blamed
on the installer; it says so and clones.

**As root, a checkout is used only when root owns it outright** — every
directory from `/` down to it, and everything in it, writable by nobody else
and with no link out of it — and root's git then reads no global or system
config and runs no hook or `core.fsmonitor`. The installer gives a checkout to
the service user so `/update` can pull, so after its first install it is
theirs, and root running its `install.sh` (or git running its hooks) would be
root running their code. A **converted** box, whose units run
`/opt/fleetwright/current`, keeps its old checkout and now fetches and checks
the release instead, which is what makes `curl … | sudo /bin/sh -s -- --repair`
safe advice there. A box that **runs** its checkout is refused with the two
ways on: `sudo /usr/local/sbin/fleetwright-migrate` onto releases, or reading
the checkout and running its installer as root knowingly — the one place it
stays the service user's (`security.md`, G10).

**Development boxes still want the checkout.** `--from-source` keeps that, and
the fallback in step 3 means the two can coexist indefinitely rather than
needing a flag day of their own.

## What "compiled" would and would not buy

Worth writing down, because it is the natural thing to reach for and half of
the reason usually given for it is wrong.

**Obscurity: nothing.** A bundle is readable JavaScript and a Node SEA has the
same JavaScript inside it — `strings` gets you most of the way and an unpacker
gets you the rest. Shipping an executable does not hide the code, and anything
built on the belief that it does is built on sand.

**Integrity: a great deal, and this is the reason.** One artifact with one
sha256 is verifiable. A `node_modules` tree of thousands of files edited in
place is not — nobody notices a changed line in a transitive dependency on a
running host. That is what turns *"has this box been tampered with"* into a
question with an answer.

**No install-time execution.** npm runs lifecycle scripts from every package in
the tree. A release is unpacked and runs none of them, on a box whose whole
purpose is to be trustworthy.

**The same bytes everywhere.** "The same commit" never quite promised that once
`npm ci` was involved.

So the tarball is kept and a single-file executable is not pursued: it would add
an experimental Node feature and a platform matrix to buy the one property —
obscurity — that is worth nothing here.

## Migration is the requirement, not a step

> installing the new packaged version must allow users to migrate from current
> version and clean up

Every install is an upgrade. Boxes are already running the checkout layout, so
a release cannot behave as though it landed on a clean machine — and two
installs side by side is not harmless leftovers, it is a box where the next
update picks one and nobody can tell which is running.

What makes this a directory removal rather than a data migration: **nothing that
matters lives in the install directory.** The env files are in `/etc`, the
registry and credentials in `/var/lib/fleetwright`, the host key in
`/var/lib/fleetwright-sidecar`. The units are rewritten with `__DIR__` pointing at the
release, so the switch has already happened before anything is deleted.

Three rules the installer follows, in this order:

1. **The old unit files are copied before they are overwritten.** Their
   `ExecStart` is the only record of where the previous install lived.
2. **Nothing is removed until the new fleetwright has been SEEN to start.**
   Removing first would leave a box with neither.
3. **A working tree with uncommitted changes is never deleted.** It is reported
   instead, with the command to remove it. Deleting somebody's unsaved work to
   tidy a directory is not a trade an installer gets to make.
