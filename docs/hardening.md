# Hardening a host

> Let's work on ensuring a host doesn't get compromised and then the risk boils
> down to what a session has.

That is the right decomposition, and it is also why the GitHub App stays
installable by **any account** — see [github-app.md](./github-app.md). The
private key's blast radius is bounded by the host it sits on, so the host is
where the work goes.

## Measured, not recommended

**On Linux.** Every directive below is a systemd one and every number is from
`systemd-analyze`; a Mac host has neither. See [None of this is a Mac](#none-of-this-is-a-mac)
before following any of it.

Every directive below was tested with `systemd-run`, one property at a time,
against the thing that unit actually has to do. The **rejected** list is the
valuable half: this repo runs rootless podman and a tmux server a person
attaches to from their own shell, and most of what a hardening guide recommends
breaks one of those *silently*.

```sh
# what fleetwright must survive
systemd-run --quiet --wait --pipe --property=<DIRECTIVE> \
  podman run --rm docker.io/library/alpine:latest true

# what the sidecar must survive: write+chmod 0600 in the state dir, ed25519,
# listen on loopback, make a request
systemd-run --quiet --wait --pipe --working-directory=$PWD <PROPERTIES> \
  node ./sidecar-probe.mjs
```

## Result

| unit | before | after |
|---|---|---|
| `fleetwright` | **9.0 UNSAFE** | **7.2 MEDIUM** |
| `fleetwright-sidecar` | 8.8 EXPOSED | **3.4 OK** |

`systemd-analyze security --offline=true install/<unit>.service` reproduces
these. The gap between the two is not an inconsistency — it is the difference
between a process that spawns containers and one that spawns nothing.

## None of this is a Mac

`install.sh` installs a Mac host — it detects `Darwin`, installs through
Homebrew, and writes launchd daemons to `/Library/LaunchDaemons`. Somebody who
does that and then reads this page gets a hundred lines about a service manager
their box does not run.

**The units are launchd, and none of these properties exist there.**
`NoNewPrivileges`, `ProtectSystem`, `PrivateTmp` and the rest are systemd
directives. launchd has its own, far fewer, and not a mapping of these. The two
scores above come from `systemd-analyze security`, which has no equivalent to
run — so there is no number for a Mac host and this page does not have one to
give.

**And the session half is different too, which matters more.** The premise at
the top of this page is that hardening the host narrows what a compromised
fleetwright or sidecar reaches, while what a SESSION can do is bounded by the
container. On a Mac there is no container. `install.sh` says so as it goes:

    no sandbox on macOS — sessions run directly on this Mac, so only its admins can start them here

Rootless podman on macOS is not rootless podman: there is no user namespace to
be root in, so podman runs a Linux VM, and a session in that VM has no Xcode
and no simulator, which is most of why a Mac is in a fleet. So the installer
no longer offers `podman machine` as a way on. The hub gives `platform` as the
reason it is not contained, which no setting changes, and only the box's
admins can start sessions there, the rule for every box that is not contained
(`runsSessionsFor`). A session on a Mac is an ordinary process running as the
box's account on the real machine, not root in a filesystem that is thrown
away on stop. Everything [`trust.md`](./trust.md) says about what a session
holds still applies; what does not apply is the containment either side of it.

**What this page would need to be true of a Mac** is the launchd equivalent of
the table below, measured the same way rather than recommended. It is not done.

**What is done is the install, the update, and what root does in both.**
`.github/workflows/mac-host.yml` runs `install.sh` on a GitHub macOS runner on
every change to what it installs: both launchd daemons load and stay up as the
service user, the hub answers on loopback, the host key is made 0600 in a 0700
directory with the right owner, the plists' log files fill and `/logs` reads
them, `--upgrade` restarts both daemons and `uninstall.sh` takes it all back
out. A second job installs with the phone's line, updates from the app and
watches the watchdog put a release that cannot start back
([`ci.md`](./ci.md#the-macos-hosts-phone-path)). What neither can prove is in
the next section, with the boundary between the box's account and root.

## The box's account and root, on a Mac

On Linux, `sudo` hands root a fixed `secure_path` and root's own `HOME`, so a
root helper the service user may start runs nothing that user put on its
`PATH`. A Mac's `sudo` does neither. It keeps the caller's `PATH`, where
Homebrew's directory comes first and belongs to whoever installed Homebrew,
often the box's own account, and it keeps the caller's `HOME`, where curl
reads `~/.curlrc` and git `~/.gitconfig`. A security review of this layer
found that this made the update helper's passwordless rule a way from the
box's account to root: the helper's first command, `uname`, came off that
`PATH`. What is built:

- **The helper's sudoers file pins root's environment.**
  `/private/etc/sudoers.d/fleetwright-migrate` holds Linux's one line and one
  more, root's, 0440, checked with `visudo` before it is installed:

  ```
  <account> ALL=(root) NOPASSWD: /usr/local/sbin/fleetwright-migrate ""
  Defaults!/usr/local/sbin/fleetwright-migrate env_reset, always_set_home, secure_path="/usr/bin:/bin:/usr/sbin:/sbin"
  ```

- **The helper, the one-liner, the installer and the uninstaller pin it
  again themselves**,
  before any other command, after asking `/usr/bin/uname` by its path whether
  this is a Mac: `PATH=/usr/bin:/bin:/usr/sbin:/sbin` and `HOME=/var/root`.
  Neither the sudoers line nor the scripts lean on the other. On a Mac they
  run curl with `-q`, which reads no `~/.curlrc`, and check the release with
  Apple's `shasum`, since a `sha256sum` on a Mac is one somebody put there.
  The helper unpacks the release with `sudo -u` as the base's owner, and writes
  the installer's run to root's `/var/log/fleetwright-migrate.log` before
  anything else sees it, so the hub restarting halfway does not cut it off.
  Linux runs all four as it did. And every `sudo` line the box prints for a
  person to type names Apple's tool by its path (`sudo /bin/launchctl …`,
  `sudo /usr/bin/pmset -c sleep 0`), as its install line names `/bin/sh`.
- **What a Mac needs from elsewhere is reached by its path, or as its owner.**
  tmux and node by absolute path, and as root only where the box's account
  cannot replace them (`root_may_run`, the check Linux makes); brew as the
  account that owns Homebrew; claude and npm as the box's account. On a heal,
  the root half of an update, a node the box's account could replace is
  refused outright, which is why a Mac whose Homebrew is that account's needs
  a node from nodejs.org ([`deployment.md`](./deployment.md#on-a-mac)).
- **Root's files live where only root writes.** The helper goes in
  `/usr/local/sbin`, and only when the box's account cannot change that
  directory: on an Intel Mac whose Homebrew is that account's it can, so the
  installer leaves the helper and its rule out and says each update needs the
  install line by hand. The update watchdog and root's record of the release
  address live in `/Library/Fleetwright`, which is root's on every Mac.
- **`ROOT_GUARD` on a packaged Mac.** `sudo fleetwright …` and
  `sudo fleetwright-sidecar …` are refused with the reason: the code is under
  `/opt/fleetwright/current`, which the box's account rewrites on every
  update, and a Mac keeps no copy that only root can change. Root's way in is
  the install line, which fetches and checks the release itself. Where
  `/usr/local/bin` is the account's to change (Intel Homebrew again), the
  refusal there could be swapped for something else, and the installer warns.
- **A value written into a plist is letters, digits and `._/:+@-`.** The
  installer writes each LaunchDaemon with `sed`, and on a Mac some of the
  values come from places the box's account names: the directory of a claude
  found in its shell, a node under `~/.nvm`. `<` or `&` is markup in a plist
  root loads, and `|`, `\` or a newline would bend the `sed` expression that
  writes it, so a value with anything else is refused, not escaped.
- **`user_which` asks the account's own shell, as the account.** Where the
  installer needs to know where the box's account finds claude or npm, it
  reads that account's login shell from Directory Services by its path, runs
  it with `-lc` as the account (one of Apple's `/bin/zsh`, `/bin/bash`,
  `/bin/sh`, `/bin/ksh`; anything else is asked as zsh), and takes the answer
  only when it is an absolute path in the plist's character set. Root runs
  what it finds only as that account.
- **Never as root.** The installer will not make root the box's account,
  which is what the line pasted into a root shell would otherwise do. On
  Linux it makes an account instead, `fleetwright`
  ([deployment.md](./deployment.md#a-box-with-only-root)); on a Mac it stops. A
  named account with uid 0, `root` or another, is refused on Linux too, as
  are a name outside letters, digits and `._-`, and an account that does
  not exist or has no home. It is run from an
  administrator account, since only an administrator can `sudo` on a Mac;
  a box meant to run as a separate standard account is installed by an
  administrator naming it, in Add a machine's "Account on the machine" or
  as `FLEETWRIGHT_USER=<account>` after `sudo`, and every later run, and
  the uninstaller, reads it back from the plist. A line with a pairing code
  that names a different account than the box already runs as is refused,
  so a pasted line cannot move a box to another account; moving one is a
  run with the account and no code
  ([`deployment.md`](./deployment.md#which-account-runs-the-line)).
- **Homebrew, when the line installs it, is fetched pinned and run as the
  administrator.** On a Mac with none, and only when a person at its
  Terminal says yes, the installer downloads Homebrew's installer script as
  root with `curl -q` over HTTPS from one commit of `Homebrew/install`
  (never `HEAD`) into a fresh `mktemp -d` directory, checks it with Apple's
  `shasum -a 256` against the digest this release carries, and runs it as
  the administrator who ran the line (`SUDO_USER`), never as root, with
  that Terminal for its questions. A digest that does not match stops
  before the script runs. Renovate moves the commit, and
  `scripts/pin-homebrew-install.mjs` writes the digest for it and refuses a
  commit younger than three days; the pull request links the diff between
  the two commits, to be read before it merges.

What is still true, said plainly:

- **A login shell that stalls can stall an install.** `user_which` runs the
  account's login shell, which reads its startup files; one that waits on
  input or on the network holds the install with it. It is asked only when
  claude or npm is not where the installer looks first.
- **A planted Homebrew binary is reached only by what a person types.**
  Nothing the box runs as root finds a bare name on Homebrew's `PATH`, and
  every `sudo` line it prints names its tool by path. A command a person
  types after `sudo` in their own shell, that is not one of the box's lines,
  still looks there, and on a box whose Homebrew belongs to its own account,
  anything running as that account (a session, with no sandbox to stop it)
  can put a file there. Name the full path, as the box's own lines do.
- **The pin covers Homebrew's installer script, not Homebrew.** That
  script clones brew itself from Homebrew's repository as it is on the
  day, unpinned, as it does for anybody installing from brew.sh, and what
  brew installs later is Homebrew's to serve. The script runs with the
  administrator's rights and asks for their password when it needs
  `sudo`. Trusting Homebrew is the price of node and tmux on a Mac either
  way; the pin only makes sure the script that starts it is the one this
  release was checked against.
- **A session holds what the box's account holds**, the sidecar's key
  included, since on a Mac they are one account. Pinned admins do not hold
  against a session there, for that reason ([`security.md`](./security.md)
  §9-G8, G10).
- **No reboot reaches a Mac from the fleet.** A remote reboot with FileVault
  on strands the Mac at its unlock screen, so the coordinator refuses
  `reboot` and `upgrade` for a box that says so (`platform_unavailable`).
  What a runner cannot show is the owner's Mac's to prove: a reboot, sleep,
  FileVault, and the sudoers rule mattering on an account that does not
  already have every `sudo`.

## What breaks fleetwright, and how

| directive | measured result |
|---|---|
| `NoNewPrivileges` | `newuidmap`/`newgidmap` are setuid-root and are how rootless podman gets a user namespace. A setuid binary under this reports **euid 65534 instead of 0** — it does not fail, it silently does nothing |
| `RestrictSUIDSGID` | podman does not start: crun dies with ``cannot resolve `null` under rootfs``. It also stops a session running `apt install sudo` |
| `PrivateTmp` | tmux's socket is `/tmp/tmux-<uid>`. A tmux server started under this is **invisible to `tmux ls` from the user's shell** — every `fleetwright attach` stops working |
| `ProtectHome` | rootless podman stores images in `~/.local/share/containers`; the Claude credential is in `~/.claude` |
| `ProtectSystem=strict` | podman run fails. `full` fitted podman and then failed the upgrade, three rounds of it, because the sudo'd `apt-get` ran inside the hub's namespace and dpkg could not write `/etc` or `/usr`. That upgrade now runs in its own oneshot unit (`install/fleetwright-upgrade.service`) and the hub's grant is `systemctl start` of it, so the reason `full` was rejected is gone — but `full` against `podman run` under this unit has not been re-measured since, and the unit stays `no` until it is; the line to run is in the unit's own comment |
| `ProtectKernelTunables` | podman run fails |
| `ProtectControlGroups` | podman run fails; it writes its own cgroup |
| `ProtectHostname` | podman run fails |
| `ProtectProc=invisible` | mounts the service's `/proc` hidepid — and rootless podman keeps one **pause namespace** per user that every container joins, so the hidepid `/proc` gets baked into it. A hidepid `/proc` is not "fully visible", so the kernel refuses a container a fresh proc mount: every session dies at start with ``crun: mount `proc` to `proc`: Operation not permitted`` — an error that blames crun. Added once without surviving this test; dormant until the release-first update re-applied the unit and each box's next start poisoned its pause, a fleet-wide outage. **Removing it is not enough on a broken box** — the poisoned pause outlives a restart — so fleetwright recreates it on startup (`healRootlessSandbox`), which is what makes an in-app update recover the box. The **sidecar keeps it** — it spawns nothing, so it has no pause |
| `ProtectKernelLogs=yes` | the same failure as `ProtectProc`, one directive over, and why dropping `ProtectProc` alone did not fix the fleet. It overmounts `/proc/kmsg` onto systemd's inaccessible marker, which *also* makes `/proc` not "fully visible" — so the container's fresh proc mount is refused with the identical ``mount `proc` to `proc`: Operation not permitted``, the mask riding into the shared pause namespace exactly like hidepid. Measured: a pause created without it mounts proc, one created with it does not, same box and kernel. Kernel-version sensitive like `ProtectProc`. The **sidecar keeps it** — it spawns nothing |
| `PrivateDevices` | podman run fails, and it implies `NoNewPrivileges` |
| `RestrictNamespaces` | a container *is* namespaces |
| `SystemCallFilter` | not attempted: the filter applies to every child, and here that includes crun and whatever a session installs and runs |

**`RestrictSUIDSGID` is the one worth reading twice.** The obvious reason to
reject it — "it blocks setuid, and rootless podman needs setuid" — is wrong:
measured, a setuid binary under `RestrictSUIDSGID=yes` still reaches euid 0. It
blocks *creating* setuid files, not executing them. It is rejected for a
different, larger reason, and an assumption would have got the right answer for
the wrong cause and then been applied wrongly somewhere else.

## The sidecar takes everything fleetwright cannot

It is a single Node process: WebSocket to the coordinator, HTTP to
`127.0.0.1:8790`, and files in its own state directory. It **spawns nothing**,
and it never touches the credential store directly — connect, link and unlink
all go through fleetwright's API. So every directive rejected above is available
here, including the full seccomp filter.

**And it runs as its own account.** `install.sh` creates `fleetwright-sidecar`
(a system account, no login shell, home at its state directory) and the unit
says `User=fleetwright-sidecar`; the session user keeps `fleetwright.service`.
The sidecar holds this box's private key and the coordinator socket; the
session user holds every member's Claude and provider credential and the
podman image store. With one uid each could read the other's half — a
compromised sidecar could read `~/.claude` and `connections/*.env`, and a
session escape landing as the service user could read the host key. The code
had to stop crossing that line first: the labels, channel, variant and house
rules the sidecar used to read out of fleetwright's state directory ride on
`/api/state` now, and the two things it wrote there — the commit-confirm
evidence and a renewed provider token — are requests to fleetwright, which
owns the files. With nothing left to read, `ProtectHome=yes` follows.

**And it runs code the session user cannot change.** A separate uid is only a
boundary if the other side cannot rewrite what that uid runs, and for a while
it could: the unit ran the sidecar straight out of the release tree, which
belongs to the session user so `/update` can unpack releases and swap
`current`. Rewrite the sidecar's bundle, write the restart marker the hub
already lets you write, and three seconds later `Restart=always` is running
your code as `fleetwright-sidecar`, host key in reach. The installer's own
comment on that chown said "there is nothing to escalate to", which was true of
the hub and false of the sidecar. (And until the same change, the installer's
account check ran before a function it called existed, failed on every box,
and quietly put the sidecar back on the session user's uid — so the boundary
had never been in place on any Linux host. The check now runs where it can.)

So on a packaged Linux box the sidecar runs from a **root-owned store**,
`/usr/local/lib/fleetwright-sidecar`: `releases/<version>/` holding read-only
copies of verified releases, `current` pointing at the newest, and `launch.mjs`,
which the unit runs. Root fills it from one source only, the installer's own
tree, and only when the installer can see that tree is out of the session
user's reach: the deb's sha-checked extract, the tarball `bootstrap.sh`
checked, or the one `fleetwright-migrate` checked, each in a `0700` directory
of root's. It is never copied out of `releases/`. Every root-run route
refreshes it: `apt` upgrades, the one-liner, `--repair`, and the heal every
in-app update ends with, which is `fleetwright-migrate` running the verified
installer.

**The skew this accepts, said plainly.** An update the session user applies
without root, on a box where the heal cannot run, moves the hub and not the
sidecar: the sidecar keeps its root-owned release until root next runs a
verified installer. Its health frame reports both (`head` is what it runs,
`installed` is `current`) and the apps draw the gap. The store keeps the
release root last copied and the one before it, and `launch.mjs` follows the
hub's `current` when root has a copy of that release, so the commit-confirm
watchdog pointing `current` back after a failed update moves the sidecar back
with it.

**Where it cannot hold, the installer says so.** It checks the sidecar's
entry, the directory it runs in and its node, and every directory and symlink
on the way to them, and when the session user could change any of them it
prints that the host key is not protected from that user, and why. A git
checkout is the usual case and is not a fault: it is a box somebody edits, and
`/update` pulls into it as the session user, so there is no verified tree to
copy and no separation to have. The other half of the account — a compromised
sidecar cannot read the session user's credentials — holds either way.

**Root's commands run root's code, by the same store.** The product tells
people to type `sudo fleetwright grant reboot on`, `sudo fleetwright join …`
and `sudo fleetwright doctor --repair`, and on a packaged box the
`/usr/local/bin` link those went through pointed into `current`, so root ran
the session user's `bin/fleetwright` — and grant and join then ran
`current`'s installer as root. Now `fleetwright`, `fw` and `agent-hub` there
are a root-owned wrapper: as root it runs the store's copy with a node the
session user cannot replace, telling the installer `current` is the payload
(the heal's arrangement), and as anybody else it runs `current` as before.
With no store, or no such node, root is refused with the reason and the
command that fixes it. A checkout has no root-owned tree, so `sudo
fleetwright` there runs the checkout, and the installer says so. doctor, run
as root, asks claude as the session user, whose binary and credentials it is.

**And the installer stopped acting in the session user's reach as root.** The
heal is a route that user can start alone (`sudo -n fleetwright-migrate`), so
everything it does as root has to be safe against them: it no longer runs
their `claude` or a node from their home (a system node is used, or the heal
refuses), writes the Claude hook and the sidecar's token as them rather than
through paths they could point elsewhere, refuses a payload that is not a
release instead of treating `current` as a checkout and running `npm` in it
(and passes `--ignore-scripts` on a real checkout), never copies a release
from inside `/opt/fleetwright` nor to a version that is a path, `chown`s
their trees without following links, and drops the sidecar's
`safe.directory` for a checkout the box no longer runs.

**And it holds its own token.** The hub mints two: the operator's (`api-token`,
which opens the web UI and every command) and the sidecar's (`sidecar-token`),
and `install.sh` — root, the one party that can read both sides — copies the
second into `/etc/fleetwright-sidecar.env`. A request on the sidecar's token
reaches the routes the sidecar calls and, on `/api/command`, exactly the
command shapes `toCommandLine` builds (`src/core/sidecar-scope.js`, held equal
to that function by a test). Not the web UI; not bare `/login` or `/login
force`, which sign the *box* in; not `/accounts` beyond `remove`.

What that narrows, said plainly: the sidecar is the fleet's hand on this box,
so a compromised one can still do what a compromised coordinator could ask of
it — start a session as anyone, link a credential into a member's row. What it
can no longer do is what the sidecar never does. The account bounds what it
*reads*; the token bounds what it *asks*; and the coordinator, which verifies
who is asking, is where authorization lives (`docs/sidecar.md` §1).

It also closed a gap the separate account opened: the sidecar used to find the
hub's token by reading `api-token` out of the hub's state directory, which a
second account cannot enter. A fresh install had a sidecar with nothing to send
and a hub that refuses an empty credential — by design. The installer's handoff
is the fix, and the sidecar's own fallback (`sidecar-token`, then `api-token`)
still covers a Mac, a runner and a checkout by hand, where both run as one user.

```ini
SystemCallFilter=@system-service
SystemCallErrorNumber=EPERM
```

**That second line is why the filter is usable at all.** With the default
action, `@system-service` kills Node outright — `status=31/SYS`, before it
prints anything. Node makes a call outside that set and tolerates being
*refused* but not being *shot*. The syscall is denied either way; this chooses
which of "denied" and "dead" the process gets.

## The sandbox escape hatch, checked

`FLEETWRIGHT_SANDBOX_ARGS` is spliced straight into `podman run`. Most of what it
is asked to do is ordinary — an extra mount, `--device=/dev/kvm` for an
emulator — but a handful of options do not *extend* the sandbox, they **remove**
it, while every document here goes on describing a session as contained.

Refused by name at startup: `--privileged`, `--userns=host`, `--network=host`,
`--pid=host`, `--ipc=host`, `--uts=host`, `--cap-add=ALL|SYS_ADMIN|…`,
`--security-opt seccomp=unconfined|apparmor=unconfined|label=disable`, and any
bind mount whose host side is the root, the podman or docker socket, `/etc`,
`/root`, `/proc`, `/sys`, `/dev`, `/run`, or a `.ssh`, `.gnupg`, `.aws`,
`.claude`, `.config`, `.kube` or `.docker` directory wherever it lives.

The first version refused only `/`, which is the mount nobody types. The one
that actually gets pasted is the container socket — "let the agent build
images" — and inside a root-capable container that is the whole box, with no
warning. The list is matched by path segment, so `/etcetera` is still yours;
and it is a list of names, so a mount that hands over the box some other way
is refused by nothing here. `FLEETWRIGHT_SANDBOX_ARGS` is split like a command
line — quotes group, a backslash escapes — so a path with a space reaches
podman as one argument and the check sees the argument the operator meant.

The refusal is escapable, deliberately:

```sh
FLEETWRIGHT_SANDBOX_ALLOW_UNSAFE_ARGS=1
```

A refusal somebody cannot act on gets worked around by deleting the check. With
the override the box starts and **warns on every start** — somebody who typed it
knows, somebody who inherited the box does not.

This is not a defence against whoever can write the env file; they own the box.
It is a defence against the option somebody pasted from a forum three months ago
that nobody has re-read since.

## What is deliberately still true

A session gets **root inside its container** — on a box that has one; see
[None of this is a Mac](#none-of-this-is-a-mac) — and that is the product.
Hardening the host does not narrow what a session can do to itself, and is not
meant to.
What it narrows is what a compromised *fleetwright* or *sidecar* reaches — which is
the half of the risk that is not the session's by design.

## Still open

- ~~**A hub token scoped to what the sidecar does.**~~ Done — see "And it holds
  its own token" above, and the honest account of what it does and does not
  narrow.
- **Distroless or containerised sidecar**, for the same reason and further.
- The credential-terminating proxy in [trust.md](./trust.md), which is the only
  thing that changes what a session holds.
