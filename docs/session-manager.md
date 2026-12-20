> **Telegram is archived.** This document describes the hub as it was built,
> and the Telegram adapter is no longer started — see
> [`telegram.md`](./telegram.md) for what it did, which decisions in it are
> still load-bearing elsewhere, and the identity question that retired it. The
> surfaces now are the app, the MCP server, the web UI and the CLI; everything
> else below is unchanged, because they all go through the same command
> registry the bot did.

# fleetwright — the session manager

> **This began as agent-hub's README, and is kept as the session manager's manual.**
> Commands, permission modes, resume behaviour and the web UI below are all
> current.
>
> **The *Install* section has been REPLACED with ours** — it used to clone
> upstream's repository and configure a Telegram bot, and a banner warning
> people off a section still leaves the section. Version and dependency claims
> elsewhere on this page are upstream's: a beta tester found node "18+" here
> against `>= 24` in two other files and could not tell which to believe, so
> where one appears it is marked.
>
> The rule for this file: **if a statement is about how to install or what to
> install, it is upstream's and this repository's own docs win.** Provenance and
> divergences: [`lineage.md`](./lineage.md).

Start, resume and stop **Claude Code** sessions on a box you own — from Telegram
or a browser, without SSH.

Each session is a `claude` process in its own tmux window with permission
checks bypassed and Remote Control on, so you can pick it up from
claude.ai/code. Sessions survive a hub restart and come back after a reboot,
resuming *the same conversation* rather than starting over.

It also logs the box into your Claude account for you, so a freshly built
machine never needs a terminal.

```
  Telegram ──long poll──▶ ┌──────────────────────┐
  Browser  ──── HTTP ───▶ │      fleetwright       │──▶ tmux ──▶ claude --resume
  CLI      ──────────────▶└──────────────────────┘
                             state: one JSON file
```

**Dependencies: `node` (>= 24 — see below), `tmux`, `claude`.**

> **Upstream said 18+.** `package.json` in this repository requires `>= 24` and
> that is the number to believe. The installer installs it, where only root can
> change it: the distribution's `nodejs` when that is new enough, Node's own
> checked build in `/usr/local` otherwise. `curl -fsSL <coordinator>/prereq |
> sudo /bin/sh` (or `install/prereq.sh`) is that step on its own. It installs
> tmux, podman, git and curl too. A beta tester found three
> different answers across three files and could not tell which was real.
 No database, no build step, no
npm install, no cloud account. Clone it and run it.

---

## Why Telegram

`getUpdates` long polling is **outbound only**. The box needs no public
hostname, no inbound firewall rule, no TLS certificate and no tunnel — it works
the same on a datacentre VM, a laptop behind NAT, or a Pi on home wifi. That is
what makes this shareable: a coworker can stand up their own instance in about
five minutes with nothing but a bot token.

The web UI is there when you want to *see* everything at once. Expose it with a
Cloudflare Tunnel (below) or leave it on loopback and use Telegram.

---

## Install

**Removed rather than banner'd, which is the whole of finding G4.** This section
used to be upstream's, and every line of it was wrong here in a different way:
it cloned `ambersecurityinc/agent-hub` rather than this repository, and three of
its four steps configured the Telegram bot — BotFather, `FLEETWRIGHT_TELEGRAM_TOKEN`,
`FLEETWRIGHT_TELEGRAM_ALLOWED_USERS` — for an adapter that is archived and no
longer started.

A banner saying "do not believe the section below" leaves the section below. It
costs a reader the doubt whether or not they act on it, and a beta tester read
this page against two others and could not tell which to believe.

**Install this repository's way:**

```sh
curl -fsSL https://<your coordinator>/install | sudo /bin/sh
```

[`deployment.md`](./deployment.md) is the full account and
[`first-session.md`](./first-session.md) is the ten-step version. Both are
current, both are ours, and neither mentions a bot.

What the installer does is unchanged and worth knowing: it checks
prerequisites, creates `/etc/fleetwright.env`, installs the systemd units,
registers the Claude Code **SessionStart hook**, and links the CLIs. It is
idempotent, and it never overwrites config you have already edited.

Everything below this line is about the session manager itself — commands,
permission modes, how resume works — and is current.

---

## Commands

Identical in Telegram, the web UI and the CLI — they all go through one
dispatcher, so nothing can work in one surface and be missing from another.

| Command | What it does |
|---|---|
| `/new [name] [path] [--safe] [--profile=<name>]` | Start a session. Name optional, path defaults to the workdir. The fleet and the apps can also hand it a **task** in words, as a field beside the command (protocol 7), which becomes its first message. **Without a task or a profile it comes up idle** — waiting for a person, not working. |
| `/profiles` | The task profiles on this box. Each is a `<name>.md` file under `FLEETWRIGHT_PROFILE_DIR`; its content becomes a new session's first message. Adding one needs a shell here. Words of the caller's own go in a task instead. Also reports the **house rules**, when the box has any: one file at `FLEETWRIGHT_RULES_FILE` that becomes `~/.claude/CLAUDE.md` inside every new session. A profile is what a session is asked to do, once; the rules are how work is done here, on every turn — so their size is reported, because it is paid on every turn. |
| `/resume <name> [summary\|full]` | Bring a stopped session back **with its conversation**. |
| `/stop <name>` | Stop it. The conversation is kept so `/resume` still works. |
| `/list` | Everything — running and resumable. |
| `/status [name]` | Hub health, or one session's detail. |
| `/forget <name>` | Stop it and put it in the bin. Recoverable with `/restore` for seven days. |
| `/restore <name>` | Put a binned session's record back, on volumes that never went. |
| `/purge <name>` | What `/forget` used to be: destroy it, volumes and all, with no recovery. |
| `/bin` | What is in the bin, and each entry's deadline. |
| `/update [--restart]` | Pull the latest code onto this box. `--restart` applies it; sessions keep running. |
| `/login` | Log this box into a Claude account. `/login console`, `/login status`, `/login logout`, `/login cancel`. |
| `/code <value>` | Send back the authorization code from the login page. |
| `/whoami` | The id this hub sees you as — what goes in the allowlist. |

From the shell: `fleetwright list`, `fleetwright new mysession`, and so on.

This table is the session-manager core, not the whole registry — the fleet and
credential commands (`/answer`, `/logs`, `/upgrade`, `/reboot`, `/enroll`,
`/connect`, `/link`, `/verify`, `/unlink`, `/accounts`, the `/files` family)
live in `src/adapters/commands.js` and are listed by `/help`; their contracts
are [`intents.md`](./intents.md)'s tables.

**In Telegram you rarely type any of this.** The bot registers its command list
with Telegram at startup, so typing `/` autocompletes every command with a
description, and the chat's menu button lists them. Commands that need a
session name offer the matching sessions as buttons when you leave it off —
`/stop` on its own asks *which*, `/list` puts Stop and Resume next to each
session, and a resume that needs a decision offers both options as taps.

### Sending a running session a message

`/send <name>` types a message into a session that is already running, as
its next instructions. The words are not on the line: they are the field
`message` of the request, because a line is split on spaces and logged.
From the fleet this is the verb `send` and the MCP tool `fleet_send`
([`task-at-start.md`](./task-at-start.md), "v34").

The hub types only at a resting prompt (`src/core/messages.js`,
`src/core/prompt-state.js`):

| Where the session is | What happens |
|---|---|
| At its prompt, empty | Typed now, in pieces so it is not read as a paste, then Enter. `delivered` once the session's own hook or its screen shows it took it; `typed` if nothing confirms within ten seconds. Never typed twice. |
| Working | Waits in line, at most eight. Typed when it is back at its prompt, one message a turn. |
| Asking a question or for permission | Waits behind the answer. Nothing is ever typed into a dialog. |
| Somebody is typing at its prompt | Waits until the prompt is empty. |
| Starting, or a screen with no prompt on it | Waits until there is one. |

`--interrupt` presses Esc first, and only while the session is working: at
a dialog Esc would answer the question, and at a resting prompt it opens
rewind. Where a session reports no hooks, which is every session outside
the sandbox and so every session on a runner, a resting screen is read
twice two seconds apart before a key goes in.

A waiting message is dropped after twenty-four hours, when the session is
stopped or ends, and when this process restarts, because the words are kept
in memory and nowhere else. Each drop is an event, and stopping a session
says how many were dropped.

### Permission mode

Sessions launch with `--dangerously-skip-permissions` by default
(`FLEETWRIGHT_SKIP_PERMISSIONS`), because an unattended session that stops for a
permission prompt is a hung session. Override it for one session without
touching the global default:

```
/new scratch --safe        # permission prompts stay ON for this session
/new deploy --dangerous    # bypass them, even if the global default is safe
```

The choice is **recorded against the session**, so every later `/resume` and
every boot restore runs it the same way. A session you deliberately started in
safe mode never gets quietly promoted.

**`FLEETWRIGHT_SKIP_PERMISSIONS` turned off is a ceiling for the fleet.** Off is
any non-empty value but `1`, `true`, `yes` or `on`, in any case; left empty or
unset, it bypasses. On a box set to ask, a start that arrives from the fleet — a phone, Siri, an agent over MCP, a
held runner start — asking for `dangerous` is refused, with a sentence naming
the setting, rather than quietly turned into a session that asks
(`permissionCeiling` in `src/adapters/commands.js`). The operator's own
`/new --dangerous` at the box still works. A start that names no mode, or
`--safe`, is never refused for it. The box reports which way its default goes
on health as `permissions: 'asks' | 'bypassed'`, which is what the phones'
"Box default" choice is labelled from, and the phones offer a bypass only where
every machine a start could land on says `bypassed`. The ceiling holds the
command-line flag only: a session's own `.claude/settings.json`, which
`writefile` can put in its workspace, is not covered (SEC-INJECT-4).

### Choosing how to resume

On a large or stale conversation, `claude --resume` wants to know whether to
resume from a summary or in full — the second can consume a serious share of a
usage limit. By default fleetwright **shows you the dialog and waits**:

```
> /resume bigjob

"bigjob" is waiting for you to choose how to resume.

This session is 6d 12h old and 347.8k tokens.

  1. Resume from summary (recommended)
  2. Resume full session as-is

/resume bigjob summary   — resume from a summary (recommended, cheapest)
/resume bigjob full      — resume the full conversation as-is
```

Answer with a tap, or by naming the mode up front (`/resume bigjob full`). Set
`FLEETWRIGHT_RESUME_CHOICE=summary|full` to stop being asked. A session left
waiting takes the summary option after
`FLEETWRIGHT_RESUME_ASK_TIMEOUT_MS` (10 minutes) rather than hanging forever.

Boot restore never asks — nobody is present at 3am — and uses
`FLEETWRIGHT_RESUME_CHOICE_UNATTENDED`, which defaults to `summary`.

---

## The three things that make resume actually work

Each of these cost a real outage on the fleet this was extracted from, and none
are obvious from the CLI's help text.

**1. `--resume` does not always resume.** On a large or stale conversation,
`claude` shows a blocking dialog *first* — "Resume from summary (recommended) /
Resume full session as-is" — and waits forever for a keypress nobody sends. An
unattended restore therefore fails silently for exactly the long-running
sessions it exists to protect; one sat at that dialog for two days, alive in
tmux and doing nothing. fleetwright watches the pane and answers **only when the
dialog is actually on screen**, so a session that resumed cleanly never receives
a stray Enter into a live conversation.

**2. Never `--continue`.** In a shared working directory, `--continue` resumes
*that directory's* most recent conversation. Restoring several sessions that way
makes every one of them attach to the same conversation. fleetwright resumes by
uuid or refuses — a session with no recorded uuid is reported as unresumable
rather than quietly collided.

**3. Remote Control fails silently.** The tmux pane is alive, but shows a plain
prompt with no RC status line, so whoever asked for the session can never reach
it. fleetwright polls for the status line and re-issues `/remote-control` once
before giving up.

The uuid itself comes from the **SessionStart hook**: Claude hands it the real
`session_id` and transcript path, so what gets recorded is authoritative rather
than scraped off a command line. If the hub happens to be restarting, the hook
spools to disk and the hub drains it on the next pass — a restart window costs
latency, never a lost conversation.

---

## Exposing the web UI

Keep the port on loopback and put a tunnel in front, so it never listens on a
routable interface:

```sh
cloudflared tunnel create fleetwright
cloudflared tunnel route dns fleetwright hub.example.com
# ingress: hostname hub.example.com -> service http://127.0.0.1:8790
```

Set `FLEETWRIGHT_TOKEN` (`openssl rand -hex 24`) whenever the UI is reachable by
anyone but you. Visit `https://hub.example.com/?token=…` once and the browser
remembers it. Cloudflare Access in front of that is worth the ten minutes.

Binding to anything other than loopback **without** a token is refused at
startup — that combination is remote shell access for anyone who can route to
the port.

---

## Security

Read this before you add the second name to the allowlist.

- A session is **unsupervised shell access on this box**, running as the hub's
  user with `--dangerously-skip-permissions`. This used to name
  `FLEETWRIGHT_TELEGRAM_ALLOWED_USERS` as the list of people who have that, and
  that adapter is archived — so the sentence described the wrong access
  control, which is worse in a security section than anywhere else on the page.
  **What grants it now is the hub's API token**: `/api/command` runs any line it
  is handed, so whoever holds that token has root on this box. Treat it as a
  root credential, because that is what it is. The coordinator adds identity in
  front of it — an OIDC-verified email — but fleetwright itself has one token and
  cannot tell callers apart; `docs/trust.md` says so where somebody might rely
  on the difference.
- `/login` can point the box at a Claude account, and the authorization URL is
  visible to whoever asked. It is not a lesser permission than starting a
  session — set `FLEETWRIGHT_LOGIN=0` if you want authentication to require SSH.
- The hook endpoint (`/internal/session-start`) is loopback-only and never
  token-gated: it runs as a child of a `claude` process on this same box, and
  requiring the operator token would mean writing that token into a
  world-readable hook script.
- Session names are charset-restricted (`[A-Za-z0-9_-]{1,40}`) and every tmux
  call is an argv array — a name can never become a command.
- `/etc/fleetwright.env` is `0600` and holds your bot token. The state file holds
  conversation uuids, not conversations.

---

## Adding another chat platform

The portability seam is `src/adapters/`. An adapter does exactly two things:
turn an incoming message into a command line, and render the reply. It does not
implement commands — `src/adapters/commands.js` owns those, and every surface
shares it.

```js
import { dispatch } from './commands.js';

const reply = await dispatch(
  { sessions, login, cfg, actor: 'slack:U123' },
  '/resume mysession',
);
await postToSlack(channel, reply.text);
```

`src/adapters/telegram.js` is ~200 lines and is the model to copy. Slack and
WhatsApp are each one file; nothing in `src/core/` needs to change.

Commands are equally cheap to add — one entry in `COMMANDS`. The pane is
already readable via `sessions.peek(name)`, so a two-way `/send` and `/read`
pair is a small addition when launcher-only stops being enough.

---

## Layout

```
bin/fleetwright          CLI: serve · doctor · hook · any command
src/index.js           wiring: config → core → adapters → restore
src/config.js          every environment variable, in one place
src/core/
  sessions.js          the session manager — start/resume/stop/reconcile/restore
  claude.js            RC verification, the resume dialog, why never --continue
  login.js             `claude auth login` driven from chat
  registry.js          the JSON state file (atomic writes; records outlive tmux)
  tmux.js              the only place that shells out to tmux
  trust.js             pre-trusting the workdir so sessions skip the trust prompt
  names.js             session-name charset
src/adapters/
  commands.js          the shared command registry — add commands here
  telegram.js          long-poll adapter
  http.js              web UI + JSON API + the SessionStart hook endpoint
src/web/index.html     the UI (one file, no framework)
install/               install.sh, the systemd unit, the annotated env template
```

---

## Operating it

```sh
systemctl status fleetwright
journalctl -u fleetwright -f
fleetwright doctor
fleetwright list
```

**Restarting the hub does not touch your sessions.** The unit sets
`KillMode=process` specifically for that: the tmux server lives in the unit's
cgroup, and with systemd's default a plain `systemctl restart` reaps the whole
cgroup and kills every live session at once. Do not remove that line.

To upgrade a checkout: `git -C /opt/fleetwright-src pull && sudo
/opt/fleetwright-src/install/install.sh --upgrade`. A packaged box updates from
the app or with `apt upgrade` — see [`packaging.md`](./packaging.md). Sessions
keep running throughout.

---

## Prior art

Extracted from the Chavivim agent fleet, where the same job was done by a
Cloudflare Worker holding a request queue in D1 plus a polling daemon on the
box. That split needed a heartbeat protocol, a stale-row reaper and a webhook
nudge to stay cheap — all of which exist only because two planes can disagree
about what is running.

Here the process that decides and the process that acts are the same process,
so tmux is simply asked, every time. What survived the port is the hard-won
part: the resume dialog, the `--continue` collision, the silent Remote Control
failure, `KillMode=process`, and counting *every* session against the cap rather
than only the ones the tool started.

---

MIT.
