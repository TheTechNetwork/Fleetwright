# CI, and the secrets it needs

The workflows in `.github/workflows/` — the directory is the authority on how
many. **Everything that runs on a pull request needs no secrets at all** — the
secret-dependent jobs skip themselves with a notice rather than failing, so a
fork or a fresh clone never shows a red main for something it was never given.

| workflow | on | secrets |
|---|---|---|
| `ci.yml` | every push and PR — **no paths filter**, see `ci-scope.md` | none |
| `ci.yml` — `root` | every push and PR — the root-gated tests, under `sudo`, on Node 24 and 26; see [below](#the-tests-only-root-can-run) | none |
| `ci.yml` — `gate` (`CI passed`) | every push, PR and merge-queue run | none |
| `ci.yml` — `checks` | the same, and `scripts/claude-dialog-check.mjs`: the Claude Code release the macOS hosts and the session image pin, read for the dialogs the fleet watches for; see [below](#the-pinned-claude-codes-dialogs) | none |
| `ci.yml` — `checks`, MCP tasks | the same: `scripts/claude-mcp-tasks-check.mjs`, the pinned Claude Code against the real `bin/fleetwright-mcp` and coordinator core, held to being told when an **MCP task** finishes; see [below](#the-pinned-claude-code-told-when-an-mcp-task-finishes) | none |
| `ci.yml` — `checks`, a checkpoint in a real container | the same: `test/checkpoint-container.test.js` under Docker, as `test/files-container.test.js` is. The half of a [checkpoint](./checkpoints.md) that reads a session's checkout, in a throwaway container over the workspace volume, built here from `debian:13-slim` with git, node and tini: the workspace read-only, no network, no capability, no token anywhere the container can read, and the system's own `git` whatever the session left on the image's `PATH`. The suite runs the same file under podman and never skips it in CI. That image has no entrypoint, so the session image's own is met in `sandbox.yml`, which runs this file again on it | none |
| `ci.yml` — `checks`, unlisted dialogs | the same; advisory, never red: dialogs of the pinned Claude Code that `DIALOGS` does not list, read by the decision model; see [below](#unlisted-dialogs-read-by-a-model) | `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_AI_TOKEN`; skips with a notice without them |
| `ios.yml` — `build` | PRs touching `apps/ios`, the parity table, `ios.yml` or the scripts its jobs run; a PR or push that changes only the parity table runs only the Swift classes that read it, on a plain iPhone ([below](#app-store-connect--testflight)) | **none** |
| `android.yml` — `debug` | PRs touching `apps/android` | none |
| `worker.yml` — `check` | PRs touching the bundle (`worker/`, `src/fleet/`, `src/core/`) | none |
| `worker.yml` — `container` | the same PRs, plus `scripts/container-smoke.sh` — builds `worker/Containerfile` under docker and drives it: pin, a real host enrolling, a restart, the state surviving it, a fresh machine joining with a join token through the installer’s own code | none |
| `worker.yml` — `lasting` | PRs touching a lasting machine's first boot: `install/` (the installer, `fleetwright-vm-join`, the package's own scripts, the units), the first-boot lines (`src/fleet/host/vm-image.js`, `xo-pools.js`), what spends a join token on the machine (`vm-join.js`, `identity.js`, `src/core/join.js`) and in the coordinator (`join-tokens.js`, `hosts.js`, `src/fleet/protocol/lasting.js`), `src/core/kvm.js`, `worker/Containerfile`, the package's builders, or `scripts/lasting-smoke.mjs`; a push to `main` that changed one of them; every merge-queue run. Builds the host package twice and runs `scripts/lasting-smoke.mjs`: the coordinator from `worker/Containerfile` in workerd, a join token minted by its own `lasting` verb (asked of a stand-in for the box that manages the hypervisor), and a Debian 13 under systemd with the package installed as a machine image installs it and the join script from before lasting machines. That machine's first boot is then run as cloud-init's last stage runs it, twice: told it may not update itself, it is refused on its console and never powered off; allowed, it takes the newer build from a directory standing in for the fleet's apt repository, runs the real `fleetwright-vm-join` and the real installer with nobody there, and the job fails unless the coordinator lists it as a lasting machine made on that cluster, the token is spent and on no disk, in no log and in no process's environment, the machine has its name, sandboxing is on with podman installed and the service user running a container of the session image it pulled, both services are up and come back after a restart, nothing is scheduled to power it off, the service user is in `kvm` and the machine's health says microVMs are available (the runner has `/dev/kvm`), and the same token spent again is refused and takes the machine out of the fleet. **Not shown:** a hypervisor making the clone, the join reaching the guest, cloud-init itself (and so the copy of the user-data it keeps under `/var/lib/cloud`, which on Xen Orchestra holds the token: `hypervisors.md`, "How a clone joins"), the cloud-init drive wiped or said as not, nested virtualization passed through, the fence, and the fleet's signed apt repository | none |
| `worker.yml` — `gate` (`Worker passed`) | every push, PR and merge-queue run | none |
| `sandbox.yml` — `smoke` | PRs and pushes touching `sandbox/` (and, on a PR, `scripts/opencode-safe-check.mjs`, `scripts/reverse-api-smoke.mjs`, `scripts/egress-smoke.mjs` and the hub code the egress probe measures: `src/core/egress*.js`, `src/config.js`, `src/core/sandbox-args.js`, `src/core/sandbox-userns.js`, `src/core/podman.js`, `src/core/accounts.js`, `src/core/sandbox-variant.js`; and `scripts/egress-allow-smoke.mjs` with the box code a site allowed from a phone crosses: `src/fleet/protocol/egress.js`, `src/fleet/protocol/intent-signature.js`, `src/fleet/host/sidecar.js`, `src/fleet/host/intent-keys.js`, `src/fleet/host/pinned-admins.js`, `src/fleet/host/watcher.js`, `src/fleet/push.js`; and a checkpoint's build, `src/core/checkpoint.js`, `src/core/checkpoint-build.js` and `test/checkpoint-container.test.js`), the weekly rebuild and a run by hand; after `image` and before anything is given a name, once on amd64 and once on arm64, each on its own runner (`ubuntu-26.04`, `ubuntu-26.04-arm`) and each doing all of what follows. **On a push, the weekly run and a run by hand it pulls, by digest, the four images `image` has just pushed and runs those**, so what gets a name is what was run; a PR pushes nothing, so there it builds its own, as it always did. It runs the session image, then the browser variant, where, with `--network none`, reverse-api-engineer starts, the `reverse-api` MCP server a session is given answers and reaches it, its skill is in place, and the Playwright MCP the CLI starts drives Chromium to a page on loopback and records that page's API call (no model is asked anything; the minimal image is seen to have none of it), then the engines variant, where `codex` and `opencode` each answer `--version` and the minimal image is seen to have neither. That image is then handed to rootless Podman, and the egress probe a box runs, `fleetwright doctor --egress`, runs on it first (`scripts/egress-smoke.mjs`): two throwaway people's internal networks and proxies made by the hub's own code, the proxy image built from the checkout as a box builds it, and a container of that image on each, checking that a site off the list is refused, one Claude needs is reached, plain HTTP is refused to a site not listed for it, nothing routes around the proxy over IPv4 or IPv6 or resolves around it, the session holds no network capability and the proxy none at all, the session's root is not the runner's account, and neither person reaches the other. It prints every line, how the networks looked included, and fails the job on any `FAIL`. One line is a warning: a session's link-local IPv6 address, over which the other end of its network was not tried ([egress.md](./egress.md), "What is measured"). Plain HTTP forwarded was the other until Round 2's proxy, and is now a `FAIL`. Then a site allowed from a phone, asked of the box (`scripts/egress-allow-smoke.mjs`, with tmux installed if the runner lacks it, and the hub's runtime packages as a box installs them): the real sidecar, its own signature check pinning a minter key made for the run from the fleet's address and taking a key list only signed by it, the hub's own HTTP route, session manager and record of refusals, two people's proxies, and a container on each person's network on the session line's own arguments with a tmux pane of its name. A signed `egressallow` for `me` is reached by the running session within seconds through the same proxy (same container id, a reload line in its log), with a TLS session it holds open elsewhere still answering; delegated (a real grant for another verb, and one naming `egressallow`), unsigned on a box that takes unsigned work, and on boxes that cannot check a signature, refused with the records, the lists and the proxy unchanged; for everybody, taken from anybody signed with nobody pinned and from the pinned admin alone once one is; Stop allowing closes the tunnel held open to the site; a refused site is said once in an hour and again after it, with the one in between counted (node's mock of `Date` around the hub's three reads, the hour being `Date.now()`), and the coordinator's push names it only sealed to a phone with a push key; and four names it resolves for its own containers to loopback, link-local, podman's network and the other person's session, allowed, are each still refused with that word. It fails the job on any `FAIL`, and removes its networks, proxies, containers and files. Then a checkpoint is built in the minimal image itself, under Docker (`test/checkpoint-container.test.js` with `FLEETWRIGHT_CHECKPOINT_IMAGE`), past the image's entrypoint as a box runs it: the run in `ci.yml` uses an image with no entrypoint, and passed while the session image's stopped every checkpoint on every contained box. Then, with `--network none`: the runner's own `--signin` and `--signout` are run against both real engines as a box runs them, each held to the one line it must print and to exit 0, and Codex's own sandbox is asked to run one command under the policy a session that asks first gives it (`codex sandbox`, no model involved), in both user namespaces a box may be set to. And the real OpenCode is asked what its `build` agent resolves for `bash` and `edit` in a session that asks first, with the settings and the variable taken from the runner in the image, in a workspace holding each of three files that turned the asking off under the settings alone; the job fails unless every answer is ask (`scripts/opencode-safe-check.mjs`). Last, the browser and engines variant, with `--network none`: `codex` and `opencode` answer `--version`, Chromium and the reverse API tools are there, and Chromium started by name through the entrypoint renders a page. The sign-in, Codex's sandbox and OpenCode's answers are not asked of it again: it installs its engines with the engines variant's steps, at the same pins. No provider is asked anything and nobody is signed in. **Not asked of either engine:** a turn, which needs a provider; `opencode acp` and a Codex thread, which nothing here starts. Its summary says what is inside each image it ran: the Debian point release, the versions of Chromium, `gh` and Node.js, and how many packages their repositories serve a newer version of | none — `GITHUB_TOKEN` with `packages: read`, for the pull by digest |
| `machine-image.yml` — `smoke`, twice | PRs and pushes touching what the image is built from (`sandbox/machine/`, `bin/`, `src/`, `package.json`, `package-lock.json`, `openapi.json`, `tools/build-host-package.mjs`, `tools/rollout.mjs`), `scripts/machine-smoke.mjs` or itself: builds the fleet's machine image with rootless Podman through the hub's own code, once from a checkout and once from a packaged release unpacked as a box has one, starts one with a ticket and a fleet that does not exist, starts a session in it with a plain program where Claude Code would be and asks the hub inside whether it heard that session's SessionStart hook, extends the machine and ends it, then stops another under the hub and reads how its log ended. The three limits a box gives a machine (memory, processors, processes) are applied where the runner's user can be handed its own cgroup controllers, read back out of the machine's cgroup, and the hub inside is asked how many sessions it would take; **where Podman will not set them the run goes on without, and says so as a warning and in the job's summary**, so a green run shows the limits only when its summary says they were applied | none, and nothing is published: a box builds this image itself |
| `image-size.yml` | every PR, measuring only the images its diff goes into (`scripts/image-size.mjs`, `imagesTouched`): builds each at the merge base and at the head, for linux/amd64, and writes what changed to one comment on the pull request, edited on every later push. The number is the image's file system unpacked (a tar of the built image), not the compressed download; a side that did not build is "cannot tell", never a size. Nothing is pushed or run, and it gates nothing. The machine image is measured when its Containerfile, entrypoint, `bin/`, the packager or the dependencies change, not for every source edit | none |
| `worker.yml` — `deploy` | push to `main` | Cloudflare |
| `android.yml` — `release` | published release | Android keystore |
| `ios.yml` — `testflight` | a push to `main` that changes the app since the last run that passed (`changes`, below), a published release, or by hand | App Store Connect |
| `ios.yml` — `release-app-store` | **full** release (not a prerelease) | App Store Connect |
| `ios-profile.yml` | manual (`workflow_dispatch`) | App Store Connect API key (`ASC_*`) |
| `codeql.yml` | every push and PR, plus weekly; Swift, the one on a macOS runner, never on a PR and on a push only when `apps/ios` or the workflow changed since the last commit on `main` it passed on ([below](#macos-runners-are-the-scarce-kind)) | none |
| `trivy.yml` — `repository` | every PR, merge-queue run and push to `main`, and daily against `main`: Trivy over the three npm lockfiles, the four Containerfiles and every file for a secret. On a PR it scans the commit the PR is merged onto and the merge, and **fails only for a critical or high finding with a fix that the PR brings**; see [below](#trivy-beside-renovate) | none |
| `trivy.yml` — `image` | PRs, for the images their files go into (`scripts/trivy.mjs`, `targetsTouched`), built from the tree; daily, all four, the session image as published on GHCR. Reports what is installed in each and fails for no finding | none |
| `trivy.yml` — `report` | after the two above, except on a fork's PR and in a merge queue: uploads each scan to code scanning under its own category (`trivy-repository`, `trivy-session`, …) | none — `GITHUB_TOKEN` with `security-events: write`, in a job that never has Trivy |
| `trivy.yml` — `gate` (`Trivy passed`) | every run | none |
| `sandbox.yml` — `image` | pushes touching `sandbox/`, every Monday at 03:47 UTC, and by hand; a PR that touches what `smoke` watches builds the same and pushes nothing | none — `GITHUB_TOKEN` with `packages: write`. Builds the session image's four variants (minimal, with a browser, with Codex and OpenCode, with both), each architecture on its own runner, amd64 on `ubuntu-26.04` and arm64 natively on `ubuntu-26.04-arm` (it was emulated under QEMU, which killed Node one run in forty), and pushes each to GHCR **untagged, by digest**, where no box pulls it. A push builds from the layer cache, so only what the commit changed is rebuilt; the weekly run and a run by hand build with no cache and the base image pulled, and leave the cache holding the new layers ([below](#the-weekly-rebuild-of-the-session-image)) |
| `sandbox.yml` — `publish` | the same runs, a PR excepted, once `smoke` has passed on both architectures | none — `GITHUB_TOKEN` with `packages: write`, giving the digests `smoke` pulled and ran their names: `latest`, `web`, `engines` and `web-engines`, each on an index of both halves, so neither architecture is published without the other and nothing is published that was not run. It is handed the digests by `smoke`, not by `image`. Its summary lists each name with its digest and what is inside it |
| `edge-image.yml` | PRs and pushes touching `scripts/edge-image/`, `scripts/opnsense-room.mjs` or itself; manual, with a release to build | none — `GITHUB_TOKEN` with `contents: write` publishing the edge router image as a release, which the host downloads (`EDGE_IMAGE`) and Renovate moves the pin to; `id-token`/`attestations: write` for its provenance; a PR only uploads an artifact. See [`scripts/edge-image/README.md`](../scripts/edge-image/README.md) |
| `host-release.yml` — `package` | PRs and pushes to main touching what a host runs (`bin/`, `src/`, `install/`, `sandbox/`, the builders) | none — builds the tarball twice and compares, runs every entry point the way the unit does |
| `host-release.yml` — `attach` | published release | none — `GITHUB_TOKEN` with `contents: write`, attaching the host tarball and manifest |
| `host-release.yml` — `deb` | every run the host package builds, pull requests included | none — builds amd64 and arm64 debs twice and compares, installs one on `debian:13`, starts the bundled node and the commands, joins nowhere, purges |
| `host-release.yml` — `attach-deb` | published release | none — `GITHUB_TOKEN` with `contents: write`, attaching the debs |
| `apt-repo.yml` | a release's or a merge to main's build finishing, a push to main touching `apt/`, or manual | `APT_SIGNING_KEY`, Cloudflare — skips with a notice without either. See [apt](#apt--a-signed-repository-on-a-worker) |
| `tail.yml` | manual | Cloudflare |
| `ephemeral-mac.yml` | manual | `FLEETWRIGHT_RUNNER_TOKEN` — see [`ephemeral-hosts.md`](./ephemeral-hosts.md) |
| `mac-host.yml` | PRs and pushes touching `install/`, `bin/`, the files the installer's macOS path leans on, or what the phone's path runs there (the updater, its root half, the watchdog's record, `platform.js`, the hub's commands and API, the packager); manual | none — installs a checkout for real on a macOS runner: both launchd daemons up, the hub answering, the key's owner and mode, `/logs` on the plists' files, `--upgrade`, `uninstall.sh`. A second job, `phone-path`, installs Node's own package for root, then a release with the phone's line, updates it from the app and watches the watchdog put a bad one back; see [below](#the-macos-hosts-phone-path). A change to files no Mac reads, or whose every changed line in the rest is a comment or blank, runs no Mac ([below](#a-change-no-mac-would-run-asks-for-no-mac)) |
| `renovate-config.yml` | PRs touching `renovate.json` | none |
| `label.yml` | every PR, on open and every push (`pull_request_target`, no checkout) | none — `GITHUB_TOKEN` with `pull-requests: write`, applying `platform/*` and `area/*` from `.github/labeler.yml`; `test/labeler.test.js` keeps the rules covering every tracked file |

## The merge gate

Two named checks, and they are the only two worth requiring:

| check | what it means |
|---|---|
| **`CI passed`** | `ci.yml`'s `test` matrix, `checks` job and `root` matrix all passed, or were legitimately skipped |
| **`Worker passed`** | `worker.yml`'s `check`, `container` and `lasting` jobs passed, or the change was in neither the Worker's bundle nor a lasting machine's first boot |

**They exist so that a required check can have a stable name.** Requiring
`test (node 24)` directly works right up until the matrix moves — it has
already been 18 and 20 — and on the day it becomes `26`, every protection rule
naming the old leg waits forever for a check that will never report again. It
does not fail; it hangs, and it looks like slow CI rather than a broken gate.
These two names do not move.

Both are `if: always()` over their dependencies, and **skipped counts as
passed**. That is the half that makes a filtered job safe to require: a change
outside the Worker's bundle skips `check` and the gate still answers. A failed
or **cancelled** job does not pass — `success()` alone gets the cancellation
case wrong, and a cancelled run is not a run that said yes.

### Turning it on

The workflows are ready either way; these are repository settings, and nothing
in the repository can set them.

**Settings → Rules → Rulesets**, on `main`:

- *Require status checks to pass* → add **`CI passed`** and **`Worker passed`**.
- *Require branches to be up to date before merging* — or, better, the merge
  queue below, which does the same thing without a push-and-wait loop.
- *Require a pull request before merging.*

**Settings → General → Pull Requests → Allow merge queue**, then in the same
ruleset *Require merge queue*. `ci.yml` and `worker.yml` already listen for
`merge_group`; a queue run builds main *plus everything ahead of this pull
request* and tests that, which is the only thing that answers "does merging
this break main" rather than "did this break the main it branched from".

**That distinction is not theoretical here.** `CONTRIBUTING.md` describes
stacked rounds merged bottom-up: `#N+1` is based on `#N`, so the moment `#N`
merges, `#N+1`'s green tick describes a base that no longer exists. That is the
exact shape a merge queue is for.

**Do not require the app builds.** `ios.yml` filters at the trigger, so on a
change outside `apps/ios` it reports *nothing* rather than *skipped* — a
required check would wait on it forever. Making them requireable means the same
`changes`-job treatment `worker.yml` got, with the trigger filter gone and a
gate job; `ios.yml` has a `changes` job now, but it only narrows what a run
does and the filter stays. Until then they report on the pull request and a
human reads them.

## The tests only root can run

Twenty-four tests skip unless they run as root — root's doctor, root's git and
its hooks, the installer acting as the service user, the sidecar's store and
account — and every other Linux job runs as `runner`, so until `root` existed
they reported skipped on every run and nobody saw them. `root` runs the six
files that hold them (`bootstrap`, `doctor`, `grants`, `install-root-sources`,
`sidecar-store`, `sidecar-user`) under the runner's passwordless sudo, in about
ten seconds, as `sudo env "PATH=$PATH" node --test …`: plain `sudo` resets PATH
to its `secure_path`, which does not have setup-node's `node`. It **fails on
any skip** and names the test, because a root job that skipped what needs root
would be green having tested nothing. Its first run on Node 26 found root's
doctor passing the service user's env file to root's own children, which is
why it runs on both Nodes. A new root-only test in a seventh file must be added
to that list, or it stays unrun.

## The macOS host's phone path

`mac-host.yml`'s first job installs a checkout. A Mac is installed another
way: the line Add a machine shows, which fetches a release, checks it and
runs the installer inside it, with the packaged layout, the update helper and
the watchdog that only a release has. **`phone-path` is that way**, on a
`macos-26` runner, with no secrets and nothing published. That is macOS 26,
and the checkout install is on `xcode-27`, which is macOS 27, so a run
proves the installer on both ([why](#macos-runners-are-the-scarce-kind)).

What it proves, in order:

- **Node's own package, first.** On the Mac as GitHub hands it over, with
  `/usr/local` given to root and no node in it, `offer_node_pkg` from
  `install.sh` is answered yes with nothing stubbed: the package is fetched
  from nodejs.org, held to the pinned digest and to the signer `pkgutil`
  names, and installed by Apple's installer. This had a job, and a Mac, of
  its own until December 2026 ([why it has not
  now](#macos-runners-are-the-scarce-kind)). Its step is allowed to fail
  without stopping the job, so the steps below run and report either way,
  and the job's last step fails it for the package by name. The steps below
  then put setup-node's node at `/usr/local/bin/node`, over the package's,
  so they run on the same binary whether the package arrived or not.
- **Install.** Three releases built as `host-release.yml` builds them are
  served on loopback, the third patched so its hub exits as it starts. The
  bootstrap installs the first with a pin under `/bin/bash` 3.2, the bash a
  fresh Mac has, and the job fails on the release not being checked, on any
  shell error in the output, or on `current` pointing anywhere else.
- **What root laid down.** All three LaunchDaemons loaded, each plist
  root's and 0644; the hub's `AbandonProcessGroup` and
  `FLEETWRIGHT_SUPERVISOR=launchd`; the update helper and the watchdog root's
  and 0755; the sudoers file holding Linux's line and the line that pins
  root's environment for the helper; root's release address in
  `/Library/Fleetwright`; and the log rotation file read by `newsyslog`.
- **What the box says.** `/api/state` carries exactly the contract's
  `platform` block for a Mac (`darwin`, `launchd`, restarts itself, puts a
  bad update back, no sandbox, no system upgrades, no reboot) and `platform`
  as the reason it is not contained.
- **An update from the app.** `/update --restart` through the hub's own API
  moves `current`, both daemons come back with new processes, the reply says
  the watchdog would put the old release back, and a session the hub started
  is still running in the same process. Before it starts that session the
  job waits up to about five minutes for the box's load gate to take it,
  because a freshly booted macOS runner is briefly very busy (a load of 71 on
  3 cores was seen); if it is still that busy, the job raises
  `FLEETWRIGHT_MAX_LOAD_PER_CORE` for its own box for that run only and says
  so with a notice. The product's default is unchanged. The root half the
  hub started then writes its last line to `/var/log/fleetwright-migrate.log` with exit 0,
  which is the check that `AbandonProcessGroup` works: without it launchd
  would end the helper when the installer restarts the hub.
- **The root half on its own.** `sudo -n` the helper, as the service user
  asks for it, sees a Mac already on releases, runs the release's installer
  with `--repair`, and the hub comes back.
- **The watchdog.** With a one-minute window, an update to the release that
  cannot start is put back on its own within minutes.

What only a real Mac can prove:

- **Joining a fleet.** There is no stand-in coordinator to dial, so the pin is
  spent and refused, and the box is proved up to the fleet's door. For the
  same reason the coordinator's half of an update's health never arrives, so
  the job closes the good update's trial by hand before the watchdog would
  revert it; a box that reaches its coordinator closes it itself.
- **A reboot, sleep and FileVault.** A runner cannot take a reboot, and is
  never asleep or locked.
- **The sudoers rule mattering.** The runner's account already has every
  `sudo`. It also owns `/usr/local`, so the job gives that to root and puts a
  root-owned node at `/usr/local/bin/node`, as the installer from nodejs.org
  does on an Apple silicon Mac; without it the root half refuses, which is
  right and not what this job watches.

## A change no Mac would run asks for no Mac

`mac-host.yml`'s paths say when it runs; its first job, `changes`, says
whether the Macs do. A macOS runner is the scarce kind, and two changes are
why this job exists. #1952 changed one `# renovate:` comment line in
`install.sh` and waited hours to be given a Mac to prove an installer that
could not have behaved differently. #2190 changed
`install/fleetwright-vm-join`, a script a Linux machine runs at its first
boot, and was never given any of the three Macs it asked for: GitHub gave up
on the first attempt 20 to 22 minutes in, on the automatic re-run after 15,
and on two of the three again when the jobs were re-run by hand.

So `changes` asks two things of what changed in the workflow's paths, and
when nothing is left after both, `install`, `phone-path` and the Linux job
that builds `phone-path`'s releases are skipped, the run is green, and its
summary names the files and says why for each, with a notice on the run.

**First, files no Mac reads are left out.** `scripts/mac-reads.json` has a
row for every file under `install/`: whether a Mac reads it, and the reason,
traced through what a Mac runs (`install.sh`, `bootstrap.sh`,
`uninstall.sh`, the update helper, the watchdog, and the two files the hub
and the sidecar open at run time). The rows that say no Mac does:

| what | why no Mac reads it |
|---|---|
| `*.service`, `*.timer` | `install_unit` takes the `.plist` on a Mac; the upgrade units are laid by `install_upgrade_units`, whose first line returns on a Mac |
| `fleetwright-apt-channel`, `fleetwright-upgrade-held`, `fleetwright-reclaim`, `fleetwright-vm-join` | copied only where `"$PLATFORM" != macos`, or from `install_upgrade_units` |
| `fleetwright-sidecar-launch.mjs` | the entry of the sidecar's root-owned store, which `refresh_sidecar_store` makes on Linux alone |
| `deb/*` | the Debian package's own files, read by `tools/build-host-deb.mjs` and `dpkg` |
| `fleetwright-pve-setup`, `fleetwright-pve-edge*.xml`, `pve-edge/` | run or downloaded on a Proxmox node, which is Debian |

Two files that only Linux *runs* are still a Mac's, because a Mac opens
them: `prereq.sh`, which `install.sh` reads into a variable as it starts on
every platform, and `fleetwright-net`, which the sidecar that makes a pool's
machine reads before sending it there. Their rows say so.

The default is a Mac's. A file with no row runs the Macs, and
`test/mac-host-changes.test.js` fails until it has one, so a new file is
classified by whoever adds it and cannot be skipped by nobody having looked.
The table is read twice, as the change has it and as its base had it, and a
file is left out only when both say no Mac reads it: a change that moves a
file to "no Mac reads it" and edits that file still runs the Macs for it,
and so does a file added together with its row. Nothing outside `install/`
can have a row. What the table cannot know is that a later change made a Mac
start reading one of these files; that change touches `install.sh` or
another file a Mac runs, so it runs the Macs itself, and the row is its
author's to move.

**Then, in what is left, only comments may have changed.** What counts is
`scripts/comment-only.mjs`'s to decide, and its header says how: each file is read the way its language reads it, line by line with the
state carried between lines, and its code lines (every line that is not
blank or wholly comment) are compared before against after.

| file | a comment | still code |
|---|---|---|
| shell: `*.sh`, or a `sh`/`bash` shebang | a line starting with `#` | line one's `#!`; a line in a heredoc's body, a string that spans lines, or after a line ending in `\` |
| JavaScript: `*.js`, `*.mjs`, or a `node` shebang | a line that is only `//` or `/* */` comment | a line inside a template literal; code with a comment after it on the same line |
| this workflow | a `#` line, and a `#` line in a `run:` script by the shell rule | any other block scalar (`if: >-`); any line with `${{` in it, which GitHub evaluates even in a comment |

Anything else runs the Macs: a file a Mac reads that was added, deleted or
moved, a mode change, a binary, any other file type (a plist, an
`.env.example`), a file the reader cannot follow to its end, a table that
cannot be read, a manual run, or `changes` failing, whose empty answer is
not "false". A pull request is compared with
its merge base; a push with the last commit on `main` this workflow passed
on, as `ios.yml`'s `changes` is, so a code change whose run was dropped as
pending is not lost behind a comment-only push after it. To run the Macs for
a change `changes` skipped, run the workflow by hand.

`test/mac-host-changes.test.js` runs the step as written against a
throwaway repository holding the real workflow, installer, table and both
readers, #2190's seven files among its cases, and evaluates every job's
`if:`. Neither reader nor the table is in the workflow's paths: they run on
Linux, a Mac proves nothing about them, and that test runs in `ci.yml`.

Nothing waits on a skipped Mac job. A job skipped by its `if:` reports
*skipped*, which a required check counts as passed; and the Mac jobs are not
required in any case, nor could they be, since this workflow filters at its
trigger and reports nothing at all for a change outside its paths ([the
merge gate](#the-merge-gate) says why that rules a check out). As of 19
December 2026 `main` has no ruleset and no branch protection, so the two
checks that section names are not required yet either.

## macOS runners are the scarce kind

Every macOS job in this repository draws on the same few runners: GitHub runs
at most five macOS jobs at once for an account on Free, Pro or Team (fifty on
Enterprise), standard and larger runners together
([limits](https://docs.github.com/en/actions/reference/limits)), and the
pool behind them is GitHub's to size. Four workflows ask for one:
`mac-host.yml` (two jobs, `install` on `xcode-27` and `phone-path` on
`macos-26`; three, all on `macos-26`, until December 2026), `ios.yml` (`build`, `testflight` and the release jobs, `xcode-27`),
`codeql.yml`'s Swift analysis (`macos-26`, which it has to stay on: the
comment on that job says why) and `ephemeral-mac.yml` (`macos-26`, by hand).

A job that waits for one shows no runner and no steps. Two things end that
wait, and the job's annotations say which:

| annotation | whose | what to do |
|---|---|---|
| *Canceling since a higher priority waiting request for … exists* | ours: the workflow's `concurrency` group dropped a pull request's run for the newer push to the same branch | nothing; the newer run is the one that answers |
| *The job was not acquired by Runner of type hosted even after multiple attempts*, beside the notice *Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times* | GitHub's: it ran out of Macs and gave up, 15 to 41 minutes in. `timeout-minutes` is not it; that counts from when a runner takes the job | `macos-rerun.yml` re-runs the failed jobs, twice at most, below; past that, re-run them by hand. On `main`, `ios.yml`'s, `mac-host.yml`'s and `codeql.yml`'s `changes` compare with the last commit that *passed*, so the next push runs what this one did not |

On 2026-12-14 both happened at scale. Of 248 macOS jobs asked for, 44 were
not acquired, every one between 13:00 and 22:00 UTC, on `main` as often as
on pull requests; the ones that ran had waited a median of 8 minutes and up to
53. On the days before, the same queue drained, at five running. The capacity
is not ours to fix without paying for it. What we ask for is: the largest
single use was `codeql.yml`'s Swift analysis, thirty minutes on a Mac for
every push to `main`, 61 that day, 49 of which changed nothing under
`apps/ios`, and it now runs only when something there, or the workflow,
changed since the last commit it passed on. The weekly run and a manual run
analyse it regardless, and a Swift change is still analysed on `main` before
the run that contains it can pass; `codeql.yml`'s comment on `changes` says
why that leaves the alert baseline whole. `test/codeql-changes.test.js` runs
that step as written against a throwaway repository.

### The week of 13 to 19 December 2026

A week of `mac-host.yml`'s and `ios.yml`'s jobs, each read from the API with
its annotations, says the same and says where it hurts. 452 Mac jobs either
ran or were given up on by GitHub:

| image | ran | given up on | |
|---|---|---|---|
| `macos-26` | 262 | 49 | 16% |
| `xcode-27` | 131 | 10 | 7% |

All but one of the 59 fell on 14 and 15 December between 10:00 and 22:00
UTC, 49 of them from 15:00 on, and GitHub's status page lists no incident
for either day. In those hours on those two days:

| image | ran | given up on | |
|---|---|---|---|
| `macos-26` | 89 | 46 | 34% |
| `xcode-27` | 32 | 8 | 20% |

So `xcode-27` was dropped less often and was not spared, on a small sample.
What a run asks for at once mattered more. In those same hours a run of
`macOS host`, which asked for up to three Macs at a time, lost at least one
job in 32 of 60 attempts (53%); a run of `iOS`, which asks for one at a
time, in 8 of 34 (24%). The Macs were not waiting behind our own jobs: while
#2190's three waited, this repository was running one to three of the five
Mac jobs the account may run, and for the last eight minutes none. (What the
organization's other repositories were running cannot be seen from here.)

What changed because of it, all in `mac-host.yml` and the two scripts beside
it:

- **A change no Mac would run asks for none**
  ([above](#a-change-no-mac-would-run-asks-for-no-mac)). #2190 would have
  asked for no Mac at all.
- **Two Macs, not three.** Node's package had a Mac to itself for a median
  of 29 seconds of work. It is now the first part of `phone-path`, on a Mac
  nothing has touched, which is what it needs; what it leaves is the
  `/usr/local` of root's that the rest of that job needs
  ([above](#the-macos-hosts-phone-path)).
- **Not one.** `install` (a median of 87 seconds) and `phone-path` (438)
  stay on a Mac each, because each is a claim about a Mac that has never had
  Fleetwright on it. Both install the same two LaunchDaemons on the same
  port, and `uninstall.sh` leaves tmux, node, Claude Code and the daemons'
  log files behind: the second to run would find tmux already installed and
  never take the installer's Homebrew branch, and would find the log files
  launchd needs already made and owned, which is the very thing that kept
  both daemons from starting on the first macOS runner. A failure in the
  first would leave the second either unrun or on a half installed box.
- **One job on each image, because the two images are two systems.** The
  name `xcode-27` says Xcode, and the image is also a newer macOS: in
  December 2026 it was macOS 27.0.1 where `macos-26` was macOS 26.7.3. The
  rest these jobs lean on is the same on both: `/bin/bash` 3.2.57 and no
  other bash, Homebrew in `/opt/homebrew` with its own node, no tmux, a
  `/usr/local/bin` the runner's account owns, three cores and 7 GB. Both
  jobs pass on both, and the installer printed the same lines on the two
  images, bar the version of tmux Homebrew had that day and the host's
  name; so did every step of the phone's path. So `phone-path`, the way a
  Mac is really installed, is on `macos-26`, and `install` is on
  `xcode-27`, and every run that needs Macs proves the installer on macOS
  26 and on macOS 27 for the same two Macs.

  For one commit both were on `xcode-27`, because GitHub ran out of those
  less often, and nothing in CI installed on macOS 26. What one of each
  costs is one Mac asked of each pool in every run. From the rates above
  for the bad hours (34% of `macos-26` jobs given up on, 20% of
  `xcode-27`), and if one job's luck said nothing about the other's, a run
  would lose at least one Mac about 47% of the time with one of each, 36%
  with both on `xcode-27` and 56% with both on `macos-26`; what was
  measured for runs that asked `macos-26` for two or three was 53%. Over
  the whole week the same sum gives 22%, 14% and 29%. So covering both
  systems costs about ten points of dropped runs when Macs are short, and
  the automatic re-runs below are what answers those.

  Each Mac job says which macOS it is for (`MACOS` in its `env`), prints
  what its runner is as its first step of its own (`sw_vers`, the two
  bashes, Homebrew, the owner of `/usr/local`, cores and memory), and
  warns, without failing, when the two differ: a name is GitHub's to move.
  `test/mac-host-changes.test.js` fails when two Mac jobs share an image or
  a system.
- **A second automatic re-run**, below.

What still needs a person: a run that is dropped three times; a job that got
its Mac and failed on it, whatever happened to its siblings; and the capacity
itself, which is GitHub's, and which only a larger runner or a Mac of our
own would change. Both cost money, and neither is asked for here.

### Two automatic re-runs, and no third

`macos-rerun.yml` runs when an attempt of a run of `macOS host`, `iOS` or
`CodeQL` completes, and calls `rerun-failed-jobs` on it, once for that
attempt, when all of these hold (`scripts/macos-rerun.mjs` is the decision,
and its header the reasons):

- it is the run's **first or second attempt**. A third attempt that also
  found no Mac is left for a person, so this never loops: the count is the
  run's own count of its attempts, and a re-run somebody asked for by hand
  counts against it like any other. It was the first attempt alone until
  the week above, in which a re-run straight after a drop got its Macs 15
  times and was dropped again 6 times; four of those were then re-run a
  third time by hand, and two of the four got every Mac they asked for
  (both were `iOS`, asking for one), a third got one of its three. A second
  re-run costs a wait and nothing else: a dropped job never started, and
  one that is not dropped is the job that had to run anyway;
- at least one job ended **`cancelled` without ever getting a runner**: no
  runner id, no runner name, no step started. That is the job the table's
  second row describes;
- **every other job that did not pass is one of those too**. The endpoint
  re-runs every failed job in the run, so a job that started and failed,
  timed out, or was cancelled while running would go with them, and whether
  that one deserves another go is a person's call;
- the run is **still the latest for its head**: its commit is still the tip
  of its branch, or of the open pull request that branch heads, and no newer
  run of the same workflow exists on the branch.

The last is there because of a trap this section's table already contains.
Every macOS workflow puts a pull request's runs in one `concurrency` group
with `cancel-in-progress`, so a re-run of an older commit's run joins the
group and cancels the newer commit's run, which is the one that answers. On
2026-12-14 a hand re-run did exactly that to #2046. A job dropped for the
newer push (the table's first row) also has no runner and no steps, so the
commit and the run list are what tell it apart from one GitHub gave up on,
and both are asked: a push moves the tip before its run exists, and a second
run of one commit adds a run without moving the tip. A read GitHub does not
answer is no re-run, and the job goes red so it is looked at.

Each of the last three is asked again for the second re-run, of the second
attempt's own jobs and of the head as it is by then, which may be half an
hour after the first: a job that got its Mac in the re-run and failed on it
ends the re-running, and so does a push that arrived while it waited.

Every completed attempt gets one line in that job's log saying why it was or
was not re-run. `ephemeral-mac.yml` is left out: it is a host somebody asked for
by hand, and a re-run half an hour later would start a paid Mac nobody is
waiting for. `test/macos-rerun.test.js` runs the decision against a stand-in
GitHub API, #2046's case among them, and fails when a workflow with a macOS
job is not in the list.

### Renovate rebases only on a conflict

`renovate.json` has `"rebaseWhen": "conflicted"`. It was
`behind-base-branch`, so every merge to `main` rebased every open update
pull request and ran its CI again: with ten update PRs open, one merge
rebuilt all ten, and every one of them that touches the host or the iOS app
asked the same five Macs for its macOS jobs again. A pull request that is only behind `main` is
still tested against it, as `main` was when its run started; the cost is
that its green can be a few merges old when it lands, and `main`'s own run
after the merge is what catches two changes that only break together.

## The Worker's deploy filter

`worker.yml` only deploys when something in the Worker's bundle changed, and
that bundle is wider than `worker/`: it pulls `CoordinatorCore`, the push
senders and the OIDC verifier out of `src/fleet`, `text.js` and `names.js` out
of `src/core`, and six files out of `src/mcp`.

The list is checked rather than remembered. `scripts/check-worker-filter.mjs`
(inside `verify.sh`, the `deploy` line) bundles the Worker with esbuild's
`--metafile` and fails when `on.push.paths` does not name a file that is
actually in it:

```
deploy     ... 96 bundled files, all named, all copied into the container's build
```

It exists because the hand-maintained version was wrong twice, and the second
time cost a deploy — see `docs/ci-scope.md`. When it fails it prints the
uncovered files and the exact `- 'dir/**'` lines to add.

The same graph is bundled a third time, inside `worker/Containerfile`, from
only what its build stage copies, and that list fell out of step the same
way: `src/mcp` began importing `sandbox/mcp-wire.mjs`, the filter was told,
the Containerfile was not, and the coordinator image stopped building with
`Could not resolve "../../sandbox/mcp-wire.mjs"` (#2223). So the same check
reads the build stage's `COPY` lines and fails a bundled file none of them
copies, naming the `COPY` to add. It copies that one file of `sandbox/`, not
the directory, which is the session image's. Where a `COPY` lands follows the
`WORKDIR` in force at its line, as the builder resolves it, and the bundle has
to be made in the repository's `worker/`: #2221 moved the esbuild step into
`WORKDIR /src/worker`, and a check that knew only `WORKDIR /src` failed every
deploy on a layout that builds.

## The pinned Claude Code, sent a message

`send` (protocol 34) types a person's words into a session's terminal, and
everything the hub assumes about that terminal is a fact about one release
of Claude Code. `scripts/claude-send-check.mjs` holds those facts to the
release this repository pins, in the `checks` job, straight after the dialog
check below and built the same way: the real binary in tmux, a stub model on
loopback, a network namespace of its own, nothing to bill.

It drives the hub's own queue and screen reader (`src/core/messages.js`,
`src/core/prompt-state.js`), not a copy, and then asks the stub what the
model was actually sent. It fails when:

- a resting prompt, a working one, a permission dialog or the trust dialog is
  read as something it is not, in either permission mode;
- one line, forty lines or 8,000 bytes do not reach the model byte for byte,
  or arrive as a paste;
- a leading `/` or `!` or a trailing backslash stops doing what the hub's
  refusal says it does, which would make the refusal wrong;
- a key reaches a permission dialog, or a message that waited behind one is
  not typed once it is answered;
- Esc is pressed at a resting prompt or at a dialog, or an interrupt
  mid-turn does not leave the new message under the one the CLI put back;
- with hooks, a delivery is not confirmed by the session's own
  `UserPromptSubmit`.

So a Renovate bump of Claude Code that changes any of it is red on its own
pull request. Run it locally with `node scripts/claude-send-check.mjs`, or
against another build with `CLAUDE_BIN=/path/to/claude`. The suite's own
tests of typing (`test/send-pane.test.js`) use a stand-in that draws Claude
Code's prompt; this is what holds the stand-in to the real thing.

## The pinned Claude Code, told when an MCP task finishes

An agent that hands the fleet a message which has to wait, or starts a session
on a job, is told when it is done by an **MCP task**
([mcp.md](./mcp.md), "MCP tasks"), and whether that reaches the model is a fact
about one release of Claude Code. `scripts/claude-mcp-tasks-check.mjs` holds the
release this repository pins to it, in the `checks` job after the send check,
built the same way: the real binary, in tmux for a terminal and with `-p` for
the other kind, a stub model on loopback, a network namespace of its own,
nothing to bill. About seventy seconds once the binary is on disk, most of it
the CLI's own poll interval.

Behind the CLI is the real `bin/fleetwright-mcp` and the real coordinator core
with its `/api/mcp/tasks` routes, on loopback, and one stand-in box that says a
few seconds later that the message was typed or the session came back to its
prompt. It fails when:

- under `-p`, the CLI does not open with `server/discover`, or the call is not
  answered as it always was: `-p` declares no MCP tasks, and must get no handle
  and send no `tasks/get`;
- in a terminal, a `fleet_send` that has to wait is not answered with a handle,
  the CLI does not poll, or the model is not sent a turn of its own, with nobody
  typing, holding the fleet's sentence; or that turn carries the message's
  words;
- the same for a `fleet_start` with a task, once the box says the session is
  back at its prompt;
- a `notifications/message`, which the 2026-07-28 revision forbids unasked,
  appears anywhere on the wire.

It prints what the model was sent. Run it locally with
`node scripts/claude-mcp-tasks-check.mjs`, or against another build with
`CLAUDE_BIN=/path/to/claude`; 2.1.346 and 2.1.353 both pass it. The unit tests of
MCP tasks (`test/mcp-tasks.test.js`, `test/mcp-wire-conformance.test.js`) speak
the protocol themselves; this is what holds them to the client people use.

## The pinned Claude Code's dialogs

A session that sits on a dialog nobody sees is a session doing nothing, and the
dialog's wording is somebody else's to change: the trust question was reworded
once and the watcher went blind to it (`src/fleet/host/prompt.js` has the
story). `scripts/claude-dialog-check.mjs`, a step in `checks`, fetches the
release this repository pins, runs it in tmux the way the fleet starts a
session, makes it draw each dialog the fleet acts on, and hands every screen to
the matchers the watcher runs on a real pane. No login, no key, no secret, and
nothing that can bill.

**Which release.** The one `mac-host.yml`, `ephemeral-mac.yml` and
`sandbox/Containerfile` pin, read with the patterns of the Renovate manager
that bumps all three in one pull request. So a Claude Code bump is checked on
its own pull request, and the check refuses if the three ever disagree. A
Linux host that runs sessions without the sandbox is not held to it:
`install/install.sh` installs the latest release with Claude's own installer,
which updates itself, so such a box meets a reworded dialog before this check
does. Only the session image turns the updater off.

**Why a terminal.** The check used to read the dialogs out of the binary, where
the JavaScript was plain text. From 2.1.339 the binary carries bytecode and no
source: the strings survive, pooled, but which component says what and whether
its options carry numbers do not, and #2046 failed with "the binary says it is
an unknown version". A screen is also the better evidence: it is what the
watcher reads, at the 80 by 24 a detached tmux session gets, captured as the
hub's peek captures it.

**How each one is drawn.** Three sessions side by side, under `env -i`, with a
HOME, config dir, working directory and TMPDIR made for the run and removed
after it. One opens in a folder nobody trusted: the workspace trust dialog. The
second opens in a folder the config already trusts and, from its prompt, runs
`/cd` to a folder nobody trusted (the move-directory dialog), `/cd` to a folder
trusted only through its parent whose settings pre-approve a command (the
project-settings dialog), and sends a message the model answers with a Bash
command that needs permission (the Bash permission dialog). The third opens in
a trusted git repository that holds a repository nobody trusted, and asks for a
worktree of that one; the model answers with `EnterWorktree` (the worktree
dialog). That session alone starts with `--allowedTools EnterWorktree`, since
the tool's own permission question would otherwise stand in front of the
dialog. The model is a stub in the check's own process on 127.0.0.1; the one
token Claude Code is given is a word the stub ignores. Every dialog is
dismissed, never accepted. A run takes about ten seconds once the binary is on
disk.

**A dialog newer than the pin.** An entry in `DIALOGS` may name the first
release that has it (`since`). On an older release the check does not ask for
it and prints `Not in <version>: …`; from that release on, a screen without it
fails like any other. The worktree dialog is the one: its strings are in
2.1.341 and not in 2.1.340.

**The network.** Where `unshare` can make a user and network namespace and `ip`
can bring its loopback up, the whole run is inside one and there is no network
at all. Where it cannot, every request but the stub's goes to a proxy at
127.0.0.1:9, where nothing listens, and there is still nothing to authenticate
with. The first line the check prints says which it was, and a GitHub run that
was not isolated gets a notice.

In `checks` it is isolated, and the line reads `Network: none, a network
namespace with only its own loopback`. `ubuntu-26.04` ships with AppArmor's
`kernel.apparmor_restrict_unprivileged_userns` on, which refuses the namespace
(`unshare: write failed /proc/self/uid_map: Operation not permitted`), so the
step before the check turns it off with `sudo sysctl -w`. That changes only the
runner the job is on, which is thrown away when the job ends.

**What fails.** Each dialog in `DIALOGS` (`src/fleet/host/claude-dialogs.js`)
is found on its screen by its title and held to three things: `readPrompt`
reads it as the kind of question it is, the watcher's `AWAITING_RE` notices a
session waiting on it, and a dialog the fleet claims to answer offers a
numbered choice for each of the fleet's buttons (`answerActions`). A listed
dialog that never appears fails too, with the screen that stood there instead,
as does a trust question in the binary's strings that no screen and no listed
dialog accounts for: a check that saw nothing has not passed. Every screen is
printed in the job log, folded, so a failure starts from what Claude Code drew:
the matcher in `prompt.js` or `watcher.js`, or the entry in `DIALOGS` if Claude
Code removed or retitled it.

**What it cannot draw, and says so on every run.** Two dialogs need a login
this check does not have, so they are reported as not checked, with a warning
annotation, rather than passed over:

- **Remote Control's trust line.** `claude remote-control` asks for a full
  claude.ai login before it looks at the folder.
- **The resume dialog.** Claude Code offers it only on a session it holds a
  model-made summary of, behind a flag its servers send.

For each, the check confirms that the words its matchers key on are still in
the binary, and fails when they are gone. That says the dialog still exists and
nothing about how it is drawn.

**What the app cannot answer, on the pinned release,** and the check prints
every time:

| dialog | noticed | answerable from a notification |
|---|---|---|
| workspace trust ("Trust this folder?", "Accessing workspace:" before 2.1.358) | yes, asked as "Do you trust the files in this folder?" | **no** — its two choices are drawn without numbers, so there is nothing to send |
| Remote Control's trust line | yes, the same question (not drawn by the check) | **no** — it takes `y` or `n` |
| `/cd` ("Moving to a new directory:", "Now in a new directory:") | yes, as a session waiting, with no question of the fleet's own | **no** — no numbers, and no kind for it in the published vocabulary |
| worktree ("Claude Code wants to use a worktree of:", from 2.1.341) | yes, as a session waiting, with no question of the fleet's own, though its hook last said working | **no** — no numbers, and its Yes trusts a whole repository for later sessions too |
| Bash permission | yes | yes |
| resume | yes (not drawn by the check) | yes |

What one run cannot see is a layout it did not draw. The Bash permission
dialog draws no question in one of its layouts (the one the source calls
"fitted"); a session waiting on that is noticed through its permission hook
(`src/core/activity.js`) where the session reports hooks, and not from the
pane. The general permission dialog, unlike the Bash one, hides its numbers
when its default is no, decided per request; then `readPrompt` finds no
numbered options and offers no buttons, which is safe, and the check does not
draw it.

### Unlisted dialogs, read by a model

The check above can only hold the dialogs `DIALOGS` names. The step after it,
`scripts/claude-dialog-drift.mjs`, finds every component of the same binary
that looks like a dialog (a question and a choice-like option among its
strings) and holds no `DIALOGS` anchor, and asks Clef-flash the fleet's two
pinned questions about its strings ([`decide.md`](decide.md)). A confident
"asked" with a confident kind becomes a warning annotation and a line in the
job summary, quoting the strings. It never fails the build: the model's label
is a claim, and the deterministic check stays the gate. It posts no pull
request comment, because this workflow's token is `contents: read` on purpose.
On Claude Code 2.1.312 it reads 41 such components and flags none. From
2.1.339 the binary has no source to walk, so it prints a notice saying it read
nothing and stops, rather than reporting zero found.

It needs two repository secrets, `CLOUDFLARE_ACCOUNT_ID` and
`CLOUDFLARE_AI_TOKEN`, a token with **Account → Workers AI → Read** and nothing
else. Without them, as on a fork's pull request, it prints a notice and does
nothing, as `apt-repo.yml` does. Renovate's Claude Code bumps are
in-repository, so they get it. A run is a few hundred calls a week, inside the
free allowance.

**The billing alert is yours to set.** Nothing in this repository can set
Cloudflare's usage alert for Workers AI, and the coordinator's own budget
(`decide.md`) is the only cap in code. Set one in the Cloudflare dashboard
before turning the coordinator's decision model on.

## Testing the apps

The apps' own workflows used to **compile** them and stop. What asserted their
behaviour was 22 files in `test/` reading the Swift and the Kotlin as text:

```js
assert.match(model, /quietFor/, `${name} does not compute it`);
```

That passes whether Kotlin's stall floor is 90 seconds and Swift's is 120. Both
sources contain the word, the phones disagree, and nothing is red. A search can
prove a rule is *mentioned* in two places; only running both against the same
inputs proves they agree.

### A shared table, three readers

`test/fixtures/parity/*.json` holds inputs and expected outputs for the rules
that are written twice. Three things read it:

| reader | what it asserts |
|---|---|
| `test/parity-fixtures.test.js` | the table is complete, exhaustive over the rule's branches, and that both app workflows trigger on it |
| `apps/android/.../ReassuranceParityTest.kt` | the Kotlin produces those answers — plain JVM, `./gradlew testDebugUnitTest`, no emulator |
| `apps/ios/FleetwrightTests/ReassuranceParityTests.swift` | the Swift produces them — `xcodebuild test` on a simulator |

There is deliberately **no JavaScript copy of the rule**. A third implementation
would be a third thing to drift; the table is the specification, and Node's job
is to keep it honest rather than to answer it.

### Three traps, all of them silent

- **The fixture lives outside `apps/`**, so a change to the table would not have
  triggered either app workflow — the exact filter bug #367 removed from
  `ci.yml`. Both now name `test/fixtures/parity/**`, and
  `parity-fixtures.test.js` fails if either line goes away.
- **`org.json` is a stub on Android's unit-test classpath.** Every method throws
  "not mocked", and `returnDefaultValues` makes them return null instead —
  either way a test parsing the table reads an empty document and passes. A real
  `org.json` on the *test* classpath shadows the stub.
- **`xcodebuild test` cannot use a generic destination.** The build step uses
  `generic/platform=iOS Simulator`, which needs no simulator to exist; tests
  have to boot one. The device is chosen at run time from what the runner
  actually has, because a hardcoded `name=iPhone 17` breaks on a runner image
  bump and looks like a code failure.

### What is not covered

The apps' UI. Compose UI tests need an emulator and XCUITest needs a booted
simulator; both are slow and the flake costs more trust than the coverage buys.
The dark-mode, Dynamic Type and VoiceOver checks stay a human checklist in
[`app-testing.md`](./app-testing.md). An emulator **launch** smoke test — does
the app come up and render the empty state — is the next thing worth adding, and
is the one that would catch an R8 failure.

## Coverage

`scripts/check-coverage.mjs`, inside `verify.sh`, so it is the same check
locally and in CI.

It records per-file **line** coverage in `test/coverage-floor.json` and fails a
change that executes *less* of a file than the last one did. It is a ratchet,
not a target: there is no "80% or fail" line to argue about, and no way for the
untested surface to quietly grow.

```sh
node scripts/check-coverage.mjs            # the gate
node scripts/check-coverage.mjs --update   # re-baseline after coverage RISES
VERIFY_SKIP_COVERAGE=1 ./scripts/verify.sh # skip it, announced
```

`--update` is the only way a floor moves, and it lands as a reviewable diff in
the pull request that earned it. A run that rises prints the files and the
command; a run that drops prints how many **lines** stopped executing, because
that is the number somebody can act on.

**The suite runs three times per pull request.** Twice in the matrix, and once
more inside `check-coverage.mjs` — `VERIFY_SKIP_TESTS` skips the `tests` *line*,
not the run underneath the coverage one, because coverage has to execute the
suite to measure it. Three runs of 21 seconds, in parallel with a docker build.
Recorded here so "coverage runs once, here" is not read as "once in total".

Two failures, and they say different things:

| | what it means | what to do |
|---|---|---|
| **dropped below its floor** | a test was removed, or code was added that nothing runs | add the test |
| **no floor recorded** | new source, or newly reached by a test | `--update`, and read the number before committing it |

The second one fails rather than merely printing, because a module added at 0%
is the untested surface growing — the thing the ratchet exists to stop. There is
no prior number to judge it against, so the gate insists the number be
*recorded* rather than judging its value.

Three things it deliberately does not do:

- **Branches and functions are not ratcheted.** They move on their own — the
  same file measured twice reports 89.83% and 90.60% of branches with nothing
  changed — and a gate that fails on an unchanged tree is a gate people learn
  to re-run and then to ignore.
- **It never fails on a low number.** `src/core/trust.js` sits at 46%. That is
  a fact to fix with a test, not a reason to block an unrelated change — and it
  is why an unrecorded file fails on being *unrecorded* rather than on being
  low.
- **It does not judge a failing suite.** A run that stopped early covered
  whatever it reached, and ratcheting against that would record a floor from a
  broken run.
- **It does not judge a PARTIAL suite either.** `test/files-container.test.js`
  skips itself where there is no container engine, and `src/core/files.js` then
  measures 48% against a floor of 96% recorded by CI — 189 lines of regression
  that did not happen. A skip means the numbers are not comparable, so the run
  says `not judged — 1 test skipped` and passes. CI skips nothing, so the
  ratchet is enforced where it decides whether something merges. `--update`
  *refuses* on a partial run rather than writing the depressed numbers in.

The slack is **two lines per file**, converted to a percentage from that file's
own length rather than being a flat percentage — two lines out of a hundred is
two points, two lines out of a thousand is 0.2, and a flat tolerance would have
let twenty lines go dark on the big file without a word.

Writing that rule found a real gap, which is the argument for the whole
mechanism: `scheduler.js` was flapping between 100% and 98.06% on an unchanged
tree because its `ambiguous_session` refusal — *"a stop that lands on the wrong
box is not recoverable by trying again"* — **had no test**, and was being
covered by accident from a fixture elsewhere in the suite.
`test/ambiguous-session.test.js` asserts it now.


## Cutting a release

Three files carry the version and `test/version.test.js` refuses a release
where they disagree — `package.json`, `MARKETING_VERSION` in
`apps/ios/project.yml`, `versionName` in `apps/android/app/build.gradle.kts`.
The fourth is `CHANGELOG.md`, whose top section must be that same version.

**Which number: the patch, until 1.0.** 0.4.0 → 0.4.1 → 0.4.2, whatever
landed — a new command, a new account on the box, a new verb on the wire. This
is decided, not an oversight: before 1.0 the minor carries no promise anybody
reads, and a release PR that argues semver over its own number is spending the
reviewer's attention on the least important line in it. The minor moves when
the owner says so, for a change that makes an operator do something by hand
across the fleet; nothing else earns it.

1. Bump the three, write the changelog section, merge.
2. Publish a GitHub release on that commit. **Prerelease** ships external
   TestFlight and the Play commit track; a **full release** ships the App Store
   and Play production as well. That grammar is the whole decision — nothing
   else in the pipeline is allowed to mean "ship to everybody".

**The notes come from `CHANGELOG.md`, not from the release box.** Both app
pipelines call `scripts/release-notes.mjs`, which extracts the top section and
fits it to the store's limit: 4000 characters for App Store Connect's
`whatsNew`, 500 for Play per locale — trimmed at a paragraph boundary with a
pointer to the full notes, because a note cut mid-clause reads as a bug in the
app rather than as a shortened note.

**The App Store's 4,000 do not name Android.** App Review reads "What's New"
as metadata under guideline 2.3.10, the one it rejected 0.4.15's description
by for naming Android. `checkWhatsNew` in `tools/store-listing.mjs` refuses the first 4,000
characters of the top section, and of `## Next`, which become them at the
cut, when they name Android, Google Play, the Play Store, an APK or a Google
sign-in: the same words the App Store description is held to.
`test/store-listing.test.js` runs it on the real file, so the pull request
that writes the line is the one that fails. Below those characters a line
reaches the GitHub release and nothing else, since Play's 500 are the first
500 of the same section.

The release body is the **fallback**, used only when the changelog has no
section for the version being built, and the run says so with a warning. It
used to be the source, which meant a tester's "What to Test" was whatever was
pasted into the release box — usually the PR description, written for a
reviewer.

To see exactly what a store will receive:

```sh
node scripts/release-notes.mjs --max 500     # what Play gets
node scripts/release-notes.mjs --max 4000    # what TestFlight gets
```

## Commit messages

`commitlint` runs on pull requests only — on main the commit already exists and
a red check tells nobody anything they can act on.

**It is not conventional commits, deliberately.** `commitlint.config.mjs`
argues that out at length; the short version is that the subjects in this
history are sentences a person can read, and a generated `feat(mcp): add
profile param` changelog would say less while looking more official. Switching
later costs one line — extend `@commitlint/config-conventional` and delete the
overrides — because every rule in that file is a standard commitlint rule.

What it enforces is shape rather than vocabulary: a subject under 80
characters with no full stop, a blank line before the body, and body lines that
do not run off the side of a terminal. A missing body is a **warning**: a
one-line change exists, and failing it would teach people to write a body that
says nothing, which is worse than none because it looks like an explanation.

Locally:

```sh
npx commitlint --from origin/main --to HEAD
```

## The one that matters most needs nothing

`ios.yml`'s **build** job compiles the iOS app on a macOS runner. design.md §9
has said since the beginning that this app "cannot be verified anywhere in
Claude Code" and is *reviewed-but-unrun*. This is what changes that, and it
needs no Apple account: `CODE_SIGNING_ALLOWED=NO` builds for the simulator,
which type-checks every line without a team, a certificate or a profile.

Signing failures are a different class of problem and must not be able to hide a
syntax error, which is why the two are separate jobs.

## Cloudflare — deploy the coordinator

| secret | where it comes from |
|---|---|
| `CLOUDFLARE_API_TOKEN` | dash.cloudflare.com → My Profile → API Tokens → Create Token → **Edit Cloudflare Workers** template |
| `CLOUDFLARE_ACCOUNT_ID` | Workers & Pages overview, right-hand sidebar |

Use the template rather than a global key: it is scoped to Workers, and it is
revocable on its own.

### The Worker's runtime secrets are a different thing

These live in Cloudflare, not GitHub, and `wrangler deploy` does not touch them.
**A Worker with no way for anybody to sign in — no issuer-and-audience pair —
answers 503 to everything**, deliberately, and the refusal names sign-in.
Signing in is the only way in: there is no admin token, and a coordinator
that still holds one ignores it ([`coordinator-deploy.md`](./coordinator-deploy.md#the-admin-token-is-gone)).

Two ways to set them, and you only need one.

**As repository secrets**, if GitHub is where you would rather manage them. The
deploy job pushes each one to the Worker after deploying, and skips any that are
unset:

| secret | |
|---|---|
| `FLEETWRIGHT_FCM_SERVICE_ACCOUNT` | the Firebase service-account JSON, or base64 of it. Optional; without it, and without push-apn-relay's binding, push is logged rather than sent. **Leaving**: see below |
| `FLEETWRIGHT_APNS_KEY` / `_KEY_ID` / `_TEAM_ID` | the `.p8` and its identifiers, for push to iOS. Optional, same fallback. **Leaving**: see below |
| `FLEETWRIGHT_GITHUB_CLIENT_SECRET` | the GitHub App's client secret, for the OAuth code exchange. Optional; without it `connect github` offers the paste route |
| `FLEETWRIGHT_CLOUDFLARE_CLIENT_SECRET` | the Cloudflare OAuth client's secret, same exchange, second provider. Optional; the client id and scope list are `[vars]` in the wrangler config |

**One secret is not in that table, and is not a repository secret at all.**
`FLEETWRIGHT_GITHUB_APP_KEY`, the GitHub App's private key, mints tokens for
every installation of the App, so no push can reach it. It is an
**environment secret** of the `github-app-key` environment, which needs a
required reviewer and deployment branches limited to `main`, and the only job
that names it is `minter-key`: it runs when somebody starts this workflow by
hand on `main` with **sync_app_key** ticked, waits for that reviewer, and puts
the key on `fleetwright-minter` and never on the coordinator. It also needs
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, which it can see only as
repository secrets or as secrets of `github-app-key` itself, not of
`production`; it fails, rather than skipping, when either is missing, since a
person asked for it. It is needed the
first time and at each rotation, not at each deploy; a Worker secret outlives
deploys. Optional; without it runners are minted repository tokens by a
permanent box that holds the key, or reach public code only. See
`docs/runner-central.md`, and `test/app-key-custody.test.js` for what keeps it
this way.

**`FLEETWRIGHT_MINTER_DEPOSIT_KEY` can travel with it**, and normally does not.
The minter makes its own deposit key the first time it is asked and keeps it
in its Durable Object, and the deploy routes
`<the coordinator's hostname>/.well-known/fleetwright-minter` to it so phones
find the key without a pin (`docs/vault.md`, "The minter's key"). Set this
environment secret of `github-app-key` only to choose the key yourself:
`node scripts/minter-deposit-key.mjs` makes one, and the same run of
`minter-key` syncs it. The route needs the deploy's `CLOUDFLARE_API_TOKEN` to
edit Workers Routes on the zone; without that the deploy warns and carries on,
and phones on the fleet ask for the pin.

**The minter's copies and kept keys** need two repository variables and no
secret. `FLEETWRIGHT_MINTER_BACKUP_BUCKET` names the R2 bucket the deploy makes
and binds for the minter's sealed copies (`fleetwright-minter-backup` when
unset). `FLEETWRIGHT_MINTER_SECRETS_STORE` is the id of the account's Secrets
Store, whose `fleetwright-minter-deposit-key` and
`fleetwright-minter-signing-key` the deploy binds when they are there. Putting
the keys there is the one step done by hand (`docs/vault.md`, "Kept a second
time, outside the minter"). The deploy's `CLOUDFLARE_API_TOKEN` needs R2 edit
for the bucket, and Secrets Store read to see which names are there. Without
either, the deploy warns and carries on without that copy.

**`FLEETWRIGHT_CLOUDFLARE_CLIENT_SECRET` travels the same way**, so each
person's vault can keep and renew their Cloudflare sign-in
([vault.md](./vault.md)); the client id is read from the coordinator's config at
deploy. Optional; without it vaults keep no Cloudflare sign-in.

**`FLEETWRIGHT_GITHUB_CLIENT_SECRET` is synced to the minter by the same run**,
from whatever that job can see: a repository secret, or a secret of
`github-app-key`. A copy kept only as a secret of `production` is invisible to
it, so put one in `github-app-key` if that is where yours is. The minter uses it to finish a
phone's GitHub sign-in, so the token comes back sealed to the phone and the
coordinator relays ciphertext. Optional; without it phones start machines
through a permanent box. **One manual step for an existing fleet:** run the
workflow by hand on `main` with **sync_app_key** ticked once after this ships,
or the minter has no copy. See `docs/runner-central.md`, "Without a permanent
box".

**The sign-in relay** (`docs/relay-terms.md`; `fleetwright-auth` in the
docs, the `fleetwright-relay` script) deploys only when the repository
variable **`FLEETWRIGHT_RELAY`** is `1`, as its own Worker on
`<the coordinator's hostname>/relay/*`, with the App's client secret the
deploy job already syncs to the coordinator. Off otherwise, so a fork
deploying this workflow does not start finishing sign-ins for our App with a
secret it copied. **One manual step:** add
`https://<the coordinator's hostname>/relay/v1/github/callback` to the GitHub
App's callback URLs before the first sign-in goes through the relay. It was
also the push relay, and stays it until the owner sets the repository
variable **`FLEETWRIGHT_RELAY_FORWARD_PUSH`** to `1` after the import
([`push.md`](./push.md), "The order of the move"): until then it delivers
`/relay/v1/push` with the push credentials this step still syncs to it, and
after it hands those paths on to push-apn-relay and reads the credentials no
more. Deleting them from that Worker
(`npx wrangler secret delete … --config wrangler.relay.toml`) is part of the
step below. The one-time import is a manual run of this workflow with
**push_relay_import** ticked (the `push-relay-import` job). It runs only while
both `FLEETWRIGHT_RELAY` and `FLEETWRIGHT_PUSH_RELAY` are `1`, and refuses,
before putting any secret, unless both Workers are already deployed. It makes a key for
that run alone, opens our relay's export (`RELAY_EXPORT_KEY`,
`RELAY_EXPORT_OPENED_AT`) and push-apn-relay's import (`RELAY_IMPORT_KEY`,
`RELAY_IMPORT_OPENED_AT`) with it, runs `scripts/relay-import.mjs`, and
deletes all four on the way out. Each end also closes itself an hour after it
was opened. Run it, then run it again just before setting the forwarding
variable.

**The push relay is push-apn-relay**, which lives in `push-relay/` of this
repository for now (decided 10 December 2026, so no new key was needed) and
moves to a repository of its own later. The `push-relay` job runs its checks on
every pull request with no secret. The `deploy` job deploys it from `main`,
before the coordinator, only once the owner sets the repository **variable
`FLEETWRIGHT_PUSH_RELAY`** to `1`, and puts on it, from stdin, the four
credentials this repository already holds: `FLEETWRIGHT_APNS_KEY`,
`FLEETWRIGHT_APNS_KEY_ID`, `FLEETWRIGHT_FCM_SERVICE_ACCOUNT`, and the team id
from the `APPLE_TEAM_ID` variable. Its route, `push.consultinc.group`, is a
Custom Domain in `push-relay/wrangler.toml`, so `consultinc.group` has to be a
zone in the same Cloudflare account and **`CLOUDFLARE_API_TOKEN` has to be
able to edit Workers routes in that zone** as well as the coordinator's. If it
cannot, that step fails, says so as a warning and in the run's summary, and
the rest of the deploy goes on: the step carries on past its own failure, so
it never stops the coordinator's deploy, its secrets or the sign-in relay
behind it. The `production` environment these jobs run in holds the push
credentials the relay is given, so limit its deployment branches to `main`,
and give it the owner as required reviewer if every deploy from `main`
should wait for one; push-relay/README.md asks for the second as well. The
coordinator binds to it (`PUSH` in `wrangler.production.toml`), and **the
deploy checks first**: it asks Cloudflare whether push-apn-relay is in the
account and whether `push.consultinc.group` answers its contract as
push-apn-relay (a Worker of that name with no code in it, which a secret put
to a Worker that was never deployed makes, would pass the first alone), and
when either answer is no, or the token cannot list the account's Workers, it
deploys the coordinator without the lines between the `push-apn-relay
binding` markers and says so in a warning. A binding to a Worker that does
not exist would fail the whole deploy.

**Invites to push-apn-relay** need one secret, `PUSH_RELAY_INVITE_KEY`: the
owner's P-256 private key, as PKCS#8 PEM (`-----BEGIN PRIVATE KEY-----`).
It signs every invite, and an HTTPS sender exists only because of one
([`push.md`](./push.md), "Your own coordinator: an invite for its key").
It is a secret of the **`production` environment**, not of the repository:
a repository secret can be read by any workflow that anybody with write
access runs from any branch, and `production` runs from `main` only and
waits for the owner. The owner set it on 10 December 2026, the same key on
`TheTechNetwork/Fleetwright` and on `TheTechNetwork/push-apn-relay`, where it
waits for the relay to move there. **Nothing else is configured**: the
public half is not stored anywhere. Two steps read the secret, each through
`env:` only:

- **"Derive push-apn-relay's invite key"** in `worker.yml`, a step of its own
  just before the relay's deploy and the only step of that job the secret
  reaches. It runs `node push-relay/scripts/invite.mjs public`, which prints
  the public half and its kid, and hands the public half on to "Deploy
  push-apn-relay", which deploys with `--var RELAY_INVITE_KEY:<public half>`.
  So `npm ci`, wrangler and the loop that puts the app's credentials never
  hold the private key. Its notice names the kid, and
  `https://push.consultinc.group/v2/status` shows the same one under
  `invites`, within the minute the relay caches that answer for. With the
  secret unset, the notice says invites are off, the relay is deployed
  without the variable, and every registration is refused
  `invites_not_configured`; senders already registered keep working. With
  the secret set but not a P-256 private key in PKCS#8 PEM, **the relay is
  not deployed at all**, so it keeps the invite key it had: a warning and the
  run's summary name the secret, and the job still passes, with the
  coordinator's deploy after it. Neither case fails the job.
- **"Mint relay invite"** (`relay-invite.yml`), the one job of that
  workflow, which the owner runs from
  **Actions → Mint relay invite → Run workflow** on `main`, with four inputs:
  `app` (`fleetwright` unless said), `domain` (the sender's host, which
  Fleetwright's app requires), `key` (the sender's public key, 87
  characters, from `https://<domain>/.well-known/push-apn-relay`) and `days`
  (7 unless said, at most 30). The job runs in `production`, so it waits for
  the owner's approval, and a run from any other branch is skipped. It writes the invite,
  `invite1.…`, to the run's summary, with what it says and when it expires,
  and warns, without failing, when the host's page shows a different key or
  cannot be read: it reads at most 4 KiB of that page within 5 seconds, so a
  host that is not up yet, or a page larger than that, gives the warning and
  the invite is printed all the same. The owner sends that line to the sender's operator.
  Printing it in a public run is harmless: it binds the sender's public key,
  and only the holder of the private half can register with it, once. **What
  the run does make public is the domain**, as an input and in the summary,
  which says that host's operator asked to use the relay; `push.md` tells
  self-hosters so before they ask. The inputs reach the script through `env:`
  and never through `${{ }}` in `run:`, so a typed input cannot become a
  shell command in a job that holds the key. `test/relay-workflows.test.js`
  holds both steps to what this paragraph and the one before it say, and runs
  the mint step with a crafted input.

**Rotating the invite key** is replacing the secret and letting the next
deploy from `main` run. Invites signed with the old key and not yet used then
fail with `invite_invalid`, whose text names both kids; registered senders
are not affected, because their own keys prove them and the owner key is not
consulted again. A lost key is the same as a rotation. While both
repositories hold it, set the new key on both, from one generation. With
`openssl`:

```sh
key=$(openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256)
```

or, with only Node:

```sh
key=$(node -e "process.stdout.write(require('node:crypto').generateKeyPairSync('ec',{namedCurve:'P-256'}).privateKey.export({type:'pkcs8',format:'pem'}))")
```

then, with `gh` signed in as an admin of each repository:

```sh
printf '%s\n' "$key" | gh secret set PUSH_RELAY_INVITE_KEY -R TheTechNetwork/Fleetwright --env production
printf '%s\n' "$key" | gh secret set PUSH_RELAY_INVITE_KEY -R TheTechNetwork/push-apn-relay --env production
unset key
```

No file is written, and GitHub cannot show the secret back, so nothing else
needs deleting. In the web UI the same is **Settings → Environments →
production → Environment secrets**, with the whole PEM, `BEGIN` and `END`
lines included, as the value. To check the new key before the deploy, put it
in a file only you can read and run
`PUSH_RELAY_INVITE_KEY_FILE=<file> node push-relay/scripts/invite.mjs public`,
which prints the kid the next deploy's notice should name. Taking the secret
away instead turns invites off at the next deploy.

**The push credentials leave this repository**, by hand, a week after the
coordinator has sent through push-apn-relay (CONTRACT-T §9 step 8). Until
then they are the way back: a deploy without the binding sends with them.
Then the owner deletes `FLEETWRIGHT_APNS_KEY`, `FLEETWRIGHT_APNS_KEY_ID` and
`FLEETWRIGHT_FCM_SERVICE_ACCOUNT` from the coordinator Worker
(`npx wrangler secret delete NAME --config wrangler.production.toml`), from
the sign-in relay's Worker, and from this repository's Actions secrets, after
which the sync above has nothing to put back. `APPLE_TEAM_ID` stays: the iOS
build signs with it. The deploy still copies it to the Worker as
`FLEETWRIGHT_APNS_TEAM_ID`, which alone sends nothing, and that line of
`worker.yml` goes in the change that follows the deletion.

And five repository **variables**:

| variable | |
|---|---|
| `WRANGLER_CONFIG` | which config the deploy uses. Ours sets `wrangler.production.toml`; unset falls back to the fork-safe `wrangler.toml` — no routes, empty `[vars]` — so a fork running this workflow can never deploy our config by accident |
| `FLEETWRIGHT_AUTH_ALLOW` | who may sign in: `@yourdomain.com`, or whole addresses. **Empty allows nobody.** A repository variable here, synced to the Worker **as a secret** — it decides who can reach a fleet and must not be a committed var, because Cloudflare keeps vars and secrets in one namespace and a committed var clobbers the synced secret on every deploy |
| `FLEETWRIGHT_GITHUB_CLIENT_ID` | the GitHub App's client id, passed to the minting Worker at deploy as the issuer of the JWT it signs. Public |
| `FLEETWRIGHT_GITHUB_MINT_OWNERS` | the GitHub accounts whose repositories the minting Worker may mint runner tokens into, comma separated. **Empty mints for nobody** — the App is installable by any account, and this is where "not a guest's" is decided. On a coordinator that holds several fleets it is the legacy fleet's list only (`FLEETWRIGHT_LEGACY_TENANT`, which the deploy passes the minter), and every other fleet has a list of its own in the minter, empty until something writes it ([`tenancy.md`](./tenancy.md)) |
| `FLEETWRIGHT_SIGNING_HOST` | optional: a hostname, in a zone the Cloudflare account holds, for the browser's signing page (`docs/signed-intents.md`, "The browser"). The deploy gives it to the minting Worker as a Custom Domain and tells the coordinator its origin. Unset, a browser cannot reach the vault, and `/me` says so |

The other two sign-in settings — `FLEETWRIGHT_AUTH_ISSUERS` and
`FLEETWRIGHT_AUTH_AUDIENCES` — are **not** synced from GitHub: they are public
identifiers and live as `[vars]` in the wrangler config itself (ours in
`wrangler.production.toml`), so changing who a coordinator will accept is a
reviewable diff. One home per name; see
[`coordinator-deploy.md`](./coordinator-deploy.md).

**Or directly**, which keeps the secrets out of GitHub entirely:

```sh
cd worker
npx wrangler secret put FLEETWRIGHT_AUTH_ALLOW
npx wrangler secret put FLEETWRIGHT_FCM_SERVICE_ACCOUNT
```

**Two are only ever set directly, and the deploy syncs neither.**
`FLEETWRIGHT_FIRST_ADMIN` names who becomes admin; ours has had admins for as
long as it has existed, and on such a fleet the setting recovers one, which is
a deliberate act with `wrangler secret put`, not something every deploy
should repeat. `FLEETWRIGHT_OPERATORS` is read only by a coordinator that
holds several fleets: the addresses that may sign in on `ops.<domain>`
([`tenancy.md`](./tenancy.md#the-operator)).

**Hosts need none of this.** There is no shared host token to keep in step any
more: a host generates a keypair, enrols once with a six-digit pin, and signs a
fresh nonce on every connection.

## Android — a signed release APK

Only for `release` builds. **The debug APK on every PR needs none of this**, and
is installable.

| secret | what it is |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | `base64 -w0 release.jks` |
| `ANDROID_KEYSTORE_PASSWORD` | the store password |
| `ANDROID_KEY_ALIAS` | the alias inside the store |
| `ANDROID_KEY_PASSWORD` | the key password |

Making one, if there is not already a keystore:

```sh
mise install                                  # keytool comes with the JDK
KEYSTORE_PASSWORD='…' mise run keystore       # writes ~/fleetwright-release.jks
```

That prints the base64 and the exact four secrets to paste. It writes to
`$HOME` rather than the checkout (`KEYSTORE_OUT` overrides) — a signing key
does not belong in a git tree — and refuses to overwrite an existing keystore,
because that mistake cannot be undone.

`keytool: command not found` means there is no JDK on your PATH — which is what
`mise install` fixes, since `mise.toml` already pins temurin-25 for the Android
build. The equivalent by hand:

```sh
keytool -genkeypair -v -keystore release.jks -keyalg RSA -keysize 4096 \
  -validity 10000 -alias fleetwright
base64 -w0 release.jks    # paste into ANDROID_KEYSTORE_BASE64
```

**Back the file up somewhere that is not GitHub.** Play identifies an app by its
signing key permanently: lose it and there is no update to the existing listing,
only a new one. An Actions secret is write-only in the UI, so it is not a backup.

If you use **Play App Signing**, Google holds the app signing key and this
becomes the *upload* key, which Google can reset if lost. That is the safer
default for a first release and changes nothing above — the workflow signs with
whatever it is given.

## Google Play — open testing on a merge, production on a release

| event | track | who |
|---|---|---|
| push to `main` | **open testing** (`beta`) | anybody who found the listing and joined |
| **prerelease** published | **open testing** (`beta`) | the same testers — a rehearsal of the release path |
| release published | **production** | everybody |

A release marked *prerelease* stays on the commit track. The box literally
says "not ready for production", and it used to ship to production anyway,
because only the event name was consulted. Same grammar as iOS: prerelease
means testers, clearing the box means everybody.

The app is public — [listing](https://play.google.com/store/apps/details?id=network.thetech.fleetwright) —
so a merge no longer lands somewhere private. Open testing is the right place
for it: real installs, on real phones, without a hand-maintained list, and one
deliberate act still standing between a merge and the public.

Both are repository variables, so moving a track is a setting rather than a
change to the workflow — `PLAY_COMMIT_TRACK` (unset means `beta`) and
`PLAY_RELEASE_TRACK` (unset means `production`).

`PLAY_ROLLOUT` stages a production release rather than shipping it whole
(`0.1` = 10%), and only applies to a release. It is unset on purpose: a staged
rollout has to be **finished by hand in the console**, so defaulting to one
leaves every release permanently half-shipped by a pipeline reporting success.

Every track above internal goes through Google review, so nothing here is
instant. On production that slowness is the last chance to notice.

| what | where |
|---|---|
| `PLAY_SERVICE_ACCOUNT_JSON` | a GitHub secret. Play Console → Setup → API access → create a service account, grant it **Release manager**, download the JSON key |
| The app record | Play Console → Create app. Name **Fleetwright**, package `network.thetech.fleetwright` |
| The first upload | **by hand.** Play asks for the content rating, the data safety form and the target audience on a first release, and no API can answer those for you |
| An open testing track | Play Console → Testing → Open testing. A merge cannot publish to a track that does not exist |

Unset the secret and the job warns and skips, like every other credential here.

### The listing

Open testing and production both need a **full store listing** — unlike internal
testing, where people install from a link and never see a store page. Plus the
512 icon and the App content declarations, which apply to every track:

| | |
|---|---|
| Privacy policy | `https://fltwrt.com/privacy`, which answers once the owner turns on the bare domain ([`tenancy.md`](./tenancy.md#what-the-owner-does-in-order), steps 7 and 18) |
| Ads | none |
| Data safety | changed when sign-in and push landed — the email address is collected and linked to the user, for app functionality. [`store-listing.md`](../apps/store-listing.md)'s "Data safety" section is the one source for these answers; do not fill the form from here |
| Content rating | utility, no user-generated content, no communication → Everyone |
| Target audience | **18+**, which keeps the Families policy and its extra review out of it |

`apps/android/store/` has the icon and the feature graphic, both generated by
`tools/make-app-icon.py`, and the phone screenshots, which came from a running
app because inventing them would be inventing the product.

### When Play says the caller has no permission

It returns the same 403 for three different problems, so check in this order —
the job now prints which account it is asking as, which is the piece Play's
error leaves out:

1. **Users and permissions** — is that exact service account address listed?
2. Open it → **App permissions** → the app needs **Release to testing tracks**.
   Account-level access on its own is not enough, and its absence looks
   identical to never having been invited.
3. The package must already be bound to an app record by one manual upload.
   Play fixes the package name from the first bundle you upload, so until then
   `network.thetech.fleetwright` matches nothing the account can see.

A different 403 — *"Google Play Android Developer API has not been used in
project N"* — is the API itself being switched off in the Google Cloud project
the service account belongs to. That one names its own fix and links to it.

### Two things that would otherwise bite

**Play wants an `.aab`, not an `.apk`.** CI builds both: the bundle for Play,
the APK for the GitHub release, since an `.aab` is useless to somebody
sideloading. They are different deliveries of the same build.

**`versionCode` comes from the CI run number.** A constant allows exactly one
upload ever — the same trap as `CURRENT_PROJECT_VERSION` on iOS, and it was
hardcoded to `1` here until it was found. Run numbers only increase and are
already past 99, so they stay ahead of anything uploaded by hand.

### A note on the 14-day rule

A **personal** Play developer account created after November 2023 must run a
closed test with 12 testers for 14 days before it can promote to production.
Organisation accounts are exempt. Internal testing is unaffected either way,
but it changes what "ship it" looks like later and is better known now.

## App Store Connect — TestFlight

### These are ORG secrets, shared with ajar-family

Fleetwright and `ajar-family` are both in Apple team `2BPX4R682U` and **share
its certificate cap.** Apple caps distribution certificates per team, so if each
repo mints its own CI certificate they revoke each other's — and a revoked
certificate invalidates every provisioning profile bound to it. That is the exact
failure this arrangement exists to stop repeating.

So the credentials that are identical for both repos live **once**, as
organisation secrets on `TheTechNetwork` (visibility: *selected*, granted to
`ajar-family` and `Fleetwright`). Both repos' workflows read the same names:

| org secret | where it comes from |
|---|---|
| `ASC_ISSUER_ID` | App Store Connect → Users and Access → Integrations → App Store Connect API |
| `ASC_KEY_ID` | the key's ID, on the same page |
| `ASC_KEY_P8` | the **contents** of the `AuthKey_XXXX.p8` file (downloadable once). **Raw PEM, not base64** — the workflow does `printf '%s' "$ASC_KEY_P8" > AuthKey.p8`, so base64 would write a file that is not a key and fails at upload with nothing pointing at the cause |
| `APPLE_DIST_P12` | `base64 -w0 distribution.p12` — this IS base64 (it is binary) |
| `APPLE_DIST_P12_PASSWORD` | the `.p12` export password. Use a **hex** password: base64 can contain `/` and `+`, which get mangled between a GitHub secret and `security import -P` |

| org variable | where it comes from |
|---|---|
| `APPLE_TEAM_ID` | Membership details, a 10-character string (`2BPX4R682U`). A **variable**, not a secret — it is public — so the workflow reads `${{ vars.APPLE_TEAM_ID }}`. Unset, the iOS release **skips** with a warning naming it, rather than building for twenty minutes and failing at `xcodebuild archive` with a signing error. Setting a *secret* of this name sets the wrong slot and changes nothing |

The provisioning profile is the **one Apple credential that stays repo-level**:

| repo secret | where it comes from |
|---|---|
| `APPLE_PROVISIONING_PROFILE` | the App Store profile for `network.thetech.fleetwright`, base64. Bound to this bundle id and meaningless in any other repo, so it is not shared |

> **A repo secret SHADOWS an org secret of the same name.** If a stale
> repo-level copy of `ASC_KEY_ID` (etc.) is left behind, the workflow silently
> uses it instead of the org secret — so the org secret can be wrong and CI still
> passes, right up until the local copy drifts. After a green run on the org
> secrets, **delete the repo-level copies** of `ASC_KEY_ID`, `ASC_ISSUER_ID`,
> `ASC_KEY_P8`, `APPLE_DIST_P12`, `APPLE_DIST_P12_PASSWORD` and the
> `APPLE_TEAM_ID` variable. Keep only `APPLE_PROVISIONING_PROFILE`.

An API key rather than certificates in the repository — for the *upload*. That
part still holds: one secret, revocable from the web, no second repository of
secrets to look after.

**The signing identity is stored, though, and that was a correction.** The
original arrangement let `-allowProvisioningUpdates` create the certificate
too, which is fine on a developer's machine and wrong on CI: a runner is a new
machine with an empty keychain every time, so every release asked Apple for a
NEW distribution certificate. Apple caps them, and after a day of releases the
archive failed with *"Choose a certificate to revoke. Your account has reached
the maximum number of certificates."* The certificates it had made were also
worthless — their private keys lived on runners that no longer exist.

So: one certificate, exported once as a `.p12`, imported into a throwaway
keychain per job. As **org secrets** now (see above), because that one
certificate is shared with `ajar-family` — the whole point is that the team has
a single distribution certificate rather than one per repo racing to revoke each
other:

| org secret | what it is |
|---|---|
| `APPLE_DIST_P12` | `base64 -w0 distribution.p12` |
| `APPLE_DIST_P12_PASSWORD` | the export password. **Hex**, per the note above |

> **Do NOT create a new distribution certificate.** Reuse the existing shared
> one. Minting another consumes the team's cap and, once the cap is hit, forces a
> revocation that invalidates a profile somewhere — which is the bug this shared
> arrangement is fixing. If a profile has already been invalidated by a
> revocation, do not mint a cert to fix it: run the
> **iOS — recreate provisioning profile** workflow, which rebinds the profile to
> the certificates that are still valid.

No Mac is needed to make the `.p12` (only ever done once, to seed the shared
secret):

```sh
openssl req -new -newkey rsa:2048 -nodes -keyout distribution.key -out distribution.csr \
  -subj "/CN=Fleetwright Distribution/C=US"
# upload the .csr as an Apple Distribution certificate, download the .cer
openssl x509 -in distribution.cer -inform DER -out distribution.pem -outform PEM
openssl pkcs12 -export -legacy -inkey distribution.key -in distribution.pem -out distribution.p12
```

**`-legacy` is not optional.** OpenSSL 3 defaults to a SHA-256 MAC and AES-256-CBC,
which macOS cannot read — and `security import` reports that as *"MAC
verification failed (wrong password?)"*, which is a lie in the most expensive
direction. Check before uploading it; `MAC: sha1` is what you want:

```sh
openssl pkcs12 -in distribution.p12 -info -nokeys -passin pass:… 2>&1 | grep MAC:
```

Keep `distribution.key` and the `.p12`. Losing them means doing this again and
burning another certificate slot, which is the thing being avoided.

**The two version numbers come from build settings**, and the Info.plist
references them rather than carrying literals — `CFBundleShortVersionString:
$(MARKETING_VERSION)` and `CFBundleVersion: $(CURRENT_PROJECT_VERSION)`.
XcodeGen fills those keys in itself when they are absent, as fixed strings, and
a build setting cannot override a value already baked into the plist. The
symptom is quiet: TestFlight showed `1.0 (7)` while the project said 0.1.0 and
the archive was passing 48 on the command line.

**Internal TestFlight goes out on every commit to `main` that changes the app.**
The path filter runs the workflow for more than the app — the parity table
(`test/fixtures/parity/**`), `ios.yml` itself and the scripts its jobs run —
because each of those has to run the build and the unit tests. None of them is
in the binary. The `changes` job, first in the workflow, says what a run
touched, and its summary on the run says what was skipped and why:

| what changed | tests | TestFlight on a push to `main` |
|---|---|---|
| a file under `apps/ios` other than markdown | all of them, on the iPhone Duo when the image has one | uploads |
| `ios.yml` or a script its jobs run | all of them | skipped |
| only `test/fixtures/parity/**` | only the classes that read it (`PARITY_TESTS` in the workflow), on a plain iPhone, with no separate build step | skipped |

The narrowed run saves the Duo's four-to-six-minute boot and one of the two
builds; the tests are hosted in the app, so the app is still built once.
`test/parity-fixtures.test.js` fails when a Swift test reads the table and its
class is not on the list.

A pull request is compared with its merge base. A push is compared with the
last commit on `main` this workflow passed on — not with the push's `before`,
because a pending run on `main` is dropped when a newer one arrives, and its
app change must still reach testers and a full test run. Anything uncertain
runs everything and uploads: no run has passed yet, the last one is not in this
commit's history after a force push, the API or git did not answer, or
`changes` failed. A release and a manual run always do everything; run the
workflow by hand to upload a build `changes` skipped.

The build number is
`github.run_number`, because App Store Connect refuses a build number it has
already seen for a version — `project.yml`'s `CURRENT_PROJECT_VERSION: "1"`
would have allowed exactly one upload, ever. The *version* still comes from
`MARKETING_VERSION`, so bump that in `project.yml` when you want a new one.

Internal testers need no review, so this costs a macOS build and nothing else.
External testing still wants a published release, which is where a decision
belongs.

### Builds reach internal testers by themselves

`tools/testflight-distribute.mjs` runs after the upload: it waits for the build
to finish processing, finds the beta group, and adds the build to it. Testers
are notified by App Store Connect as usual.

| audience | when | what happens |
|---|---|---|
| **internal** | every commit to `main` that changes the app (above) | assigned to the internal group, available immediately |
| **external** | any **published GitHub release**, prereleases included | assigned to the external group, then submitted for Beta App Review |
| **the App Store** | only a **full release** (prerelease box clear) | App Store version created, build attached, submitted for App Review |

External is not every commit on purpose. Those testers are the public, Apple
reviews the first build, and a release is a decision somebody made — which is
the right shape for a delivery real people install.

The prerelease box is the whole staging mechanism: mark a release as a
prerelease and it stops at external TestFlight; publish one with the box clear
and the same pipeline goes all the way to the store. One flag, GitHub's own,
meaning exactly what it says. Unticking the box on an existing release does
**not** promote it — the workflow fires on `published`, and an edit is not a
publish. Promotion is a new release, which also gets a new build number, which
is what App Store Connect requires anyway.

**Turn on automatic distribution for the internal group as well.** TestFlight →
Internal Testing → the group → *Automatic distribution*. It is not redundant
with the script: Apple applies it whenever processing finishes, with no runner
waiting, and processing has no deadline — the first build of a new app took
longer than 20 minutes and the job that was waiting for it timed out. The
script gets there first when processing is quick, and sets "What to Test",
which the checkbox cannot do. The checkbox catches everything else.

A slow queue is a **warning, not a failure**. The upload is the delivery this
pipeline is responsible for; how long Apple takes afterwards is not something a
run can influence or should be judged on, and a job that goes red when it
worked is how people learn to ignore red.

The script **submits** for review and stops. Review takes hours to a day, and
waiting would mean holding a runner open for a decision no amount of polling
influences. A build already submitted is not an error either — a re-run of a
release should be idempotent rather than red.

Two things it needs that this repository cannot create:

- **The groups themselves** — TestFlight → Internal Testing → **+**, and
  External Testing → **+**. Their names go in two repository *variables*:

  | variable | example |
  |---|---|
  | `INTERNAL_BETA_GROUP_NAME` | `Internal Testers` |
  | `EXTERNAL_BETA_GROUP_NAME` | `External Testers` |

  Either unset means "the first group of that kind", which is right while
  there is exactly one. One variable per audience rather than one shared name,
  because a rename later is the change that leaves a variable unset somewhere —
  and unset here is not an error, it is a silent fallback.
- **Testers in it.** Internal testers are people with an App Store Connect
  role, up to 100, and they need no review.

There is a checkbox in App Store Connect that does the same thing — automatic
distribution on the group. It works. This is in a file that can be reviewed and
that does not quietly stop applying when a group is renamed.

Export compliance is answered in the bundle (`ITSAppUsesNonExemptEncryption:
false`, correct because the app uses HTTPS and nothing else), so builds do not
stop at "Missing Compliance" — which would otherwise leave a build that looks
delivered and reaches nobody.

### The App Store — production on a full release

`tools/appstore-release.mjs` runs on a full release (prerelease box clear),
after the same upload the TestFlight jobs use. It waits for the build to
process, creates the App Store version — named by the build's own version
train, i.e. `MARKETING_VERSION` at the tagged commit, read back from the build
so the two cannot drift — attaches the build, carries the release body over as
"What's New in This Version", and submits the version for App Review.

`releaseType` is **AFTER_APPROVAL**: when Apple approves, it is live. The same
choice as not defaulting `PLAY_ROLLOUT` — a shipment the pipeline cannot
finish is a shipment it should not start, and "approved but waiting for a
click nobody knows they owe" is that in different clothes. A phased release,
if ever wanted, is a checkbox on the version in App Store Connect and does not
change this job.

Re-runs are safe, and are the recovery for everything slow or rejected:

- build still processing after 45 minutes → **warning, green**, re-run later;
- version exists and is editable (including **rejected** — fix, publish a new
  release or re-run) → reused, newest build attached;
- a version is in preparation **under another name** — the `1.0` App Store
  Connect makes with the app record, or a rejected earlier release after a
  `MARKETING_VERSION` bump — → renamed to this build's version and reused.
  Apple allows one version in preparation per platform, so a second one is
  refused with a generic 409; this is the case it hides;
- version already waiting for or in review → says so, green, done;
- version already **on the store** → the one real refusal: bump
  `MARKETING_VERSION` in `apps/ios/project.yml` and publish a new release.

**The first submission fails until the listing exists**, and that is Apple
naming decisions no API should make. Once, by hand, in App Store Connect, on
the version page:

| | |
|---|---|
| Description, promotional text, keywords, support URL, copyright, privacy policy URL | **applied from [`store-listing.md`](../apps/store-listing.md)** on every full release |
| Screenshots | **taken on a macOS runner and uploaded** on every full release: the `store screenshots` job runs `./scripts/ios-screenshots.sh` for the three display types App Store Connect asks for (`APP_IPHONE_67`, `APP_IPHONE_61`, `APP_IPAD_PRO_3GEN_129`), keeps them as the run artifact `ios-screenshots`, and fails rather than going green when not one picture was taken (each simulator runs on the newest iOS runtime that lists its device, since the Xcode 27 image's last runtime runs only the iPhone Duo and cost 0.4.16 and 0.4.17 their pictures). Taking them has a 45-minute wall of its own inside the job's 55, so the sizes finished before a hung simulator are still uploaded; a pull request that changes `scripts/ios-screenshots.sh` or the app's `Screenshots.swift` runs the same job, so a change to it is not first run by a release. The submission attaches them before submitting, for a display type that has none or holds a size Apple would refuse (those are deleted first; `SCREENSHOTS_FORCE=true` replaces the rest). Committed ones under `apps/ios/store/screenshots/` win, for when you want different shots |
| App Review contact | **from four secrets**, set once: `ASC_REVIEW_FIRST_NAME`, `ASC_REVIEW_LAST_NAME`, `ASC_REVIEW_PHONE`, `ASC_REVIEW_EMAIL`. Without them the job warns and Apple holds the version until the contact is typed |
| App Review notes | **written by the job on every submission** (`REVIEW_NOTES` in `tools/appstore-release.mjs`): there is no username-and-password login and no demo account to give, "Look around the demo fleet" on the first screen is the way in, and Sign in with Apple is for a fleet of your own. Apple's automated pass stopped 0.4.15 as "submitted without a demo account" because these were empty and the demo-account box was unticked; the notes are the answer it reads |
| App Privacy | same answers as Play's data safety form, and from the same single source: [`store-listing.md`](../apps/store-listing.md)'s "Data safety" section (email address collected, linked, app functionality) |
| Age rating | the questionnaire; utility, no user-generated content → 4+ |
| Category | Developer Tools |
| Pricing and availability | free, all territories — set once, outlives versions |

After a rejection the version drops back to editable: address the review
notes, then re-run the job (same build) or publish a fresh release (new
build). Nothing needs to be re-typed — the listing fields persist across
versions.

**The job is red when Apple will not take the version**, and the log carries
Apple's reason. It used to accept any 409 from the submission as "already
submitted" and go green: the first release of a new app printed that, with
the version refused for a missing description and no screenshots, and nobody
knew until App Store Connect was opened. Likewise a first version refuses
"What's New" (there is nothing it is newer than), and since the notes travel
in one PATCH with the description, that refusal is retried without them
rather than dropping the description too.

### The app icon is generated

`tools/make-app-icon.py` writes `Assets.xcassets/AppIcon.appiconset/icon-1024.png`
from ~30 lines of geometry, stdlib only. Editing the icon means editing numbers
rather than tracking down whoever has the source file, and the PNG is committed
so no build step depends on running it.

It is deliberately **opaque RGB with no alpha channel** — App Store Connect
rejects an icon with transparency, and says so unhelpfully. One 1024×1024 image
is enough; Xcode derives every other size at build time.

### The first upload will fail without these

Both errors from a real attempt, and neither is fixable in this repository:

```
error: exportArchive Cloud signing permission error
error: exportArchive No profiles for 'network.thetech.fleetwright' were found
```

1. **Register the App ID.** Developer portal → Certificates, Identifiers &
   Profiles → Identifiers → `network.thetech.fleetwright`, with **Push
   Notifications** enabled. There is no profile to find until the identifier
   exists, and enabling push later means re-issuing the profile.
2. **The API key needs App Manager or Admin.** Cloud signing —
   `-allowProvisioningUpdates`, which is how CI signs without certificates in
   the repo — creates certificates and profiles on demand, and a **Developer**
   role key is not allowed to. That is what "Cloud signing permission error"
   means. Users and Access → Integrations → App Store Connect API.
3. **Create the app record** (below).

Three things to do once in App Store Connect before the first upload, because
none of them can be automated:

| | |
|---|---|
| Bundle id | `network.thetech.fleetwright` |
| App name | **Fleetwright** — must be unique across the whole App Store, which is what "Agent Fleet" fell foul of |
| SKU | `network.thetech.fleetwright` — the bundle id reused. Internal only, never shown, and never changeable |

The bundle id is reverse-DNS of a domain you actually control, which
`dev.agentfleet.app` was not. The SKU is arbitrary but permanent; reusing the
bundle id means there is one string to remember rather than two, and no chance
of the two drifting into looking like different apps.

## Firebase — push notifications

Not a CI secret. It goes to whichever coordinator is running:

```sh
# on Cloudflare — JSON or base64, either works; wrangler reads stdin
cd worker && npx wrangler secret put FLEETWRIGHT_FCM_SERVICE_ACCOUNT < service-account.json
```

(A box used to be the other place this could go, base64'd into a systemd
EnvironmentFile. No box runs a coordinator any more —
[`auth-and-join.md`](./auth-and-join.md).)

Firebase console → Project settings → Service accounts → Generate new private
key. See [`push.md`](./push.md) — including the newline mangling that catches
everyone.

`google-services.json` lives in `apps/android/app/` and is **committed,
deliberately** — it is not a secret (it ships inside every APK) and treating it
as one would mean a repository nobody else can build; `apps/android/README.md`
carries the argument, including why gitignoring it would have been a silent
push failure.

## Code scanning — one setting, and it is not a secret

`codeql.yml` needs no secrets, but it **does** need GitHub's *default setup* for
code scanning turned off, because the two cannot both upload results:

> Settings → Code security → Code scanning → CodeQL analysis → **Disable**

Until that is done, this workflow builds everything correctly and then fails at
the upload with *"CodeQL analyses from advanced configurations cannot be
processed when the default setup is enabled"*.

### Why there is a workflow at all

Default setup ran `autobuild`, and autobuild failed on both compiled languages
on every run:

```
java   ERROR: Could not detect a suitable build command for the source checkout.
swift  ERRO [no-project-found] `autobuild` detected neither an Xcode project or
       workspace, nor a Swift package
```

Neither is a broken build. Autobuild looks at the repository root, and

* the Gradle build is at `apps/android`, not the root — there is no
  `settings.gradle` for it to find;
* there is no `.xcodeproj` **anywhere in the repository**. It is generated from
  `apps/ios/project.yml` by XcodeGen and gitignored, so there is nothing on disk
  to detect until `xcodegen generate` has run.

A compiled language only enters a CodeQL database if the extractor watches a
real compiler run, so `codeql.yml` uses `build-mode: manual` and the same build
commands `android.yml` and `ios.yml` already use. `javascript-typescript` and
`actions` are analysed too — turning off default setup would otherwise stop
scanning the ~50 `.js` files under `src/`, `worker/` and `bin/`, which are the
part of this repository that faces the network.

Two flags in the Android build are load-bearing and easy to remove by accident.
`--no-daemon`, because a Gradle daemon compiles in a process the tracer never
attached to; `--no-build-cache`, because a restored cache entry makes
`compileDebugKotlin` come out `FROM-CACHE` and a task that does not run compiles
nothing. Both mistakes produce a **green run with an empty database**, which is
worse than a red one.

## Trivy, beside Renovate

> We should use trivy side by side with renovate

Renovate moves a version forward and says nothing about the ones it has not
moved. `trivy.yml` says which of what is here **now** has a published
vulnerability, which Containerfile is written a way Trivy's checks object to,
and whether anybody committed a secret. The two do not talk to each other.
Where they meet is one line in `renovate.json`, `osvVulnerabilityAlerts`:
Renovate reads OSV and opens a fix for a *direct* npm or Maven dependency
that has an advisory, with no soak (`vulnerabilityAlerts`). What that leaves
is what Renovate cannot see and Trivy can: a dependency of a dependency, a
package in an image, a Containerfile, a secret.

### What is scanned, and what is not

| | what Trivy reads | on |
|---|---|---|
| `repository` | `package-lock.json`, `worker/package-lock.json`, `push-relay/package-lock.json`, development dependencies included; `sandbox/Containerfile`, `sandbox/egress/Containerfile`, `sandbox/machine/Containerfile` and `worker/Containerfile`, by the Dockerfile checks compiled into the pinned binary; every tracked file, for a secret | every PR, merge-queue run, push to `main`, and daily |
| `image (session)` | the session image with a browser and both engines, which holds every package the other three variants do: Debian's packages, npm's, the Go binaries | a PR that changes `sandbox/` (built from its tree); daily, the image **as published** on GHCR, which `sandbox.yml` rebuilds every Monday before this run ([below](#the-weekly-rebuild-of-the-session-image)) |
| `image (egress)`, `(coordinator)`, `(machine)` | the same, for the egress proxy, the coordinator's container and the machine image | a PR whose files go into one; daily, built from `main` |

Left out, because Trivy has nothing to read:

- **The Android app's Gradle dependencies.** Trivy reads `gradle.lockfile` and
  there is none. Turning on Gradle's dependency locking and committing the
  lockfile would bring them in (Renovate can keep such a file current); that is
  a change to the app's build, so it is its own pull request. Until then
  `osvVulnerabilityAlerts` covers the direct ones.
- **The iOS app's Swift packages.** Trivy reads `Package.resolved`, which
  Xcode writes beside the project XcodeGen generates, and neither is
  committed. Three packages, pinned exactly in `apps/ios/project.yml`;
  nothing here or in Renovate checks them against an advisory.
- **The edge router's disk image**, which is FreeBSD (OPNsense), and the
  cloud images a VM is made from: not ours, pinned by digest, patched by
  their vendors.
- **The workflows.** Trivy has no checks for GitHub Actions; CodeQL's
  `actions` analysis reads them (`codeql.yml`). Trivy's secret scan does.
- `xo-plugin/`, which has a `package.json` with no dependencies.

### What fails a pull request

A finding that is **critical or high, has a fix, and was not there before the
pull request.** Everything else is reported and blocks nothing.

Trivy cannot say "introduced by this pull request". So the `repository` job
scans twice against one copy of the database, the commit the pull request is
merged onto and then the merge, and subtracts. A finding is the same finding
when the file, the rule and the package at its version are the same (for a
misconfiguration its sentence, for a secret the matched line), never a line
number. Each scan takes about a second.

- A package the pull request moves to another version that is still
  vulnerable counts as new: the pull request is touching it, and the fix is
  one version further.
- A misconfiguration or a committed secret is always "has a fix": it is in a
  file the pull request is editing.
- **No image fails anything.** What is in an image is what Debian served on
  the day it was built, not what the pull request wrote; and a bump of
  Claude Code that brings a vulnerable package inside it is not something a
  version of ours can fix.
- **The daily run fails for no finding.** Its findings are under *Security →
  Code scanning*, tool *Trivy*, and in the run's summary.

That makes "new since the base" the baseline, and it is why turning this on
blocked nobody on its first day: the eight critical and high findings `main`
had were all there before every pull request. **The price is that a finding
already on `main` never fails anything.** It is an open alert, and a person
or Renovate closes it.

GitHub puts a check of its own on a pull request, *Code scanning results /
Trivy*, which goes red for a new alert at or above the level set under
*Settings → Code security → Code scanning → Protection rules*. It is a
second opinion with its own threshold (it does not ask whether there is a
fix) and it is not the gate. The gate is **`Trivy passed`**, which is
`if: always()` over the jobs above like the two in
[The merge gate](#the-merge-gate), and can be required the same way. It is
not required by anything in the repository; that is a ruleset, and yours to
turn on.

A job here can also be red for something that is not a finding, and then it
says which: an image that did not build (`image`), a database neither
registry would serve, a scan that could not be uploaded (`report`). Those are
"cannot tell", and are not reported as "nothing found".

### Accepting a finding

In [`.trivyignore.yaml`](../.trivyignore.yaml), in the pull request that needs
it, where a reviewer sees it:

```yaml
vulnerabilities:
  - id: CVE-2026-00000
    purls:
      - pkg:npm/example@1.2.3
    expired_at: 2027-03-01
    statement: Only reached from the test suite; the fix is a major we take in March.
```

Every entry needs a reason (`statement`), the day it lapses (`expired_at`),
and the files (`paths`) or, for a vulnerability, the packages (`purls`) it is
accepted for. `test/trivy.test.js` fails an entry without all three, so there
is no way to accept an id everywhere and for good. Trivy stops honouring an
entry on its date and reports the finding again. The same file is read for
the images.

An alert can also be dismissed under *Security → Code scanning*, which stops
it being shown and changes nothing a pull request is failed for.

### How Trivy gets here, and how its pin moves

In March 2026 the tags of `aquasecurity/trivy-action` and
`aquasecurity/setup-trivy` were moved to commits that stole the secrets of
every workflow that ran them, and a malicious Trivy v0.69.4 was published as
a release, with packages and images, for about three hours
([GHSA-69fq-xp46-6x23](https://github.com/aquasecurity/trivy/security/advisories/GHSA-69fq-xp46-6x23),
CVE-2026-33634). So:

- **No action of Aqua's.** `node scripts/trivy.mjs install` downloads one
  archive from the release named by `TRIVY_VERSION` and refuses it unless its
  SHA-256 is `TRIVY_SHA256`, before anything is unpacked.
- **Renovate moves the version** (`github-releases`, never automerged) once
  the release is three days old, which a release pulled within hours never
  is. `renovate-pin.yml` then runs `scripts/pin-trivy.mjs`, which writes the
  digest from the release's own checksum file after checking three dates
  again (the release's, the archive's and the checksum file's) and that
  GitHub's own digest of the archive agrees. Until that commit is on the
  pull request, `test/trivy.test.js` and `trivy.yml`'s first step are red.
- **Every action in `trivy.yml` is GitHub's own, named by commit**, with the
  version in a comment that Renovate moves with it.
- **No job that runs Trivy can write anything or is given a token**; the
  upload is a job of its own that never has the binary. The workflow reads no
  secret, so a fork's pull request runs it unchanged, less the upload.
- **The database** is pulled from `mirror.gcr.io/aquasec/trivy-db`, then
  `ghcr.io/aquasecurity/trivy-db`, named in `scripts/trivy.mjs` and not left
  to Trivy's default. It is two gigabytes, rebuilt upstream every six hours,
  and cannot usefully be pinned: it is data the scanner reads, not code it
  runs. The daily run saves it to the Actions cache and deletes the copy
  before; other runs restore it, and Trivy fetches a new one itself once the
  copy is past the day it says it is good for. The misconfiguration checks
  are code, so those are the
  ones inside the pinned binary and none is downloaded (Trivy logs that as an
  error on every run; it is the intent).

To scan locally: `node scripts/trivy.mjs install /tmp/trivy`, then
`TRIVY=/tmp/trivy/trivy node scripts/trivy.mjs repository /tmp/out` (Linux,
x86-64).

### Nothing to turn on, and two things that are yours

Code scanning is already on for `codeql.yml`, and this needs no secret.

- **Requiring `Trivy passed`** is a ruleset (*Settings → Rules*), as for the
  two checks in [The merge gate](#the-merge-gate).
- **Dependabot alerts** (*Settings → Advanced Security*) are what Renovate's
  `vulnerabilityAlerts` reads for dependencies of dependencies. Whether they
  are on cannot be seen from inside the repository. `osvVulnerabilityAlerts`
  does not need them.

## The weekly rebuild of the session image

> rebuild and publish the session image and add the weekly rebuild

`sandbox.yml` used to build only when `sandbox/` changed, and from a layer
cache, so a layer was rebuilt only by a commit that changed it or a layer
above it. Nothing reinstalled a Debian package because Debian had fixed it.
On 19 December 2026 Trivy read the image
published four days earlier and found 171 critical or high findings Debian
had already fixed, 165 of them in Chromium. The run that had published it
built all four variants in six seconds each.

Every Monday at 03:47 UTC, and whenever it is run by hand, the workflow now
builds all four variants on both architectures **with no cache and the base
image pulled**, runs them, and gives them their names. A push to `main` that
changes `sandbox/` still builds from the cache: it is about what the commit
changed, and it starts from the layers the last weekly run left, so its
packages are as old as that run and no older.

The cache is GitHub's to drop: it keeps ten gigabytes for the repository and
drops what has not been read in a week. A push that finds no cache rebuilds
everything. That is what the push of 20 December 2026 did (its four builds
took one to two minutes each, not six seconds, and what it published has
that day's packages), which made the image current by accident, and is not
something to count on.

| on | built | published |
|---|---|---|
| pull request | from the cache; `smoke` builds copies of its own | nothing |
| push to `main` touching `sandbox/` | from the cache, so only the changed layers are new | once `smoke` has run those digests |
| Monday 03:47 UTC | fresh: no cache, base image pulled; the cache is then rewritten | once `smoke` has run those digests |
| by hand (`workflow_dispatch`) | fresh, the same | the same; from a branch other than `main` it publishes only the `sha-…` names, never `latest` |

### What gets a name is what was run

`image` pushes each variant untagged, by digest. `smoke` pulls its
architecture's four by digest and runs them. `publish` is handed the digests
by `smoke`, in an artifact each leg uploads as its last step, and names
those. A check that fails on either architecture, for any variant, leaves
every name where it was: boxes keep last week's image.

Before this, `smoke` built copies of its own and `image` published what the
cache held. Three of the smoke's four were built by a plain `docker build`
on a new runner, so the smoke started that day's Chromium and the registry
was handed a Chromium from weeks before that nothing had started. That was
true of pushes too, and is fixed for them the same way.

All four variants are started on both architectures; none is published
unrun. They are not all asked the same things: the sign-in, Codex's sandbox,
the egress probe and OpenCode's answers are asked of `engines` and not again
of `web-engines`, which installs its engines with the same steps at the same
pins.

### What a rebuild moves, and what it cannot

Read from the Containerfile and from each pinned package's own manifest.

**Moves:**

- every Debian package an `apt-get install` line names: Chromium and its
  fonts, bubblewrap, Python, git, curl and the rest. None is pinned to a
  version, so none can ask for a version Debian has since dropped, which is
  what would fail a fresh build.
- `debian:13-slim`, as Docker Hub has it that morning. **No line runs
  `apt-get upgrade`**, so a package that came with the base image (libc,
  OpenSSL's libraries, `shadow`) moves when that image is rebuilt upstream,
  not on the day Debian publishes the fix. The **Behind** column says how
  many packages are waiting; it is a count, and fails nothing.
- Node.js, to the newest release of the major `NODE_MAJOR` names, and `gh`,
  to GitHub's newest. Neither has a version pin, and Renovate moves neither.
  A finding inside `gh` goes when GitHub ships a build without it, and not
  before.
- on `web` and `web-engines`, the Python packages `reverse-api-engineer`
  depends on. It is pinned; its 21 requirements are all `>=`.

**Cannot move:** Claude Code, Codex and OpenCode. Each is an `ARG` in the
Containerfile that Renovate moves in a commit, and each depends on nothing
but its own binary at exactly its own version. Nor `reverse-api-engineer`
itself, the Playwright it names (exact, as are that package's two
dependencies), the Node major, the Debian release, or any script of ours. A
weekly rebuild never changes an engine.

### How a box gets it

A name moving on GHCR changes nothing on a box by itself. As the code is:

- **`/update`** pulls the image the box is set to and says whether it moved
  (`refreshSandboxImageStep`), on a checkout and on a packaged box alike, and
  not with `--check`. This is how a box gets Monday's image.
- A box with no image pulls one at install, or when its first session starts.
- **No timer, unless the box asks for one.** `FLEETWRIGHT_SANDBOX_REFRESH_MS`
  is 0 by default; set, the box pulls when it makes a new session's volume,
  at most once in that interval.
- A session already running keeps the image it started on. A box set to a
  digest, or to an image it builds itself (`localhost/…`), is not moved.

`/updates` shows the start of the digest a box holds ("currently
`8df1d02b8d9c`"). On the Podman this was read on (4.9) that is the digest of
the name itself, the first one the run's summary lists for it.

### Checking a run, without anybody's laptop

The `publish` job's summary lists each name with the digest the registry
answers for it, its two halves as the registry lists them, whether each half
is the manifest `smoke` pulled and started (**Run**), and what `smoke` read
out of that image: the Debian point release, the versions of Chromium, `gh`
and Node.js, and **Behind**. The job is red if a name points at anything
`smoke` did not record.

Then Trivy. Its daily run (08:23 UTC) pulls `:web-engines` from GHCR and
scans it as published, so Monday's scan is of the image this run made, and
any day's is of what boxes are being handed. The findings are in that run's
summary and under *Security → Code scanning*, category `trivy-session`:
alerts a rebuild cleared close on that scan. To see it sooner, run `Trivy`
by hand.

### When the weekly run fails

Nothing was published, and boxes keep the image they had. Then:

- **`image` failed.** A package or a download was not there: read the build's
  log, and run the workflow again by hand (*Actions → Sandbox image → Run
  workflow*, on `main`) once it is.
- **`smoke` failed.** Something Debian, nodesource or GitHub served this
  week does not run: the step's name says what. The images it failed are in
  the registry by digest and under no name. **The layer cache now holds
  those layers**, so a push that changes `sandbox/` builds from them and
  fails the same check until the cause is dealt with: by the package's next
  release and another run by hand, or by a commit to the Containerfile
  holding that package back, which is a decision and yours.
- **It shows as cancelled.** It shares a queue with pushes to `main` so that
  two runs never name `latest` in the wrong order, and GitHub keeps one run
  waiting in a queue: a second push while it waited replaced it. Run it by
  hand.
- **It passed and a session is worse for it.** The summary of the run before
  has last week's digest for each name. Putting a name back on it is one
  command for somebody signed in to GHCR with `write:packages`:
  `docker buildx imagetools create -t ghcr.io/<owner>/fleetwright-session:latest ghcr.io/<owner>/fleetwright-session@sha256:<last week's>`,
  then `/update` on the boxes. Nothing here does that for you, and it has
  not yet been needed or run.

## apt — a signed repository on a Worker

`apt-repo.yml` publishes the stable releases whose rollout is complete to
`https://fleet-apt.thetech.network`, signed, as the `stable` suite, and the
newest builds of main as the `rolling` suite, on every merge. `docs/packaging.md`,
"Stable releases through apt", says why stable carries only those, and "A
rolling suite for machine images" what the other is for. Without the signing key or the Cloudflare
token it skips with a notice, like every other secret-dependent job here.

**A Worker, `fleetwright-apt` (`apt/`), not Pages.** A deb is about 29 MB,
and both Pages and Workers static assets cap a file at 25 MiB. So the Worker
serves the signed metadata (`dists/`, the public key) as assets, and streams
`pool/<tag>/<file>.deb` itself: from Cloudflare's cache when it has it, and
otherwise from that release's GitHub asset, storing it on the way through. A
streamed response has no 25 MiB cap, and the cache is what keeps a fleet
updating at once from being a fleet of downloads from GitHub. Each data centre
asks GitHub once; a tag's deb is reproducible, so it is cached for good, and a
failure is never cached. apt checks each deb against the sha256 in the signed
`Packages` file, so the cache carries no trust: a tampered file is refused as a
hash mismatch. Only the exact shape the builder writes is fetched, so the
Worker is not a proxy for anything else. Every `apt update` and every download
(hit or miss) is a log line in Workers observability.

**It is its own workflow, and not a job in `host-release.yml`**, because
`host-release.yml` needs no secrets, which this table promises, and this one
needs two. It runs on `workflow_run`, so it deploys from main's context and
the `production` environment's secrets are available.

**It keeps no state.** Every run lists the newest published, non-prerelease
releases, reads each one's attached `manifest.json`, and takes the debs of the
three newest whose `rollout` is 1. Widening a rollout to 100% therefore needs a
run *after* the manifest says so: re-run that release's Host release build,
which re-attaches the manifest and then triggers this, or run this workflow by
hand. Running it again is always safe.

### Once, by hand

1. **Cloudflare**: nothing new. It deploys with the `CLOUDFLARE_API_TOKEN` and
   `CLOUDFLARE_ACCOUNT_ID` the coordinator already uses, and `custom_domain`
   creates `fleet-apt.thetech.network` on the same zone as `fleet.thetech.network`.
   To serve it somewhere else, change the one `pattern` in `apt/wrangler.toml`
   and the address in the README.
2. **The key.** Ed25519, signing only, no passphrase, because CI cannot type
   one. Made on a machine you trust, and the secret half goes straight into the
   repository secret and nowhere else:

   ```sh
   export GNUPGHOME="$(mktemp -d)"
   gpg --batch --passphrase '' --quick-gen-key "Fleetwright apt <you@example.com>" ed25519 sign never
   gpg --list-keys --with-colons | awk -F: '/^fpr/ {print $10; exit}'   # the fingerprint: publish it
   gpg --armor --export-secret-keys > apt-signing-key.asc
   ```

   Paste `apt-signing-key.asc` as the secret **`APT_SIGNING_KEY`**, then
   `rm -rf "$GNUPGHOME" apt-signing-key.asc`. Keep a copy offline if you want
   to be able to re-sign after the secret is lost: a new key means every box
   has to fetch the new public half by hand, which is the one thing apt
   cannot tell them about.
3. **Run it**: Actions → apt repository → Run workflow. It fails loudly if no
   stable release has debs attached yet. The first release after this change
   is the first one that will have them.

**Publish the fingerprint** somewhere that is not the apt domain, such as the
README or the release notes. The key a box first fetches comes from the same
host as the packages, and the fingerprint is how somebody checks it.

**No expiry, on purpose.** apt checks a signature against the copy of the key
in each box's own keyring, and that copy carries the expiry it was fetched
with. So extending a key later does not reach a single box: every one of them
would stop updating on the old date until somebody fetched the key again by
hand, which is the exact failure a remote fleet cannot recover from on its
own. A key that leaks is revoked and replaced, which needs every box touched
either way.

## Permissions

Every workflow declares a top-level `permissions:` block, and `ci.yml` fails the
build if one does not. Without a block a workflow inherits the repository-wide
default — a setting in the web UI, invisible in the diff — so the token a step
receives is decided somewhere nobody reviewing that step will look.

The floor is `contents: read`. The jobs that raise their own:

| job | | why |
|---|---|---|
| `android.yml` — `release` | `contents: write` | `gh release upload` attaches the APK to the release |
| `codeql.yml` — all three | `security-events: write` | uploading results is the point of the workflow |
| `host-release.yml` — attach | `contents: write` | uploads the host tarball and manifest to the release |
| `host-release.yml` — attach-deb | `contents: write` | uploads the debs to the release |
| `apt-repo.yml` — publish | `contents: read` | reads releases; deploys the apt Worker with the Cloudflare token |
| `sandbox.yml` | `packages: write` | pushes the session image to GHCR by digest (`image`) and names it (`publish`) |
| `sandbox.yml` — `smoke` | `packages: read` | pulls, by digest, the images it runs; it pushes nothing |
| `image-size.yml` — `changes`, `comment` | `pull-requests: write` | writes and edits the one size comment on the pull request; a fork's pull request gets a token that cannot, and the table is then only in the job's summary |
| `ios.yml`, `mac-host.yml`, `codeql.yml` — `changes` | `actions: read` | lists the workflow's own runs on `main`, to compare a push with the last commit it passed on |
| `renovate-pin.yml` | `contents: read`, `pull-requests: read` | lists Renovate's open pull requests; the push uses `RENOVATE_PIN_TOKEN`, not the workflow token (below) |
| `trivy.yml` — `report` | `security-events: write` | uploads the scans to code scanning. The jobs that run Trivy hold `contents: read` and no token; this one holds the permission and no Trivy (`test/trivy.test.js`) |
| `trivy.yml` — `prune` | `actions: write` | deletes every saved copy of Trivy's database from the Actions cache but the newest, daily |

## Renovate pins itself

Renovate moves a name and cannot write what follows from it: a cloud image's
address, digest and sizes, the edge router image's pin from its release's
manifest, the guest agent's file, the Xen Orchestra installer's `base` and
file digests, the SHA-256 of Homebrew's installer script, the Gradle
wrapper's `distributionSha256Sum`, the SHA-256 of the Trivy release CI
downloads
([dependencies.md](dependencies.md), *Everything else that is downloaded*).
The last is a built-in manager's: Renovate writes that checksum only where
its host allows `gradleWrapper` in `allowedUnsafeExecutions`, an option
`renovate.json` cannot set, and the hosted app does not.
`renovate-pin.yml` runs every `scripts/pin-*.mjs` on
Renovate's branch when its pull request opens or moves, and once a day over
every open one, and pushes what they write as `github-actions[bot]`.
`renovate.json` names that address in `gitIgnoredAuthors`, so Renovate still
rebases the branch when main moves; the rebase drops the pin and the workflow
writes it again.

| secret | where it comes from |
|---|---|
| `RENOVATE_PIN_TOKEN` | github.com → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate: this repository only, **Contents: Read and write**, nothing else |

**It is not the workflow token on purpose.** A push made with `github.token`
starts no workflow, by GitHub's rule against runs that trigger themselves, so
CI would never run on the commit that makes the pull request right and the
checks would stay the red ones from Renovate's commit. A fine-grained token
scoped to one repository and one permission is the smallest thing that can push
a commit CI sees. Without the secret the job fails and names it; nothing is
pushed that nothing will check.

The three-day soak comes first, in Renovate: every name it moves here is read
from a datasource that dates it (the two installers' commits through
`github-digest`), and `renovate.json` requires that date, so no branch or pull
request exists until the name is three days old. Until then the update waits
under the Dependency Dashboard's *Pending Status Checks*, where it can also be
forced. A pin script can still refuse: a build whose checksum file is younger
than three days, a guest agent that will not run on an image here. Then the
job is red with the script's own sentence, which for a soak says when it can
run; the daily run picks it up the morning after.

## What to set up first

1. **Nothing.** Open a PR and the iOS build, the Android debug APK, the Worker
   bundle check and CodeQL all run. That alone verifies the thing that has never
   been verified.
2. **Cloudflare**, two secrets — the coordinator deploys on merge to main and
   the phone has something to talk to.
3. **Firebase**, when you want notifications to actually arrive.
4. **Apple and Android signing**, when you want TestFlight and a signed APK.
5. **The apt signing key**, when you want `apt install fleetwright` to work.

## iOS signing: nothing is minted at build time

An ephemeral runner has an empty keychain. `-allowProvisioningUpdates` reacts
to that by asking Apple for whatever is missing — which is fine once and fatal
on the fiftieth run:

```
error: Choose a certificate to revoke. Your account has reached the
       maximum number of certificates.
error: No profiles for 'network.thetech.fleetwright' were found:
       ... any iOS App Development provisioning profiles ...
```

**The second line is the tell.** An archive should never be looking for a
*development* profile. `CODE_SIGN_STYLE=Automatic` let Xcode choose the
identity and it chose Apple Development, so the Apple **Distribution**
certificate the workflow had just imported did not satisfy it — and the build
went and asked Apple for a development certificate instead. Every run. Until
the account filled up.

Importing the certificate was a real fix for a real bug and it did not fix
this one, because it addressed *which* assets exist rather than *whether the
build is allowed to create them*.

So both halves are now nailed down:

| | |
|---|---|
| `CODE_SIGN_STYLE=Manual` | nothing is chosen at build time |
| `CODE_SIGN_IDENTITY="Apple Distribution"` | and it is the identity we imported |
| `PROVISIONING_PROFILE_SPECIFIER` | read out of the profile, never typed twice |
| no `-allowProvisioningUpdates` | nothing **can** be minted, on archive or export |

The worst case is now a build that fails, rather than a build that fails **and**
leaves the account one certificate closer to unusable.

### Three secrets, and the job skips without all three

`ASC_KEY_P8` (org), `APPLE_DIST_P12` (org), `APPLE_PROVISIONING_PROFILE` (repo).
The gate used to check only the first and fall back to automatic signing for
the rest — which is precisely the fallback that burned the certificates.
Skipping costs a release; minting costs the ability to release at all, and
takes a trip to the developer portal to undo.

### Making the profile

Once, in the developer portal — Certificates, Identifiers & Profiles →
Profiles → **App Store Connect** distribution, for `network.thetech.fleetwright`,
signed by the same certificate that is in `APPLE_DIST_P12`. Download it
and:

```sh
base64 -i Fleetwright_App_Store.mobileprovision | pbcopy   # → APPLE_PROVISIONING_PROFILE
```

The workflow prints the profile's name, app id and **expiry** on every run.
Profiles expire after a year, and an expired one fails with a message about
identities rather than about dates — so the date is printed where it will be
read.

### When a revoked certificate invalidates the profile

A profile names the specific distribution certificates it trusts, and it is
**immutable** — the App Store Connect API has create and delete, no edit. So when
a distribution certificate is revoked (freeing a slot in the team's shared cap),
every profile bound to it turns INVALID, and signing fails with the same "No
profiles for 'network.thetech.fleetwright' were found" as a missing profile.

Do **not** fix this by minting a new certificate — that is what fills the cap.
Instead run **Actions → iOS — recreate provisioning profile** (type `recreate`
to confirm). It uses the shared `ASC_*` org key to delete `Fleetwright Profile`
and recreate it bound to **every** distribution certificate that is still valid,
then verifies it comes back `ACTIVE` with `GET /v1/profiles`. Binding to all of
them means a future revocation of any single certificate leaves the others still
covering the profile. Source: `tools/recreate-ios-profile.mjs`.

That workflow cannot write secrets (the proxy blocks the GitHub secrets API, and
a profile's bytes cannot be read back out of App Store Connect), so after it runs
download the recreated profile from the portal and refresh
`APPLE_PROVISIONING_PROFILE` by hand, exactly as in *Making the profile* above.

### The Live Activity extension's profile, made by CI

The app embeds a widget extension, `network.thetech.fleetwright.Activity`, for
the hypervisor setup's Live Activity (`docs/hypervisors.md`), and an extension
is signed with a profile of its own. Nobody makes that one by hand: the
TestFlight job runs `tools/ensure-ios-extension-profile.mjs` with the same App
Store Connect key, after importing the distribution certificate. It registers
the bundle id if it is missing, reuses an active App Store profile for it that
names the imported certificate and does not expire within thirty days, and
otherwise replaces only a profile of its own name. It never mints a
certificate. The archive is then given both profiles by name.

**It needs a key that may manage identifiers and profiles** — Admin, or App
Manager with access to Certificates, Identifiers & Profiles. A Developer-role
key gets a 403 here, before the archive, and the step says so; that is the one
thing about it only the account owner can change.

The notification service extension (`network.thetech.fleetwright.Push`,
`docs/push-encryption.md`) is a third bundle and gets a profile the same way,
under the name `Fleetwright Push Profile`. After it is written the job reads
`keychain-access-groups` out of it and refuses one that does not allow the
app's own id. The extension opens notifications with a key the app stored in
that group, and the app's entitlements are left as they are so the secret
profile still signs the app. A profile that listed only the extension's id
would archive cleanly and then show the fallback sentence on every
notification, which is the failure the check is there to have first.

### If the account is already full

Revoke the surplus in the portal under Certificates. The ones CI created are
useless anyway: their private keys were on runners that no longer exist, so
nothing can sign with them and nothing is lost by revoking them. Keep the one
whose `.p12` is in the secret.

