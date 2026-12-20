# The sandbox image

**Built by CI and published to GHCR**, at
`ghcr.io/thetechnetwork/fleetwright-session:latest`. Hosts pull it; they do not
build it.

That is the point rather than a convenience. `CLAUDE_VERSION` used to be
`latest`, so the image a host ended up with depended on the day it first needed
one — two boxes on the same commit could run different CLIs and disagree about
how a session behaves. It cost a real evening: a container updated its own CLI
mid-session, lost its login, and reported "Remote Control did not come online".

One image, built once, pulled by name, with the CLI version pinned in the
Containerfile and bumped deliberately.

```sh
# what a host does
podman pull ghcr.io/thetechnetwork/fleetwright-session:latest

# build it yourself instead — offline, or while editing the Containerfile
FLEETWRIGHT_SANDBOX_IMAGE=localhost/fleetwright-session:latest sudo -E install/install.sh
```

`ensureSandboxImage` builds anything tagged `localhost/` and pulls anything
else, so switching between the two is one environment variable. A fork that
publishes the same image under its own org sets just
`FLEETWRIGHT_SANDBOX_IMAGE_OWNER` — the short way to say "the same image, mine".

Every push also publishes a `sha-<commit>` tag, which is what makes "which
image is that box running" answerable after the fact.

The container a sandboxed session runs in. design.md §2: give a session full
root, and delete everything it did afterwards.

```sh
podman build -t localhost/fleetwright-session:latest -f sandbox/Containerfile sandbox/
```

`install/install.sh` does this for you when podman is present.

## What is in it, and what deliberately is not

Debian 13 slim, Node, the Claude Code CLI, and the two settings that stop a
session hanging on a dialog nobody is there to answer. That is all.

It is **not** a place for your toolchain. The session has real root inside, so
it can install whatever it needs — and all of that is discarded when the
container stops, which is the entire point. Baking tools in trades that away for
a faster start.

**What a session installs for itself can last, though, if it asks to.** The
package managers' install prefixes point at `/work/.tools`, on the session's
own workspace volume, and its `bin` is on `PATH` after `/usr/local/bin`: so
`npm -g`, `pip install --user`, `pipx`, `go install` and `cargo install` survive
a restart, and so does a binary put in `/work/.tools/bin`. `/usr/local/bin` and
apt still do not. `/etc/claude-code/CLAUDE.md` tells the session so.

**And downloads are cached per person.** npm, pnpm, pip, uv, go and cargo keep
what they fetch under `/root/.cache`, which the host mounts from a volume named
`cache-<hash of the person's email>`, shared by that person's sessions on the
box and by nobody else's. It is not deleted with a session; `podman volume rm`
reclaims it, and `FLEETWRIGHT_SANDBOX_CACHE=0` turns it off.

## The three things that would otherwise hang a session

All observed on hardware, all confirmed fixed by pre-seeding (design.md §10):

1. **Folder trust.** A credentials file copied from a host keys `projects` by
   *host* paths, so `/work` is untrusted and the session stops at "Is this a
   project you created or one you trust?". `/root/.claude.json` in the image
   answers it for `/work` — and is also why `trust.js` no longer has to mutate
   the host's `~/.claude.json`.
2. **Dangerous-mode confirmation.** `skipDangerousModePermissionPrompt`.
3. **`IS_SANDBOX`.** Claude refuses `--dangerously-skip-permissions` as root
   unless it is told it is in a sandbox. Setting it on the outer command sets it
   for *podman*, which the container never sees — the session then dies
   instantly with "cannot be used with root/sudo privileges". It is both baked
   in here and passed with `-e` by the launcher, so neither half depends on the
   other being right.

## Why `entrypoint.sh` exists

`/root/.claude` is a per-session volume, so it is EMPTY on first run and a mount
shadows anything the image put at that path. Files that belong to the session
rather than to the image — `settings.json`, the SessionStart hook registration —
have to be copied in at start rather than baked. The entrypoint does that, then
`exec`s claude so the container's lifetime is the session's lifetime.

## The hook

`hook.mjs` posts the conversation uuid to `/run/hub/hub.sock` — a unix socket
bind-mounted from the host, belonging to exactly one session. It sends **no
session name**: the socket already determines which session this is, so a
container cannot report against a neighbour's. See `docs/hook-socket.md`.

## Image rot is now yours

You own a base image with node, git and a CLI in it. Both are pinned by `ARG`
(`NODE_MAJOR`, `CLAUDE_VERSION`) so a rebuild is reproducible and an upgrade is a
deliberate one-line change. Point Renovate at them.

## A browser, when you ask for one

`ghcr.io/<owner>/fleetwright-session:web` is the same image with Chromium in it.

```sh
# on the box, as the variant it starts on — the app can still switch it
FLEETWRIGHT_SANDBOX_IMAGE=ghcr.io/thetechnetwork/fleetwright-session:web
```

Or, without a shell: `sandbox browser` from either phone or the MCP server puts
a box on it, and `sandbox minimal` puts it back.

**Why it is a second tag and not the default.** The Containerfile argues that
this is not a place to put a toolchain — a session has real root and can install
anything, and all of it is discarded, so baking a tool in buys a faster start and
costs the property that makes the image trustworthy. That argument holds.

Chromium is the case where the arithmetic changes: it is a capability rather than
a tool — an agent that cannot open a browser cannot check its own web work — and
its install is hundreds of megabytes and several minutes, **per session,
repeated**. That is not a faster start; it is the difference between something
people use and something they work around.

So the minimal image stays what every box gets, and a box that wants a browser is
pointed at the other tag. One Containerfile, one build-arg: a second file would
be a second thing to keep in step, and the half nobody uses is the half that rots.

`CHROME_BIN`, `PUPPETEER_EXECUTABLE_PATH` and `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD`
are set on **both** images. On the minimal one they name a binary that is not
there — deliberately, because a tool that says "chromium is missing" is better
than one that quietly downloads 150MB into a container about to be thrown away.

### Reverse API tools, with the browser

Every session on `:web` is also given an MCP server, `reverse-api`, and a
skill that says how to use it (`skills/reverse-api-engineer/SKILL.md`). They
drive [reverse-api-engineer](https://github.com/kalil0321/reverse-api-engineer)
(MIT): a headless browser works through a task on a website while its traffic
is recorded, and a model writes a client for the private API the site really
uses. `reverse-api-mcp.mjs` is the server and says why each part is the way it
is. In short:

- **A capture runs in the background.** It takes minutes, so
  `reverse_api_capture` and `reverse_api_engineer` start a job and return;
  `reverse_api_status` follows it and gives the result, `reverse_api_stop`
  ends it. One job at a time. Where Claude Code declares MCP tasks on the call,
  the start answers with the job as an **MCP task** instead
  ([docs/mcp.md](../docs/mcp.md), "MCP tasks"): Claude Code polls it every
  10 s and starts a turn of the session's own with the result, for up to three
  hours, after which it ends with the job's result or says it is still
  running. A job that did not produce a client is a tool error. Cancelling the
  MCP task stops following the job, not the job, and is kept in the job's
  file, so it stays cancelled. The server speaks both eras of
  MCP through `mcp-wire.mjs`, copied in beside it.
- **The model is the session's own.** The CLI writes the client with Claude,
  signed in as the session is, so a capture spends from the same account. The
  result says what it cost.
- **No sign-ins, no person.** The browser is the image's Chromium, headless,
  with a profile in memory and without Chromium's own sandbox, because a
  session is root and Chromium will not start as root with it. A site behind a captcha or a 2FA prompt cannot be captured
  from a session, and the skill says so rather than trying.
- **Recordings stay out of the workspace.** `~/.reverse-api` is linked into
  the session's own volume (`/root/.claude/reverse-api`), beside the
  credentials already there, because a recording holds the cookies and tokens
  of the site it was made on. The generated client is copied into
  `./scripts/<name>/` in the working directory.
- **Nothing downloads in the session.** The Playwright MCP server the CLI
  starts through `npx` was fetched when the image was built, into a cache no
  volume shadows; CI starts it with no network to prove it.

The minimal image carries the files and offers none of it: no registration, no
skill, no CLI.

### What it does not confine

Chromium's own sandbox needs user namespaces, which a rootless container may or
may not grant. Whether yours does depends on the runtime, its seccomp profile
and the kernel — so it is a property of *your box*, and it is not knowable when
the image is built.

`entrypoint.sh` therefore asks, at container start, on the box the session is
about to run on: if `unshare --user` works, chromium keeps its own sandbox and
nothing is passed; if it does not, `--no-sandbox` is passed and two lines say so
in the session log. **As root, which a session is, the answer is always the
second**: Chromium will not start as root with its sandbox, whatever the box
allows. The flag is written to `/etc/chromium.d/zz-fleetwright-sandbox`, which
Debian's `/usr/bin/chromium` wrapper reads, so every tool shelling out to
`chromium` gets it without knowing this paragraph exists. (It used to be only
exported as `CHROMIUM_FLAGS`, which the wrapper empties before reading that
directory, so it never arrived.)

CI runs the same question, but **under docker** — and a session runs under
rootless podman. Those two differ on precisely what is being measured, so the
smoke job's warning names its runtime: it proves the browser starts and says
which way it had to, and it is not the answer for your host. The one that
decides what your session gets is the line in your session log.

Where the flag *is* needed, know the trade: **a page the browser renders
is as confined as the session is, and no more.** The session container is the
boundary — it holds that person's credentials and has root inside — so pointing
a browser at hostile HTML puts that page inside the same blast radius. That is
survivable for checking your own work and is not a general-purpose safe browser.

## The other engines, and both at once

Two more tags, from the same Containerfile:

| Tag | Built with | Has |
|---|---|---|
| `:latest` | nothing | Claude Code |
| `:web` | `WITH_CHROMIUM=1` | Claude Code, Chromium and the reverse API tools |
| `:engines` | `WITH_ENGINES=1` | Claude Code, Codex and OpenCode, and bubblewrap for Codex's own sandbox |
| `:web-engines` | `WITH_CHROMIUM=1` and `WITH_ENGINES=1` | all of the above |

`:web-engines` exists because a box had to choose: a Codex or OpenCode session
on `:engines` had no browser to check its own web work with, which a Claude
Code session on `:web` has. It runs the install steps `:web` and `:engines`
run, at the same pins, in one image; nothing is installed in it that is not in
one of the other two.

```sh
# on the box, as the variant it starts on; the app can still switch it
FLEETWRIGHT_SANDBOX_IMAGE=ghcr.io/thetechnetwork/fleetwright-session:web-engines
```

Or `sandbox engines` and `sandbox browser-engines` from either phone or the
MCP server, as for the browser. The image decides which engines a box can run,
and the box's own settings can turn one off; docs/engines.md says how, and
that an engine other than Claude Code needs sessions in a container.

CI runs each before it is published (`.github/workflows/sandbox.yml`): both
engines answer on `:engines` and on `:web-engines`, and Chromium renders a page
on `:web` and on `:web-engines`, the last with no network at all. Signing in
through the runner, Codex's sandbox and OpenCode's answers to a session that
asks first are asked of `:engines` alone: `:web-engines` installs its engines
with the same steps at the same pins, and is not asked them again.
