# Deployment

How to stand this up on a real box, and — just as important — what is not
standable-up yet.

## What is deployable today

| | status |
|---|---|
| **Session manager** (`fleetwright`) — sessions from the app, web UI, CLI | ✅ installer, systemd unit, hook |
| **Sidecar** — validates intents, drives the session manager | ✅ websocket + stdio, systemd unit, `doctor` |
| **Coordinator** — hosts dial in, scheduler places work, HTTP API out | ✅ as a Node process **or** a Cloudflare Worker |
| **Sandboxes** — real root per session, discarded on stop | ✅ image, launch path, `/forget` deletes volumes |
| **Cloudflare deployment** (Worker + Durable Objects) | ✅ deployed by CI to `fleet.thetech.network` |
| **Push notifications** | ✅ built end to end; delivery confirmed on both platforms, 3 Sep 2026 |
| **Android app** | ⚠️ in open testing on Play — what is proven is [`app-parity.md`'s table](./app-parity.md#what-is-actually-proven-about-the-apps), which this row defers to |
| **iOS app** | ⚠️ in beta on TestFlight — same table, same deferral |
| **A Mac as a box** | ⚠️ built: installed with the phone's line, updated from the app and put back by its watchdog on a GitHub macOS runner in CI ([On a Mac](#on-a-mac)); not yet run on a Mac somebody keeps as a box |

A box you set up today runs its half of the loop: this box as a fleet host,
and sandboxed sessions with real root inside a container whose filesystem is
thrown away on every stop. The other half — the coordinator — is a Cloudflare
Worker ([`coordinator-deploy.md`](./coordinator-deploy.md)), and never a
service on a box ([`auth-and-join.md`](./auth-and-join.md)). The host half is
validated on hardware — see [§10 of `design.md`](./design.md).

The ⚠️ rows are the honest ones: built, and unproven in the one way that
matters until somebody runs them.

**Push is no longer one of them.** As of 3 Sep 2026 a notification has reached
both an iPhone and an Android phone, reported by the maintainer running the
fleet — which is the only kind of evidence that row could ever have had, and
the thing it had been waiting on since the sender was written.

## Prerequisites

**A Linux host**, and nothing else you have to install by hand. §9 of
`design.md` explains why validating any of the sandbox work on macOS proves less
than it looks like it does. A Mac can be a permanent box too, with the
Command Line Tools installed first and no sandbox for its sessions; the line
offers to install Homebrew when the Mac has none.
[On a Mac](#on-a-mac) below is the whole of it, and [`hardening.md`](./hardening.md) says what it costs.

The installer installs what is missing — tmux, podman, git, curl — from the
distribution's own repositories. On Linux it does not pipe a remote script into
a shell. A Mac with no Homebrew is the one exception, and only when a person at
the Mac says yes: it runs Homebrew's own installer script, pinned to one commit
and checked against its SHA-256 first ([Before the line](#before-the-line)).
`FLEETWRIGHT_NO_INSTALL_DEPS=1` turns all of that off for a box where package
management is somebody else's job, and then it tells you what to install instead.

**Node (>= 24, which `package.json` requires) it installs too, where only root
can change it.** This used to be the one thing the installer refused: Debian 13
ships node 20, and closing that gap meant changing how the machine gets
software, which the installer left to a separate command. On the first box
installed into a second fleet, a fresh Debian 13 LXC, that rule cost three
commands and a dead end. The installer put Debian's node 20 on the box, then
refused it as too old. The separate command then asked which account the fleet
would run as, on a box that had only root. The owner changed the rule. When no
Node 24 or newer that root may run is on the box, the installer installs one,
in this order:

- the distribution's own `nodejs`, only when the version its package manager
  *would* install is 24 or newer. The installer asks the package manager
  before installing anything, and installs nothing when it cannot get an
  answer;
- otherwise Node's own build, at the version the deb carries
  (`install/deb/node.env`), checked against the `SHASUMS256.txt` nodejs.org
  publishes beside it, into `/usr/local/lib/nodejs`, linked from
  `/usr/local/bin/node`. Only root can change any of it, so root may run it on
  every update. The units name `/usr/local/bin/node`, which does not move from
  one version to the next. Renovate moves the version together with the deb's.
  `rm -rf /usr/local/lib/nodejs /usr/local/bin/node /usr/local/bin/npm /usr/local/bin/npx`
  undoes it.

The same step is a command of its own. It is a no-op on a box that already has
a root-owned Node 24:

```sh
curl -fsSL https://<your-fleet>/prereq | sudo /bin/sh
# or, from a clone: sudo /bin/sh install/prereq.sh
```

`/prereq` and `/install` are each served by your fleet with its own address in
them, so every command either one prints names the fleet you fetched it from.
nvm is no longer used. It put node in the service user's home, which root must
not run, so the repair after every update stopped on a box set up that way.
NodeSource is still not used, because it adds a third-party apt repository and
signing key for good. The header of [`install/prereq.sh`](../install/prereq.sh)
is the full argument. `FLEETWRIGHT_NO_INSTALL_DEPS=1` turns this off along with
the rest, and `FLEETWRIGHT_NODE_BIN` names a node instead.

**claude** — the Claude Code CLI — is the one thing it will not install for you.
Log in during the install, or later from chat with `/login`.

**podman** is needed only for sandboxed sessions. Without it everything else
works and sessions run directly on the box. It runs rootless, as the service
user, so that user needs a subordinate ID range in `/etc/subuid` and
`/etc/subgid` (the installer allocates 100000-165535 when there is none) and
`newuidmap` (Debian's `uidmap`). The range has to be IDs the box actually has:
an unprivileged LXC container has only 65536, and the installer says so and
names the fix on its host ([Proxmox, A box in an LXC container](proxmox.md#a-box-in-an-lxc-container)).

## 1. Install the session manager

```sh
curl -fsSL https://fleet.thetech.network/install | sudo /bin/sh
```

That fetches the current release, checks it against its manifest, and runs the
`install/install.sh` inside it, which lays the release out under
`/opt/fleetwright`. Arguments go after `-s --`, which is how `sh` is told the
rest belongs to the script:

```sh
curl -fsSL https://fleet.thetech.network/install | sudo /bin/sh -s -- --check
```

`/install` serves `install/bootstrap.sh` from this repository, through the
coordinator so the URL is short and the script has exactly one home. Read it
before you run it; it does four things — fetch the release manifest, fetch the
tarball it names, check its sha256 before unpacking anything, hand over to the
installer inside. A fresh box is packaged from its first minute and never needs
git. `FLEETWRIGHT_CHANNEL=rolling` takes the tag every merge republishes
instead of the latest release; `FLEETWRIGHT_MANIFEST=` names a manifest
outright, for a fork or a mirror.

The same thing by hand, from a checkout — which is also what `--from-source`
asks the one-liner for, on a box somebody edits:

```sh
git clone https://github.com/TheTechNetwork/Fleetwright /opt/fleetwright-src
sudo /opt/fleetwright-src/install/install.sh --check    # prerequisites only, changes nothing
sudo /opt/fleetwright-src/install/install.sh

sudo /usr/local/lib/fleetwright-sidecar/current/install/uninstall.sh         # take this box out of the fleet
sudo /usr/local/lib/fleetwright-sidecar/current/install/uninstall.sh --purge # and remove the releases
```

That is root's copy of the release, which only root can change, and not the
one under `/opt/fleetwright/current`: that tree belongs to the service user so
updates can land without root, and running its script with `sudo` runs
whatever the service user left there. On an apt box, `sudo apt purge
fleetwright` does the same. On a checkout install the uninstaller lives under
`/opt/fleetwright-src/install/` instead, and the checkout is the service
user's too — running it as root trusts them as far as running its installer
did.

### Updating

`/update --restart` from chat or the app, or `fleetwright update --restart` on the
box. **It restarts all three services, and none of it needs a terminal.**

The hub restarts itself by exiting — systemd's `Restart=always` brings it back
on the new code, which needs no privilege the service user does not already
have. It cannot restart the sidecar or the coordinator: those are system units
and it has no rights over them.

So the updater leaves a marker in the state directory after a successful pull,
and the hub publishes its time on `/api/state` as `restartRequestedAt`. The
sidecar reads that with every health frame; a time after its own start means it
is running code older than the tree it was launched from, so it exits — the
same mechanism as the hub, arrived at from the other end. It used to read the
marker file itself, which worked while the two services ran as one user and
stopped when the sidecar got its own account (#270): the state directory is
fleetwright's, and an unreadable marker read as no marker.

Three decisions worth knowing:

- **A sudoers rule would also have worked**, and the installer already writes
  two. It is the wrong tool here: a standing privilege escalation, granted for
  the life of the box, to solve a problem that lasts one second.
- **The marker is written after the pull, not by watching git.** A pull is not
  atomic, and a service that notices the tree moved can wake up halfway through
  one and load half an update. "There is a complete new tree" is a different and
  much safer claim than "something changed".
- **A service compares the marker against its own start time.** Without that,
  the service coming back up reads the marker that restarted it and exits again,
  for ever — a restart loop built out of the mechanism meant to end one.

Sessions are untouched throughout: `KillMode=process` in the hub's unit is what
makes that true, and hosts reconnect to a restarted coordinator with the backoff
the transport already has.

### Commit-confirm: an update that undoes itself

A packaged update puts the new release **on trial**. When it lands, the box has
a window — `FLEETWRIGHT_UPDATE_CONFIRM_MS`, ten minutes by default — to prove two
things: that it can **start a session** (the hub runs a real throwaway
container), and that it can **reach its coordinator** (the sidecar connects).
Both, and the trial is confirmed and the update kept. Not both within the
window, and the previous release is put back and the services restart onto it.

This is the Cisco `reload in` pattern, and it exists for the outage this project
already lived through: an update that swapped the code, restarted cleanly, and
left every session dead at `mount proc` — a box that "updated fine" and could no
longer do its job, with no way to tell you. It does not need to tell you: it
reverts. Note that *reaching the coordinator alone would have confirmed that
outage* — the box was online, the sessions were dead — which is why health is
**two halves** and the session probe is one of them.

**Who watchdogs it is the whole design.** The first cut ran the timer inside the
sidecar, and a watchdog that has to start in order to run cannot catch its own
failure to start — and any of the three services can be the one an update
breaks. So the arbiter is **not app code**: a standing systemd timer
(`fleetwright-confirm.timer`) runs a small POSIX-shell script
(`/usr/local/sbin/fleetwright-confirm`) as the service user, on a schedule,
independent of whether the hub or sidecar can start. It is the one thing on the
box always up and never part of an update. The hub and sidecar only *record*
their half of health; the script decides.

It needs no privilege the services lack: moving the `current` symlink and
writing the restart marker are things the service user already owns — the same
reason updates restart the services by exiting rather than by `systemctl`. The
revert is cheap because it reuses what is here: the previous release is kept on
disk beside the live one (see *The layout is the rollback*), so a revert is one
symlink move back, and the marker then bounces all three services onto it — the
same mechanism `/update --restart` uses to go forward.

Two things worth knowing:

- **The window is uptime, not wall clock.** The script reverts only once the
  window has passed both on the clock since the update *and* in uptime since
  boot, so a box merely powered off across the window is not reverted for it —
  only one that was up and could not prove itself.
- **Only packaged boxes revert.** A checkout has no `current` symlink and no
  kept-previous release to move back to, so the timer is installed on packaged
  Linux boxes only; `FLEETWRIGHT_UPDATE_CONFIRM_MS=0` turns the trial off, and an
  update then simply stays as it did before.

### Reclaiming a release the update could not delete

The last step of an update prunes old releases, and it runs as the service user
like everything else about an update. That meets one thing it cannot remove: a
release directory left **root-owned** by an old `sudo` install (see [Why the
pull is not sudo](#why-the-pull-is-not-sudo-when-everything-else-is)). An
unprivileged process cannot `rm` a root-owned tree, and an unhandled error there
once turned an update that had *already applied* into `update failed: EACCES
…/releases/main-81`.

So prune no longer fails on it. It **renames** the directory aside to
`.stale-<name>` — a rename needs write on `releases/` only, which the service
user has — and carries on pruning the rest. The update is unaffected; only a
stale directory is left, out of the release namespace.

Removing that directory is the one step that needs root, and it is automatic and
app-driven — no shell. `/usr/local/sbin/fleetwright-reclaim` is a root-owned
helper installed alongside one narrow sudoers rule, and the hub runs it on the
next start whenever a `.stale-` directory is present. It is scoped exactly — it
removes only `<base>/releases/.stale-*`, nothing else, even as root, with
`<base>` the default `/opt/fleetwright` or `FLEETWRIGHT_BASE` and never a value
from the service user's env file — and doubly
gated: a normal removal has to fail *first* for anything to be quarantined, and
then the helper can touch only that quarantine.

The helper installs **itself** through the update flow. Root's half of a packaged
update already runs the release's own installer with `--repair` (see [Updating](#updating)
and `healAfterRelease`), and that is what writes the helper and its sudoers rule —
so a box updating from the app to a release that carries this lands the mechanism
with no shell, and reclaims on the boot after. The only box that needs a hand is
one whose `fleetwright-migrate` helper is itself stale (root's half then does not
run at all, which the hub already reports); refreshing that one helper is the
pre-existing one-line fix, after which every update refreshes what root owns.

### What an update actually updates

`/update --restart` covers all four moving parts, and it took three separate
bugs to get there:

| | fixed in |
|---|---|
| the code | always did |
| npm packages | always did |
| **the other services** — sidecar, coordinator | #127: the hub restarted itself and told you to ssh in for the rest |
| **the sandbox image** | this change: `ensureSandboxImage` returned on its first line for the life of a box |

The image is the one people are surprised by, because it does not look like a
dependency. It is: the session entrypoint, the credential seeding and the trust
flags all live inside it, so a fix shipped there reached nobody until somebody
ran `podman pull` by hand. **A locally-built image (`localhost/…`) is never
refreshed** — a box that builds its own is saying it wants that one.

Running sessions keep the image they started with; a container does not swap
its filesystem underneath itself. The refresh changes what the *next* session
gets, which is when it matters.

A refresh that fails is reported and does not fail the update: the box has a
working image and the registry is what went wrong.

**A session start can check too, but no longer does by default.** A background
re-pull kept a box current without anybody running `/update` — and it changed
what sessions run with no changelog and no line a person looks at, which is the
silent drift the `updates` verb and `/update` exist to replace. So the default
is now off: the image moves when you update, the same deliberate moment as the
app and the OS, and `updates` shows when the tag it is on could still drift
under one.

A box that genuinely wants its image to track a tag on its own sets
`FLEETWRIGHT_SANDBOX_REFRESH_MS` (`21600000` is the old six hours). When it opts
in, four constraints keep that off the critical path:

- **stamped** — at most once every `FLEETWRIGHT_SANDBOX_REFRESH_MS`, read off a
  file mtime
- **bounded** — a 60s timeout, so a slow registry costs seconds and a hung one
  costs nothing
- **never fatal** — no network, no podman, a timeout, an unwritable stamp: all
  fall through to starting on the image already on disk
- **only when a volume is about to be created**, because that is when the
  image's contents are baked into a session. A resume keeps its own.

The stamp is written even when the pull *fails*, so a box that is offline for a
day does not retry on every single start.

### Cloning a box that is already installed

**Do not, without reading this.** `/var/lib/fleetwright-sidecar/host-key.json` is the
machine's identity in the fleet — whoever holds it *is* that host. Clone the
disk and two machines hold the same private key, so the coordinator sees one
host: they take turns proving the same identity and disconnecting each other,
for ever, with nothing in either box's logs to explain it.

The installer detects this now. It fingerprints the machine next to the key
(`/etc/machine-id`, or the IOPlatformUUID on macOS) and if the key turns up on
different hardware it sets the key aside, says so, and makes a new one — so the
clone needs enrolling again, which is the correct outcome.

It sets the key aside rather than deleting it because there is one case where
the clone is meant to *replace* the original: move the file back, and then
destroy the original rather than leaving it running.

Either way, remove the stale entry from the coordinator:

```sh
curl -sX DELETE -H "Authorization: Bearer $TOKEN" https://COORDINATOR/api/hosts/HOSTID
```

To take a box out properly, `install/uninstall.sh` removes the services, the
config, the sudoers rules, the CLIs, the `SessionStart` hook and the identity —
and deliberately leaves `~/fleetwright-runs`, running tmux sessions, and
node/tmux/podman/claude alone. Those are work and dependencies, not this.

Three environment variables change where it comes from and where it goes, which
is what you want for a fork or a branch under test:

| | |
|---|---|
| `FLEETWRIGHT_REPO` | default `https://github.com/TheTechNetwork/Fleetwright` |
| `FLEETWRIGHT_REF` | default `main` |
| `FLEETWRIGHT_DIR` | default `/opt/fleetwright-src` |

> **If it says node was not found but `node -v` works for you**, that is `sudo`.
> It replaces `PATH` with sudoers' `secure_path` — usually just `/usr/*` and
> `/bin` — so a node installed by nvm, fnm, volta or asdf lives somewhere the
> script cannot see. The installer now looks in all of those places and asks
> your login shell as well, so this should resolve itself; if it still cannot
> find it, point at it directly:
>
> ```sh
> sudo FLEETWRIGHT_NODE_BIN=$(command -v node) /opt/fleetwright-src/install/install.sh
> ```
>
> Note that the systemd unit records whichever node it finds. If that is a
> version-manager path inside your home, a later `nvm install` will move it and
> the service will fail to start — the installer warns when this applies. A
> system-wide node (`apt install nodejs`, nodesource, `n`) avoids it.

One script does everything:

- checks prerequisites (node, tmux, claude, podman)
- creates `/etc/fleetwright.env` and `/etc/fleetwright-sidecar.env`, both `0600`
- **copies the hub URL and token into the sidecar's config**, so there is no
  secret to hand-copy between files — the step people get wrong
- installs the systemd unit and registers the Claude Code **SessionStart hook**
- builds the sandbox image (`localhost/fleetwright-session:latest`) if podman is present
- links `fleetwright`, `fw` and `fleetwright-sidecar` — on a packaged box as
  root-owned wrappers, so `sudo fleetwright …` runs root's copy of the release
  and never the tree the service user can change

It is idempotent — re-run it after `git pull` and it will never overwrite a
config that already exists. `FLEETWRIGHT_REBUILD_IMAGE=1` forces an image
rebuild; `FLEETWRIGHT_BUILD_IMAGE=0` skips it.

### What the wizard asks

Run on a terminal, `install.sh` asks rather than leaving you a checklist. In
order:

| it asks | what to have ready | blank means |
|---|---|---|
| Coordinator URL to join | the Worker's address — not asked when you curled the coordinator's own `/install`, which carries it | set `FLEETWRIGHT_COORDINATOR_URL` in `/etc/fleetwright-sidecar.env` later |
| Enrolment pin | six digits from the app (Machines › Add a machine) — not asked when the one line the app shows was run, which carries the pin as `FLEETWRIGHT_ENROL_PIN` | not enrolled yet; run `fleetwright-sidecar enrol <pin>` later |
| Sandbox sessions? | needs podman | sessions run directly on the box |
| Enable and start the services now? | | you start them yourself |

Then it offers to log Claude in, which is the one step that genuinely needs a
person.

One of those is worth planning for before you start:

- **The Firebase JSON.** `scp` it to the box first, because the installer wants
  a path, not a pasted value. Firebase console → Project settings → Service
  accounts → Generate new private key. It reads the file and base64-encodes it
  into the coordinator's env itself — see [`push.md`](./push.md) for why pasting
  the JSON cannot work.

### Credentials

**Hosts do not have a token.** This box generates a keypair on first run, keeps
the private half at `/var/lib/fleetwright-sidecar/host-key.json` (0600), and signs a
nonce on every connection. Joining is a six-digit pin, spent once.

The installer holds no credential that could mint a pin — a box never runs
the coordinator — and every enrolment is asked for. The pin comes from the
coordinator, minted by somebody signed in: on a phone (Machines › Add a
machine), or in a browser at `/me` on the coordinator's address for whoever
has no phone to hand. There is no admin token to mint one with any more.

The app does not want a shared credential. It signs in — Sign in with Apple, or
the system account picker on Android — and is issued a credential of its own,
which can be revoked without disturbing any other device. Sign-in needs
`FLEETWRIGHT_AUTH_ISSUERS`, `FLEETWRIGHT_AUTH_AUDIENCES` and, for anybody but
the first admin, `FLEETWRIGHT_AUTH_ALLOW`; see [`identity.md`](./identity.md).

**From a terminal, that is one curl with a credential issued to somebody
signed in** — a phone's or an MCP client's — written down here because a beta
tester with no app and no Telegram had to find it by reading `openapi.json`,
and nobody should need the API contract to join their own box to their own
coordinator:

```sh
curl -sX POST https://your-coordinator/api/enroll \
  -H "authorization: Bearer $CREDENTIAL" \
  -H 'content-type: application/json' -d '{"kind":"host"}'
# {"ok":true,"code":"...","expiresAt":...,…,"install":"curl -fsSL …","runAs":null}
```

To have the box run as an account that is not the one installing it, name it
in the request, as Add a machine's "Account on the machine" does. The reply
echoes it and the install line carries it:

```sh
curl -sX POST https://your-coordinator/api/enroll \
  -H "authorization: Bearer $CREDENTIAL" \
  -H 'content-type: application/json' -d '{"kind":"host","runAs":"fleetbox"}'
# {"ok":true,"code":"123456",…,"install":"curl -fsSL https://your-coordinator/install | sudo FLEETWRIGHT_USER=fleetbox FLEETWRIGHT_ENROL_PIN=123456 /bin/sh","runAs":"fleetbox"}
```

The coordinator takes letters, digits, `.`, `-` and `_`, starting with a
letter or `_`, up to 32, and refuses `root`, `toor` and `fleetwright-sidecar`
in any case, with a sentence that says why. A device code takes no account,
and a coordinator with no installer to carry it (no `FLEETWRIGHT_INSTALL_URL`)
refuses one with 409 `no_installer` and mints nothing: name the account after
`sudo` when you install instead.

The pin is short-lived and single-use, so mint it when the box is ready to
take it rather than in advance. Leave it blank and the box
stays unenrolled — the sidecar keeps connecting and getting refused until
someone runs `fleetwright-sidecar enrol <pin>`, as the sidecar's account
(`sudo -u fleetwright-sidecar`).

### A machine nobody will be at: a join token

A pin has to be typed within ten minutes. A machine that installs while
nobody is there (an image build, cloud-init at first boot, Ansible, a deb
preseed) takes a **join token** instead: one new machine, under the name it
was made for, for an hour, a day or a week, spent once
([`auth-and-join.md`](./auth-and-join.md#join-tokens)). Make one in the app
(Machines › Add a machine › Set up a machine later), or over the API with a
credential issued to somebody signed in:

```sh
curl -sX POST https://your-coordinator/api/join-tokens \
  -H "authorization: Bearer $CREDENTIAL" \
  -H 'content-type: application/json' -d '{"hostId":"build-3","hours":24}'
# {"ok":true,"id":"…","token":"fwj_…","hostId":"build-3","runAs":null,"expiresAt":…,
#  "install":"curl -fsSL https://your-coordinator/install | sudo FLEETWRIGHT_HOST_ID=build-3 FLEETWRIGHT_JOIN_TOKEN=fwj_… /bin/sh",
#  "cloudInit":"#cloud-config\nruncmd:\n  - 'curl -fsSL … /bin/sh'\n"}
```

The reply is the only place the token is ever shown: the fleet keeps its
hash. `hours` is 1 to 168 (a day when left out), and `runAs` names the
account as it does for a pin. Anyone holding the token can add a machine by
that name until it is spent or expires, so put it in that one machine's
setup and never in an image other machines start from.

**cloud-init**, as the reply's `cloudInit` gives it, for the machine's user
data. runcmd runs as root after the network is up; if the fleet still cannot
be reached, the sidecar keeps the token and asks again until it is answered:

```yaml
#cloud-config
runcmd:
  - 'curl -fsSL https://your-coordinator/install | FLEETWRIGHT_HOST_ID=build-3 FLEETWRIGHT_JOIN_TOKEN=fwj_… /bin/sh'
```

**Ansible**: one named token per machine, made where the play runs and spent
on the machine it names. There is no token for many machines, by design:

```yaml
- hosts: new_boxes
  gather_facts: false
  tasks:
    - name: Make this machine's join token
      delegate_to: localhost
      ansible.builtin.uri:
        url: https://your-coordinator/api/join-tokens
        method: POST
        headers: { authorization: "Bearer {{ lookup('env', 'FLEETWRIGHT_CREDENTIAL') }}" }
        body_format: json
        body: { hostId: "{{ inventory_hostname }}", hours: 1 }
      register: join
      no_log: true

    - name: Install and join
      become: true
      ansible.builtin.shell: curl -fsSL https://your-coordinator/install | /bin/sh
      environment:
        FLEETWRIGHT_HOST_ID: "{{ inventory_hostname }}"
        FLEETWRIGHT_JOIN_TOKEN: "{{ join.json.token }}"
      no_log: true
```

`no_log` keeps the token out of Ansible's output; the installer never prints
it either. **A deb** takes it preseeded, and clears it from debconf once read:

```sh
echo 'fleetwright fleetwright/coordinator-url string https://your-coordinator' | debconf-set-selections
echo 'fleetwright fleetwright/join-token password fwj_…' | debconf-set-selections
```

On a box that is already installed, `sudo fleetwright join your-coordinator
--token fwj_…` spends it, or `fleetwright-sidecar enrol fwj_…` as the
sidecar's account. Waiting tokens are listed under Set up a machine later,
each with Cancel, and `GET /api/join-tokens` and `DELETE
/api/join-tokens/{id}` do the same.

It is idempotent. Re-run it after `git pull` and it will never overwrite a value
that is already set — which also means the way to *change* an answer is to edit
the env file, not to re-run.

`docs/session-manager.md` is the full session-manager manual: commands, permission
modes, resume behaviour, exposing the web UI.

### The one thing not to change in the unit

`KillMode=process` in `install/fleetwright.service` is load-bearing. The tmux
server that holds every session is started by that service, so it lands in the
unit's cgroup. With the default `KillMode=control-group` a plain
`systemctl restart fleetwright` reaps the whole cgroup — including tmux — and
takes down every live session at once. That is not hypothetical; it is why the
comment is there.

## On a Mac

A Mac can be a permanent box. It joins with the line the phone shows, runs as
three LaunchDaemons that start at boot without waiting for anybody to sign in
(FileVault aside: see [After a power cut](#after-a-power-cut)), and takes
updates from the app. It runs sessions without a sandbox, and the fleet
never reboots it or installs macOS updates on it. CI installs and updates one
on a GitHub macOS runner on every change to this path
([`ci.md`](./ci.md#the-macos-hosts-phone-path)); no Mac somebody keeps as a box
has run it yet.

### Before the line

- **The Command Line Tools:** `xcode-select --install`. Sessions need git, and
  without the tools `/usr/bin/git` opens an install dialog nobody is there to
  answer. Homebrew's installer brings them, but the line checks for them
  before it offers Homebrew, so install them first on a Mac with neither.
- **Homebrew**, where node and tmux come from. Install it from
  [brew.sh](https://brew.sh) first, or let the line offer it: on a Mac with
  none, run from a Terminal by an administrator, the installer asks "Install
  Homebrew now, as <you>?" and on yes runs Homebrew's own installer as that
  administrator, never as root. It may ask for that account's password and to
  press Return, and takes a few minutes. The script is fetched from the one
  commit of Homebrew's installer repository that this release names, and its
  SHA-256 has to match the one this release carries before it runs; a
  mismatch stops with nothing changed. That pin covers the installer script
  only. brew itself is cloned by that script from Homebrew's repository as it
  is that day, as it is when you install from brew.sh. Homebrew installed this
  way belongs to the administrator who ran the line, which decides the node
  step below.
- **Claude Code**, installed for the account the box will run as, as on Linux.
- **A node root can run, when Homebrew belongs to the box's account.** The
  installer runs node as root, and it will not run, as root, a node the box's
  account could replace. Homebrew's node belongs to whoever installed
  Homebrew, which on a Mac the line set up is usually the box's account. So
  the line, run from a Terminal, asks "Install Node <version> from nodejs.org
  for root to run?" and on yes fetches Node's own macOS package at the version
  this release names, checks its SHA-256 against the one this release carries
  (the package's line in nodejs.org's `SHASUMS256.txt`), checks with `pkgutil`
  that it is signed through Apple's Developer ID chain by "Developer ID
  Installer: Node.js Foundation (HX7739G8FX)", installs it with Apple's
  `installer`, and checks that `/usr/local/bin/node` is then a node 24 or newer
  that only root can change. Root uses that one from then on. A no, or a
  package that fails a check, installs nothing and the install goes on with
  the warning below. Installing the package from
  [nodejs.org](https://nodejs.org) yourself before the line does the same.
  With Homebrew installed by a different administrator account, its node is
  fine and none of this is asked.

  With nobody to ask (no terminal, `FLEETWRIGHT_ASK_NONE=1`, `--check`) it is
  not offered. The install finishes with a warning that root runs the
  account's node, and the root half of every update from the app stops and
  says why. Both name the line that heals it: the install line again, from an
  administrator's Terminal, with `-s -- --repair` after `/bin/sh`, answered yes:

  ```sh
  curl -fsSL https://your-coordinator/install | sudo /bin/sh -s -- --repair
  ```

The installer checks the first two before it changes anything. Without the
Command Line Tools it stops and prints the line that installs them. Without
Homebrew it offers to install it, as above, and stops with the line from
brew.sh instead when nobody can answer: no terminal, `FLEETWRIGHT_ASK_NONE=1`,
`--check`, `--upgrade` or `--repair`, or a line run from a root shell. A no, a
script that does not match, or Homebrew's installer stopping each stops the
install too, with nothing of Fleetwright's changed. `FLEETWRIGHT_NO_INSTALL_DEPS=1` skips the
Homebrew check and the offer, for a Mac whose software is managed some other
way.

**An Intel Mac whose Homebrew belongs to the box's account** keeps Homebrew in
`/usr/local`, so `/usr/local/sbin` and `/usr/local/bin` are that account's to
change. The installer does not put the update helper there, since the account
could replace what root runs, and says so at the end. Each update then needs
the install line run again on the Mac, with `-s -- --repair` after `/bin/sh`,
and each of those runs warns that root is running a node the account can
replace. Node's package is not offered there, because the node it puts in
`/usr/local/bin` would be the account's to replace too. Homebrew installed by
another administrator avoids both.

### A box with only root

A fresh LXC container or VM often has root and no other account. Run there, the
line used to print `user   : root` and carry on: the hub, every session and
every member's credential as root, and a box that reports itself unsandboxed
and turns members away. On Linux, the line run from root's own shell (no
`SUDO_USER`, or `sudo` from root) on a box whose units name no account now
makes one and runs the box as it:

```
  ok   made the account fleetwright to run this box as
```

From root's shell the line needs no `sudo`, which a fresh container may not
have. The pin goes in front of the shell instead:

```sh
curl -fsSL https://<your-fleet>/install | FLEETWRIGHT_ENROL_PIN=123456 /bin/sh
```

The account is `fleetwright` unless `FLEETWRIGHT_USER` names another. It gets a
home, a shell and its own group, and is never uid 0. Its password is locked,
so nothing logs into it with one. `FLEETWRIGHT_USER` is the name of a Linux
account on this machine. It is not a fleet address and not an email. The
account is made after the name has been checked and before anything else is
changed. `--check` makes nothing and says what it would make. Later runs read
the account back from the unit. `userdel -r fleetwright` removes it after an
uninstall.

This is the owner's decision, made for the same reason as the Node one above:
a person who typed one line should not have to make an account by hand and type
the line again. On a box that already runs, as root or as anybody, nothing
changes. A Mac still refuses a root shell (below). An account there is a
login-window user whose secure token needs an administrator's password, and a
Mac always has an administrator who can run the line from their own Terminal.

### Which account runs the line

Run it from an administrator account, in that account's own Terminal: on a
Mac only an administrator can `sudo`. The phone says the same: "Linux or
macOS. On a Mac, run it from an administrator account, not a root shell. It
installs Homebrew if the Mac has none."

The box runs as one account: the hub, the sidecar (one account on a Mac,
where Linux gives the sidecar its own) and every session.

- **A Mac only you use:** your own administrator account, and the box runs as
  you. Leave "Account on the machine" blank.
- **A Mac other members use:** a standard account made for the box, so their
  sessions run as that account and not as you. A standard account cannot run
  the line, so an administrator runs it and the line names the account. Make
  the account on the Mac first, then type its name into Add a machine's
  "Account on the machine" before New pairing code. The phone shows "Runs as
  fleetbox" above the line, and the line carries it after `sudo`:

  ```sh
  curl -fsSL https://your-coordinator/install | sudo FLEETWRIGHT_USER=fleetbox FLEETWRIGHT_ENROL_PIN=123456 /bin/sh
  ```

  Typing `FLEETWRIGHT_USER=fleetbox` into the line yourself does the same,
  and is the way on a fleet whose coordinator has no installer to carry it.
  Later runs read the account from the box's own daemon and need no
  `FLEETWRIGHT_USER`.
- **Never from a root shell.** After `sudo -s`, or in root's own Terminal, the
  line has no account to run the box as except root. It stops before changing
  anything and says to run it from an administrator account, naming
  `FLEETWRIGHT_USER=<account>` for a separate standard account.

**The field, on either platform.** "Account on the machine" is on Add a
machine for every machine, Linux too, and it is optional: blank means
whoever runs the line, as before. Both phones check the name as you type and
keep New pairing code off until it passes: letters, digits, dot, dash and
underscore, starting with a letter or `_`, up to 32, and never `root`, `toor`
or `fleetwright-sidecar`. The coordinator checks it again when it mints the
code. A coordinator from before this does not carry the account at all, and
the phone can tell: it shows the code with `fleetwright-sidecar enrol <code>`
and no install line, and says "Account not set: your fleet needs an update.
Leave it blank to get the install command." A box that is already installed
and takes the code with `fleetwright-sidecar enrol` keeps the account it runs
as now, and the phone says so beside that line: "Already installed, it keeps
the account it runs as now."

**The installer checks the account again on the machine**, because the line
is text a person pastes and anybody can edit. Each of these stops it before
anything is laid out, with a sentence that names the account and the fix:

- a name outside that alphabet, or longer than 32;
- **an account that does not exist on the machine**, when the line is run
  with `sudo` from a person's account. The installer does not make one then;
  make it first, with its home directory. Run from root's own shell, it makes
  the account instead ([A box with only root](#a-box-with-only-root));
- an account with uid 0, `root` or any other, on Linux and on a Mac;
- on Linux, the sidecar's own account, which is kept apart from sessions so
  they cannot reach the box's key;
- an account with no home directory, since sessions keep their work there;
- **a line with a code that names a different account than the box already
  runs as.** A new code pasted on a box that is already installed must not
  quietly move it to another account: it stops, names both, and says to run
  the line without `FLEETWRIGHT_USER`, or make a new code with the account
  blank.

To move a box to another account on purpose, run the installer again with
`FLEETWRIGHT_USER=<account>` and no code. An account named that way wins over
the one the box's unit or plist names, which is what makes it a move rather
than a rerun. On a sandboxed Linux box the sessions' volumes stay behind in
the old account's store ([Sandbox the sessions](#3-sandbox-the-sessions)).

On a Mac it warns, and goes on, when the named account is an administrator
and not the one running the line: a Mac other members use is better run as a
standard account made for it. When the account passes, the install says
"runs as fleetbox, as the install command names (FLEETWRIGHT_USER)".

**`/bin/sh`, not `sh`.** `sudo` on a Mac looks a bare name up on your own
`PATH`, where Homebrew's directory comes first; `/bin/sh` is Apple's, and only
root can change it. The phone's line is written that way, and so is every
`sudo` line the box prints for you to type: `/bin/launchctl`,
`/usr/bin/pmset`. Do the same with anything else you type after `sudo` on a
box whose Homebrew is its own account's.

### What it does and does not do

| | on a Mac | why |
|---|---|---|
| Sandbox | none | Podman on a Mac is a Linux virtual machine, with no Xcode and no simulator in it, and those are most of why a Mac is in a fleet. Sessions run as the box's account on the Mac itself, so only the box's admins can start them there, the rule for every box without a sandbox. The box gives `platform` as the reason, and no setting changes it. |
| Reboot from the app | not offered | With FileVault on, a Mac restarted from afar waits at its unlock screen until somebody signs in at it. |
| System upgrades from the app | not offered | macOS updates are installed on the Mac itself. |
| Updates from the app | work | Apply update lays the release out and restarts the hub and the sidecar onto it, which launchd brings back. The update helper then runs as root through its one sudoers rule and rewrites and reloads the daemons, as it rewrites the units on Linux. Running sessions keep running. |
| A bad update put back | on its own, where the watchdog is installed | Every Mac installed with the phone's line has it: a LaunchDaemon that runs once a minute. A release that does not both start a session and reach its coordinator within ten minutes is put back. An update's reply promises this only on a box that has it. |

The coordinator refuses a reboot or an upgrade for a Mac before anything
reaches it, with the code `platform_unavailable`. Both phones show "Not
available on macOS." on those rows, and on the machine's page: "This Mac runs
sessions without a sandbox, so only its admins can start them here."

### Sleep

A Mac that sleeps runs no sessions, and the fleet shows it offline until
somebody wakes it. The installer does not change power settings. If the Mac
is set to sleep, the end of the install says so and prints the line that
keeps it awake on power:

```sh
sudo /usr/bin/pmset -c sleep 0
```

`fleetwright doctor` warns about it, with the same line, every time it runs.
`-c` means on power: a laptop kept as a box still sleeps on its battery rather
than running it flat.

### After a power cut

With FileVault on, a Mac that lost power starts at its unlock screen, and
nothing runs until somebody signs in at the Mac itself: not the box's
daemons, not its sessions. The fleet shows it offline until then. It is the
same reason the app offers no reboot. The installer changes neither of the two
settings that decide how a power cut goes: whether the Mac starts again when
power comes back (`sudo /usr/bin/pmset -a autorestart 1`, on a Mac that has
the setting), and FileVault itself.

### Is it running

```sh
sudo /bin/launchctl print system/network.thetech.fleetwright           # the hub: "state = running"; the installer prints this line
sudo /bin/launchctl print system/network.thetech.fleetwright-sidecar   # the sidecar, the same
sudo /bin/launchctl print system/network.thetech.fleetwright-confirm   # the update watchdog: loaded, not running between runs
curl -s http://127.0.0.1:8790/healthz                                  # {"ok":true,"host":"…"}
fleetwright doctor                                                     # as the box's account
fleetwright-sidecar doctor                                             # the same account, on a Mac
```

There is no journal. The daemons write `/var/log/fleetwright.log`,
`/var/log/fleetwright-sidecar.log` and `/var/log/fleetwright-confirm.log`, and
each update's root half appends to `/var/log/fleetwright-migrate.log`, which
is root's. newsyslog rotates each at 10 MB and keeps five
(`/etc/newsyslog.d/fleetwright.conf`).

As root, `fleetwright` refuses to run on a packaged Mac: its code is the box
account's to change, and a Mac keeps no copy that only root can. Root's way
in is the install line again, run from an administrator account, which keeps
the account the box runs as and fetches and checks the release itself:
`curl -fsSL https://your-coordinator/install | sudo /bin/sh -s -- --repair`.

### Taking it out

```sh
sudo /bin/bash /opt/fleetwright/current/install/uninstall.sh           # daemons, watchdog, config, the fleet identity
sudo /bin/bash /opt/fleetwright/current/install/uninstall.sh --purge   # and the releases under /opt/fleetwright
```

It shows what it will remove and asks for the Mac's hostname first. It reads
the account the box runs as back from the hub's daemon (`UserName` in its
plist; on Linux, `User=` in its unit), as the installer does, so on a Mac with
a box account of its own it edits that account's Claude Code settings and not
yours, with nothing added to the line. That includes a box whose account was
named under Add a machine. `FLEETWRIGHT_USER=<account>` after `sudo` still
wins when you give it, and is the way to name the account on a box whose
daemon is already gone.

A Linux box runs root's own copy of the uninstaller, and a Mac has none, so
this is the box account's copy run as root, which trusts that account as far
as installing did. Like the installer, it sets root's `PATH` to Apple's
directories and root's `HOME` before it runs anything. It removes the
Fleetwright SessionStart hook from the account's `~/.claude/settings.json`
with Homebrew's node (`/opt/homebrew/bin/node` or `/usr/local/bin/node`), run
as that account; with neither, it says so and leaves the hook for you to
remove by hand. The logs in `/var/log`, `~/fleetwright-runs`, Homebrew and
what it installed are left where they are.

## 2. Run the fleet

If you answered the wizard, this is already done: both env files are written,
this box is enrolled, and the services are running as `fleetwright` and
`fleetwright-sidecar`. Skip to the check below.

```sh
systemctl status fleetwright fleetwright-sidecar
```

To do it by hand, or to point this host at a different coordinator, the whole
configuration is two lines in `/etc/fleetwright-sidecar.env`:

```
FLEETWRIGHT_COORDINATOR_URL=https://fleet.thetech.network   # your Worker
FLEETWRIGHT_TRANSPORT=websocket
```

There is no token to add. The sidecar refuses to start without a pinned origin
— §5: the agent pins the coordinator it will talk to, so a compromised
coordinator cannot redirect it — and it refuses to *connect* until it has been
enrolled:

```sh
fleetwright-sidecar enrol 123456     # a pin from the app
fleetwright-sidecar doctor           # says whether the coordinator accepts it
```

The pin comes from the app — Machines › Add a machine — or from the curl above;
the box is the only place it can be spent.

**Where the coordinator runs is not a choice any more.** It is a Cloudflare
Worker — no port, no cert, no tunnel, see
[`coordinator-deploy.md`](./coordinator-deploy.md) — or, when that exists, the
same Worker under `workerd` in a container for a fleet that never leaves your
network. It used to also run as a Node process on a box; that stopped being
part of the package in [`auth-and-join.md`](./auth-and-join.md), and a box
that ran one is told so by the installer, which retires the unit. Check the
host:

```sh
fleetwright-sidecar doctor
```

```
 ok   configuration
 ok   fleetwright reachable at http://127.0.0.1:8790
 ok   fleetwright accepts the token  — 0/5 running on unabandoned
 ok   claude is logged in on the hub  — you@example.com (max)
 ok   host id unabandoned  — labels: gpu, debian13
```

Then drive the fleet through the coordinator, with a device credential issued to
somebody signed in, a phone's or an MCP client's:

```sh
C=https://your-coordinator; H='authorization: Bearer fwk_…'
curl -s -H "$H" $C/api/hosts                # who is in the fleet, and why not
curl -s -H "$H" $C/api/list                 # every session, attributed by host
curl -s -H "$H" $C/api/status/bigjob
curl -s -H "$H" -X POST $C/api/intent \
  -H 'content-type: application/json' \
  -d '{"verb":"start","params":{"name":"api"}}'
```

`FLEETWRIGHT_TRANSPORT=stdio` speaks the same protocol over stdin/stdout instead,
for driving one sidecar by hand with no coordinator:

```sh
echo '{"v":3,"kind":"intent","id":"idem-0000001","verb":"health","issuedAt":'$(date +%s000)'}' \
  | fleetwright-sidecar
```

Replies come back on **stdout** as newline-delimited JSON; logs go to
**stderr**. That split is deliberate and enforced — an `info` line landing on
stdout would not be noise, it would be a corrupted message.

### The units

`install/fleetwright.service` and `install/fleetwright-sidecar.service`,
installed and started by the installer. (There was a
`fleetwright-coordinator.service` for a box that ran its own coordinator;
no box does now, and the installer retires a leftover one.) The sidecar's
unit only became possible with the websocket transport:
under `stdio` the process ends when stdin does, so a unit would have
crash-looped.

The sidecar's unit carries `StateDirectory=fleetwright-sidecar`, which is what creates
`/var/lib/fleetwright-sidecar` 0700 owned by the sidecar's own account before the
process starts. That is where this box's private key lives — the whole of its
identity in the fleet. Deliberately not under `/etc` with the env file: an env
file is a config file people copy between boxes, and this must never be copied.

The sidecar runs as **`fleetwright-sidecar`**, a system account the installer
creates, and not as the user the sessions run as — so the process holding the
coordinator socket cannot read the credential files, and the process running
sessions cannot read the host key ([`hardening.md`](./hardening.md)). Set
`FLEETWRIGHT_SIDECAR_USER` before running the installer to name another account,
or to the session user to keep the old shape. A box installed before this is
moved on its next install: the key directory and the sidecar's env file change
owner, once.

### Hook socket directory

fleetwright serves one unix socket per sandboxed session, each in a directory
of its own, under `FLEETWRIGHT_SANDBOX_HOOK_SOCKET_DIR` (default
`hook-sockets` in the state directory, so `/var/lib/fleetwright/hook-sockets`).
The directory is made `0700` for the service user; the socket is `0600`, or
`0666` in a `0711` session directory under `--userns=nomap` — see
[`hook-socket.md`](./hook-socket.md) for why both layers matter.

It is under the state directory because it has to outlive a restart: a
running session holds its own directory, and the hub that starts listens in it
again. It used to be `/run/fleetwright`, the unit's `RuntimeDirectory`, which
systemd deletes whenever the service stops, and every running session lost the
credential broker with it. A session's directory is removed when the session
is deleted for good. A unix socket path is limited to 107 bytes, so a state
directory with a long path needs this pointed somewhere shorter; the hub says
so rather than starting the session without one.

The default used to be `/run/fleetwright-sidecar`, the sidecar's runtime
directory, from a design in which the sidecar served these sockets. It never
did, and once the sidecar runs as its own user that directory is one fleetwright
cannot enter. A box that set the old path explicitly keeps it, and a box that
set `/run/fleetwright` explicitly keeps the restart problem until it removes
the line.

`sessions.js` opens a socket per session as it starts one and closes it on
stop, so this is live rather than idle: it is how a sandboxed session's
conversation uuid gets out of the container at all.

## 3. Sandbox the sessions

Off by default, because it needs podman and a built image and a box without
either must keep working exactly as before. Turn it on in `/etc/fleetwright.env`:

```
FLEETWRIGHT_SANDBOX=1
```

and `systemctl restart fleetwright`. Every new session's pane process becomes
`podman run -it` instead of `claude`, which is the whole of design.md §2:

| state | where | lifetime |
|---|---|---|
| conversation (`~/.claude`) | volume `claude-<name>` | survives stop, deleted on `/forget` |
| workspace (`/work`) | volume `work-<name>` | survives stop, deleted on `/forget` |
| system (packages, `/etc`, anything root did) | container fs | **gone on every stop** |

The session gets real root. It can `apt install` whatever it needs, and all of
it is discarded when the container stops — which is why the image is deliberately
minimal rather than pre-loaded with a toolchain.

tmux does not move: `capture-pane` reads the TUI podman is drawing and
`send-keys` types into it, so resume-dialog detection, the Remote Control retry
and `peek` all keep working untouched.

**Turning it on is also what opens the box to members.** Without it a session
is a pane under the service user, which holds everybody's credentials on the
box, so the coordinator places a member's session only on a box that reports
`sandboxed: true` or that acts for that member alone; on an operator's box
running sessions directly, only an admin can start or resume one. The box
reports `true` only with the sandbox on, no `FLEETWRIGHT_SANDBOX_ARGS` that
end containment (`--privileged` among them), and sessions in the `nomap` user
namespace, and a box too old to report it is treated as unsandboxed until it
is updated ([security.md](./security.md) G8).

**And it is not enough on a box whose service runs as root.** podman refuses
`nomap` to root, so sessions there fall back to the host user namespace and
root in a session is root on the machine: the box reports `false` with the
reason `userns_root`, says on every start that members are refused, and a
refused member is told to run fleetwright as its own user. `install.sh` runs
the service as `FLEETWRIGHT_USER`, the user its unit already names, or the
user who ran it through `sudo`. From root's own shell on Linux, with none of
those, it makes an account and runs the box as that account
([A box with only root](#a-box-with-only-root)). A box installed as root
before that keeps running as root until it is moved, and this paragraph is
why it should be. `FLEETWRIGHT_USER=root` is refused outright. docker
(`FLEETWRIGHT_PODMAN_BIN=docker`) and `FLEETWRIGHT_SANDBOX_USERNS=host` are
refused the same way, each with its own reason. A box with more than one
reason, root with the sandbox off for instance, gives every one, and the
refusal names each fix and says it takes all of them.

**Moving a root-run box to its own user leaves its sessions' state behind.**
The `claude-<name>` and `work-<name>` volumes are in root's podman store, and
the new user's rootless store cannot see them, so a session resumed after the
move starts with an empty conversation and an empty `/work`. Nothing in
Fleetwright moves them. To keep a session, copy both of its volumes across
before resuming it, for each session name:

```sh
d=$(sudo mktemp -d)    # mode 0700: the export holds that session's Claude login
sudo podman volume export claude-<name> -o "$d/claude-<name>.tar"
sudo chown -R fleetwright "$d"
sudo -u fleetwright podman volume create claude-<name>
sudo -u fleetwright podman volume import claude-<name> "$d/claude-<name>.tar"
sudo rm -r "$d"
```

and the same for `work-<name>`, with the new service user in place of
`fleetwright`. The export goes in a directory only root can open, and then
only the new user, rather than straight into `/tmp`, where it would be
readable by every account on the box while it is there. These are podman's own commands (`podman volume import` needs
the volume to exist first), and nothing in this repository tests them. A
session you do not need can be left to `/forget` instead.

Two things to know:

- **Credentials are seeded once per session.** A fresh `claude-<name>` volume is
  empty, so the first launch copies `.credentials.json` in — without it the
  session comes up unauthenticated and hangs at a login prompt nobody can
  answer. `FLEETWRIGHT_SANDBOX_CREDENTIALS` points at the source; set it empty to
  manage credentials yourself.
- **The hook socket is what makes a session resumable.** The conversation uuid
  arrives over the per-session socket fleetwright opens before `podman run`.
  If it cannot be opened, fleetwright warns loudly and starts anyway, because a
  session you can use now beats no session — but it will have no uuid, and
  `/resume` will refuse it.

Resource limits are podman flags — `FLEETWRIGHT_SANDBOX_MEMORY` (8g),
`FLEETWRIGHT_SANDBOX_CPUS` (2), `FLEETWRIGHT_SANDBOX_PIDS_LIMIT` (512), and
`FLEETWRIGHT_SANDBOX_ARGS` for anything else.

### KVM for the service user

On a Linux machine with `/dev/kvm`, the installer adds the service user to
the `kvm` group, on install and on repair, and says so (`fleetwright can
open /dev/kvm now (added to the kvm group), so this box can run microVMs
where KVM lets it`). A box with `/dev/kvm` and no `kvm` group, or one where
`usermod` fails, is warned about and installs anyway. The machine's page
then reads *MicroVMs: Can run them* once the service restarts; *Can't run
them* says why (the hypervisor passes no virtualization through, the kernel
has no KVM, the service user cannot open it, or KVM refused to start a VM).
A machine installed before this is put in the group the next time the
installer runs on it, or by hand: `sudo usermod -aG kvm fleetwright` and a
restart.

### Still to do here

The services run as an unprivileged user and podman runs rootless — what is
**unverified** is the property that arrangement exists for: that uid 0 inside
a container maps to the unprivileged service user on the host, so an escape
lands as nobody. The original hardware validation all ran as root, and nothing
yet asserts the mapping — `security.md` SEC-SESSION-5 is the honest statement.
Treat an escape as landing with the service user's authority at best, root at
worst, until somebody proves which.

## 4. The phone

Only worth doing once the coordinator is reachable from one — which in practice
means the Worker, since a phone on mobile data cannot see a box on your LAN.

1. **Deploy the Worker** — [`coordinator-deploy.md`](./coordinator-deploy.md).
   CI does it on every push to `main` that touches `worker/`.
2. **Install an app** — [Android](../apps/android/README.md) (build the APK, or
   take it from a GitHub release) or [iOS](../apps/ios/README.md) (Xcode, or
   TestFlight once the App Store Connect record exists).
3. **Settings → coordinator URL, then sign in.** There is no token to type: the
   app hands the coordinator an Apple or Google ID token and is issued a
   credential for that device, kept in the keychain or behind a keystore key.
   Nothing is baked into the binary — §5, a credential in an APK is public the
   moment somebody unzips it — and nothing is shared between phones either, so
   losing one is a single revocation.

   This needs `FLEETWRIGHT_AUTH_ISSUERS`, `FLEETWRIGHT_AUTH_AUDIENCES` and
   `FLEETWRIGHT_AUTH_ALLOW` set on the coordinator, with your address on the
   allowlist. See [`identity.md`](./identity.md).
4. **Push** needs a Firebase project and, on Android, `google-services.json`.
   [`push.md`](./push.md) and the app READMEs have the steps.

Siri and Shortcuts need none of this beyond step 3 — §7 designed the API so a
Shortcut could call it directly.

## 5. Verify the whole path

```sh
fleetwright doctor                      # can this box run sessions at all
sudo -u fleetwright-sidecar fleetwright-sidecar doctor    # can the sidecar drive it, and does the coordinator know it
fleetwright list                        # the session manager answers
sudo -u fleetwright-sidecar fleetwright-sidecar identity  # this box's key and fingerprint
curl -s -H "authorization: Bearer fwk_…" https://your-coordinator/api/hosts   # the coordinator sees this box
systemctl status fleetwright
journalctl -u fleetwright -f
```

A host that has connected but not yet reported reads as `unknown` with a
reason, never as healthy — that is deliberate (§3), and `/api/hosts` always
tells you which it is and why.

## Upgrading

From chat or the CLI, which is what `/update` is for — it fast-forwards, refuses
a dirty tree, and restarts by exiting under systemd:

```sh
fleetwright update
```

By hand — and **not with `sudo git pull`**, which is the one way to break this:

```sh
sudo -u "$(stat -c %U /opt/fleetwright-src/bin/fleetwright)" git -C /opt/fleetwright-src pull
sudo /opt/fleetwright-src/install/install.sh   # idempotent; never overwrites config
sudo systemctl restart fleetwright
```

### Recovering a fleet stranded by a protocol bump

A host running code from **before** the forward-bump fix (`decideRelease`
allowing a release at or ahead of it) refuses to cross a protocol bump: its
`/update` sees the new release's protocol differ from its own and declines,
saying "update the coordinator first" — which does nothing, because nothing on
the host consults the coordinator. The fix cannot reach it the ordinary way: the
button that would apply it runs the very code that refuses.

The one lever a stranded host still obeys is the **manifest it polls** — and its
gate only fires when the manifest *has* a protocol (`if (typeof m.protocol ===
'number' && …)`). So a **recovery release built without one** is accepted by
every host's existing update button, stuck-old or current.

**On the rolling channel, this is a button.** Run the *Host release* workflow by
hand (Actions → Host release → Run workflow) with **recovery** ticked. It builds
from `main` (which carries the fix), omits the manifest's protocol field, and
republishes the rolling tag — the one address a rolling host polls. No shell, no
release to cut, no per-box work:

1. Actions → **Host release** → **Run workflow**, branch `main`, **recovery: ✓**.
2. Wait for it to go green (it publishes to the `rolling` tag).
3. **Hold merges to `main` for ~20 minutes.** Hosts poll every 15 minutes, and
   the *next* ordinary merge republishes a protocol-carrying manifest that would
   re-strand any host that has not yet polled. This window is the whole cost of
   the guard being off.
4. Each stranded host's update button now offers the release (the deadlock
   message is gone). Apply it per host, or fleet-wide with `/update` from the
   app. The host lands on the fixed code and rejoins by negotiation.

Once every host is across, **resume merges** — the next one restores the
protocol-carrying manifest and the downgrade guard with it. A host on the fixed
code crosses every future bump on its own; this is the last manual step the
deadlock needs.

**Off the rolling channel** (a stable host polling `releases/latest/download`),
the same manifest has to be built and attached by hand, because "latest" tracks
GitHub's own published-release pointer rather than a movable tag:

```sh
# From the fixed code (the release you cut carries decideRelease's forward-bump
# fix). RELEASE_RECOVERY omits the manifest's protocol field.
RELEASE_RECOVERY=1 node tools/build-host-package.mjs
# Attach the resulting manifest.json + tarball to the release the stuck hosts'
# `latest` pointer resolves to, then cut a normal release once they are across.
```

### Why the pull is not sudo, when everything else is

Creating `/opt/fleetwright-src` needs root. Living in it does not: the installer
ends with `chown -R $RUN_USER` over the whole checkout, precisely so the service
can fast-forward itself without being given sudo — `/update` from a phone is the
whole point, and a service that can run `sudo git` is a service that can run
anything.

So after the install the directory belongs to the **service user**, and pulling
as root writes root-owned objects into `.git/objects` that the service can then
never add to:

```
error: insufficient permission for adding an object to repository database .git/objects
fatal: failed to write object
```

Either fix puts it right — the installer, because it re-chowns every run:

```sh
sudo /opt/fleetwright-src/install/install.sh
# or just the ownership:
sudo chown -R "$(stat -c %U /opt/fleetwright-src/bin/fleetwright)" /opt/fleetwright-src
```

Re-running the installer is worth doing after a pull rather than just
restarting: new steps get asked about (push was added this way), anything
already set is left alone, and it repairs exactly this. On a box that installs
packaged releases, `/update` does it for you — the release's own installer runs
with `--repair` after the release is laid out (docs/packaging.md, "Root's half
follows the release").

Restarting is safe: the unit's `KillMode=process` leaves the tmux server alone,
sessions survive, and the next reconcile re-adopts them. Restarting the sidecar
is likewise safe — it holds no session state and deliberately does not stop
anything on shutdown.

## Security notes worth reading once

**Anyone who can start a session has unsupervised shell on this box.** That is
what a session is, and it is why every way in is an allowlist: a fleet member
is an address on `FLEETWRIGHT_AUTH_ALLOW` or an invitation, and a device is a
credential the coordinator issued to one phone. There is deliberately no "open
to everyone" mode. (This paragraph used to say the same thing about
`FLEETWRIGHT_TELEGRAM_ALLOWED_USERS`, which is archived and read by nothing —
see [`telegram.md`](./telegram.md). The property outlived the surface.)

**The HTTP port is loopback by default and needs no token there** — reaching it
already implies shell access. Bind it wider and `FLEETWRIGHT_TOKEN` becomes
mandatory; the process refuses to start otherwise. To publish the web UI, keep
the bind on `127.0.0.1` and put a Cloudflare Tunnel in front, so the port never
listens on a routable interface.

**The sidecar holds its own token, and that is its whole privilege.** The hub
mints two: the operator's `api-token` opens the web UI and every command; the
sidecar's `sidecar-token` opens the routes the sidecar calls and, on
`POST /api/command`, only the command shapes the sidecar itself builds — not
bare `/login`, which signs the box in. `install.sh` copies the sidecar's into
`/etc/fleetwright-sidecar.env` as `FLEETWRIGHT_HUB_TOKEN`, because the sidecar
runs as its own account and cannot read the hub's files. The verb allowlist in
the sidecar is still what stands between a coordinator and that endpoint, which
is why the command line is assembled from literals and charset-checked values
and never received from the wire. See [`sidecar.md`](./sidecar.md) and
[`hardening.md`](./hardening.md).

**Two env files, two modes `0600`, on purpose.** `/etc/fleetwright.env` holds the
operator's token (when one is configured rather than generated) and everything
about how sessions run on this box; `/etc/fleetwright-sidecar.env` holds the
sidecar's token and which coordinator this box belongs to. Merging them would put the
fleet's configuration in the session manager's environment for no reason.

**The host key is in neither of them.** It lives in `/var/lib/fleetwright-sidecar`,
because an env file is a thing people copy to the next box and an identity is
the one thing that must not be copied.

**Containers do not fix credential scope.** Egress stays open — `claude` needs the API and the work needs npm and GitHub. A
contained agent can still push with whatever credential it holds. Containers
remove the "trashed the box" failure mode, not the "used its credentials badly"
one.

## What is genuinely not done

Not "undocumented" — not built, or built and never proven:

- **Verifying the rootless mapping.** The fleet deploys rootless; that an
  escape lands as an unprivileged user is asserted, not tested. Stated again
  under §3 above, because it is the one item here with a security consequence
  rather than a convenience one — `security.md` SEC-SESSION-5.
- **The apps at every stage.** Push delivery is confirmed and both beta tracks
  are live — this list said otherwise for a while after both stopped being
  true, which is exactly the four-documents failure
  [`app-parity.md`](./app-parity.md#what-is-actually-proven-about-the-apps)
  exists to end, so its table is now the only place those claims live. What
  genuinely has no row there yet: a cold-start wake, a locked screen, a
  notification acted on minutes late, and Android's Doze.
- **Wake-on-LAN.** §3's second meaning of "wake". A sleeping box cannot be a
  host, and nothing sends the packet.
- **Telegram anywhere.** The adapter is archived — see
  [`telegram.md`](./telegram.md). The webhook path §5 describes was never
  built, and the box-side adapter it would have fronted is gone.

`design.md` §§2–7 describes all of it; §10 records what has been validated on
hardware.
