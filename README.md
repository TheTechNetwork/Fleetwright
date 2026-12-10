# fleetwright

A self-hosted Claude Code session manager, and the multi-host control plane
around it: ephemeral root-capable sandboxes, session wake, and a phone that can
reach any of it from a cold radio.

> **One name now.** The repository, the phone app, the package, the binaries
> (`fleetwright`, `fleetwright-sidecar`, `fleetwright-mcp`), the systemd
> units, the `FLEETWRIGHT_*` environment variables and `/opt/fleetwright` are
> all Fleetwright. They were `agent-hub` and `agent-fleet` until the rename; a
> box installed before it moves itself onto the new names on its next update,
> and the old command names and settings keep working. Where the code came
> from, and what deliberately kept its old name: [docs/lineage.md](docs/lineage.md).

**New box?** [docs/first-session.md](docs/first-session.md) is ten steps from
clone to a running session, with no digressions. The essays are linked at the
bottom of it.

## Get the app

> **What is proven, and what is not:**
> [docs/app-parity.md](docs/app-parity.md#what-is-actually-proven-about-the-apps)
> is the single table. Push is confirmed on both platforms as of 3 Sep 2026.

| | |
|---|---|
| **iPhone / iPad** | [TestFlight beta](https://testflight.apple.com/join/FyQnP8T9) — install Apple's TestFlight app first, and open the link on the device itself |
| **Android** | [Google Play](https://play.google.com/store/apps/details?id=network.thetech.fleetwright) |

Neither is any use on its own: the app is a client for a coordinator, and it
asks for one on first launch. **It holds no credential of yours** — you sign in
as yourself with Apple or Google, and the fleet recognises the address. See
[docs/accounts.md](docs/accounts.md).

These same two links are what an invitation email carries, set as
`FLEETWRIGHT_APP_IOS` and `FLEETWRIGHT_APP_ANDROID`.

One project, two processes:

```
coordinator ──ws──▶ sidecar ──http──▶ session manager ──▶ tmux ──▶ claude
                  (src/fleet/)      (src/core, src/adapters)
```

The **session manager** is `fleetwright` — start, resume and stop tmux-backed
Claude Code sessions from the app, an MCP server, a web UI or a CLI. It began
from [`ambersecurityinc/agent-hub`](https://github.com/ambersecurityinc/agent-hub),
and Fleetwright is a spin-off of it, not a fork that tracks it. See
[`docs/lineage.md`](./docs/lineage.md).

The **fleet** is everything that makes a group of those boxes one system:
the sidecar that speaks to a coordinator, the intent protocol between them, and
the per-session sandbox plumbing.

**Setting up a box:** [`docs/deployment.md`](./docs/deployment.md) — one
installer, what it asks, what is deployable today and what is not. The URL in
these two lines is the address of the fleet the box will join — this one is
**ours**, so it is the line to copy only if you were invited here; joining
your own fleet means your own coordinator's URL in its place:

```sh
curl -fsSL https://fleet.thetech.network/prereq  | sudo /bin/sh   # once, if node is old
curl -fsSL https://fleet.thetech.network/install | sudo FLEETWRIGHT_ENROL_PIN=123456 /bin/sh
```

The six digits are a pin from the app — Fleet → Add a host mints one and shows
this exact line beside it, so the usual way to run it is to copy it from the
phone. Leave the variable off and the installer asks for the pin instead.

The first line is separate on purpose, and is a no-op if this box already has
Node 24. It is the one thing the installer will not do on your behalf: closing
the gap between what Debian ships and what this needs means changing how the
machine gets software, which is a different kind of act from installing a
package. The installer refuses *before it changes anything* and points at it,
so a box is never taken apart and then turned away.

It uses **nvm**, into the run user's home — no apt repository, no signing key,
nothing system-wide, and `rm -rf ~/.nvm` undoes it. The units bake an absolute
node path, so nothing needs to be on `PATH` and no shell profile is touched.
The cost is that nothing patches it afterwards: re-run that line to move to a
newer Node.

**Or through apt**, on Debian or Ubuntu, amd64 or arm64. With a coordinator
already deployed, that is the whole setup: install, then
`sudo fleetwright join fleet.example.com` (a bare name means `https://`; `fw` is
the same command, shorter). It is the same release
with Node inside it, so there is no prerequisite line, and it takes stable
releases only, each one once its staged rollout is complete. apt is then what
updates the box:

```sh
curl -fsSL https://fleet-apt.thetech.network/fleetwright.gpg \
  | sudo tee /usr/share/keyrings/fleetwright.gpg > /dev/null
echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/fleetwright.gpg] https://fleet-apt.thetech.network stable main" \
  | sudo tee /etc/apt/sources.list.d/fleetwright.list
sudo apt update && sudo apt install fleetwright
```

apt asks for the coordinator and the pin during the install; leave them blank
and `sudo fleetwright join fleet.example.com` does it later, asking for the pin
from the app (or `--pin 123456`). Unattended, preseed both. [`docs/packaging.md`](./docs/packaging.md),
"Stable releases through apt", has the details, and why this is signed and not
`[trusted=yes]`.

**Curling a coordinator is how you join it.** That URL is a fleet's address, and
`/install` serves a script that carries it through — so the installer never asks
which fleet, because you already said. It installs what is missing, takes the
six-digit pin from the command line (or asks for it), enrols the box and starts
the services.

The pin is the only thing it needs. Nothing else is needed to join a fleet.
(Telegram used to be asked for here too; it is archived, and
[`docs/telegram.md`](./docs/telegram.md) says why. So did "run the coordinator
on this box?", and that is gone for a different reason: the coordinator runs
as a Cloudflare Worker and nowhere else —
[`docs/auth-and-join.md`](./docs/auth-and-join.md).)

**No fleet to join yet?** Then deploy the coordinator first — five commands on
a free Cloudflare account,
[`docs/coordinator-deploy.md`](./docs/coordinator-deploy.md) — and curl its
`/install`. [`docs/first-session.md`](./docs/first-session.md) runs the whole
thing end to end. (A fresh coordinator's own `/install` answers 404 until you
point `FLEETWRIGHT_INSTALL_URL` at your copy of the repository, which is
deliberate: a coordinator never hands root a script its operator did not
name.)

Already installed and joined? `install.sh --upgrade` brings a box onto new code
with no questions at all, restarts the services, and tells you whether its
protocol still matches the coordinator's — which is the one thing that silently
takes a fleet down.

`install.sh --repair` does that and also puts back everything the installer
generates: the service units, the Claude hook, and the sudoers rules this box
has already agreed to. It reads those answers out of the env file and never
writes one, so a box that said no to system upgrades keeps its no. It is for a
machine whose configuration has drifted, or whose rules were written before a
change — where the only remedy used to be a full reinstall.

On a box that installs packaged releases, `/update` from the app does that
repair itself: after the release is laid out, the release's own installer runs
with `--repair` as root, so the units, the hook, the sudoers rules and the
migrate helper follow the release rather than waiting for a shell. A checkout
cannot do that soundly — root would be running a script the service user can
rewrite — so there the update says so and names the command.

The one-liner fetches the repository to `/opt/fleetwright-src` and runs the
installer from there, so the clone is still what ends up on the box and
`git -C /opt/fleetwright-src log` still answers "what is this running". To do those
two steps yourself, or to see what the prerequisites are first:

```sh
git clone https://github.com/TheTechNetwork/Fleetwright /opt/fleetwright-src
sudo /opt/fleetwright-src/install/install.sh --check    # changes nothing
sudo /opt/fleetwright-src/install/install.sh
```

[`docs/design.md`](./docs/design.md) is the complete design and the record of
what has been validated on hardware. Start there for the why.
[`docs/wanted.md`](./docs/wanted.md) is what is not built yet, and what makes
each of those hard. [`docs/psychology.md`](./docs/psychology.md) is why the interfaces are shaped
the way they are — interruption cost, what may be decided from a lock screen,
and why "nothing needs you" is the most important state in the system.
[`docs/plan.md`](./docs/plan.md) is the sequenced plan that
came out of reviewing all of it, including the argument that the obvious next
step — letting the app type a reply into a session — is the one thing that must
never be built.

## Layout

| | |
|---|---|
| `src/core/`, `src/adapters/`, `src/index.js` | the session manager |
| `src/fleet/protocol/` | the intent protocol: built by the coordinator, enforced by the sidecar |
| `src/fleet/host/` | the sidecar: hub client, pane parsing, transports |
| `src/fleet/coordinator/` | the coordinator's decisions: host registry, scheduler, identity, enrolment — shared with `worker/`, which is where it runs |
| `sandbox/` | the container image a sandboxed session runs in |
| `bin/fleetwright` | the session manager's CLI and SessionStart hook |
| `bin/fleetwright-sidecar` | the fleet host process (`doctor` checks a box before you trust it) |
| `install/` | one installer for all of it, plus the systemd unit |
| `.github/workflows/` | CI: tests, the iOS build, the Android APK, the Worker deploy — see [`docs/ci.md`](./docs/ci.md) |
| `apps/` | [Android](./apps/android/README.md) and [iOS](./apps/ios/README.md) clients — [testing handoff](./docs/app-testing.md) |
| `worker/` | the coordinator on Cloudflare — see [`docs/coordinator-deploy.md`](./docs/coordinator-deploy.md) |
| `docs/` | [deployment](./docs/deployment.md), [coordinator on Cloudflare](./docs/coordinator-deploy.md), [tenancy](./docs/tenancy.md), [ci](./docs/ci.md), [push](./docs/push.md), [design](./docs/design.md), [protocol](./docs/intents.md), [sidecar](./docs/sidecar.md), [coordinator](./docs/coordinator.md), [hook socket](./docs/hook-socket.md), [session manager manual](./docs/session-manager.md), [naming](./docs/naming.md), [lineage](./docs/lineage.md) |

Still to come: verifying the rootless mapping (the fleet runs rootless podman;
that an escape lands unprivileged is asserted, not yet tested — `security.md`
SEC-SESSION-5), Wake-on-LAN, and Telegram on the Worker.
The apps and the Cloudflare deployment exist — see
[`docs/deployment.md`](./docs/deployment.md) for what is proven and what is
merely built.

## Running things

One runtime dependency — `jose`, for verifying the ID tokens sign-in relies on
— and no build step. `npm install` also pulls in the TypeScript devDependency
used to check the JSDoc annotations.

```sh
npm install
# The Worker has its own dependencies, and the tests import it — the
# coordinator IS the Worker, so most fleet tests load worker/src/worker.js.
# Skipping this gets you failures that look like a broken clone.
npm install --prefix worker
npm test              # the Node suite
./scripts/verify.sh   # the rest of CI: coverage, typecheck, the Worker bundles, the contract
npm run typecheck

npm start                          # the session manager
npm run sidecar -- doctor          # check this box can drive it
(cd worker && npx wrangler dev)    # the coordinator, locally, under workerd
```

`mise` pins the dev environment and carries the tasks that need more than node —
`mise trust && mise install`, then `mise run android-sdk`, `apk`, `keystore`,
`worker-deploy`. Deployment deliberately does not use it: a service must not
depend on a version manager in somebody's home directory.

To deploy rather than hack on it, see [`docs/deployment.md`](./docs/deployment.md) —
`sudo ./install/install.sh` sets up the session manager as a systemd service.

## The three things worth knowing before reading the code

**The coordinator sends intents, never commands.** A fixed verb set, an
idempotency key on every mutating one, and no way to express a path or a login.
The failure that shapes it is not a bug in the coordinator but the coordinator
being compromised while it drives root-capable boxes: with a verb set the blast
radius is "someone started and stopped some sessions", with command strings it
is every box in the fleet. See [`docs/intents.md`](./docs/intents.md).

**The sidecar's allowlist is not defence in depth — it is the defence.**
`POST /api/command` runs any command line it is handed, `/login` included, and
the sidecar is the only thing holding the token. So the command line is
assembled from literals and charset-checked values, never received. See
[`docs/sidecar.md`](./docs/sidecar.md).

**The coordinator's registry is a cache with provenance, never the authority.**
Each host stays the sole authority on its own tmux. Multi-host reintroduces the
two-plane split the session manager was extracted specifically to remove;
treating the Durable Object's view as truth rebuilds the exact failure already
paid for. `unknown` is a state with a reason attached, never a default that
reads as healthy.

## Licence

MIT. The session manager portions listed in
[`docs/lineage.md`](./docs/lineage.md) are MIT © Amber
Security Inc — see [`LICENSE-agent-hub`](./LICENSE-agent-hub); everything else is
[`LICENSE`](./LICENSE).
