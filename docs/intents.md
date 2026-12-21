# The intent protocol, v3

The contract between the coordinator and a fleet host. This is the first thing
built, ahead of anything that would use it, because §5 of `design.md` flags it as
the one decision that cannot be retrofitted: cheap now, impossible once
something is passing strings.

One module, `src/fleet/protocol/intents.js`, imported by both ends:

| Side | Role |
|---|---|
| Coordinator | builds intents and catches its own mistakes before they reach the wire |
| [Sidecar](./sidecar.md) (`src/fleet/host/sidecar.js`) | **enforces** — re-validates everything on arrival, then drives fleetwright |

## The principle

**The coordinator sends intents, never commands.** Down the socket goes

```json
{"v":3,"kind":"intent","id":"01J8…","verb":"resume","params":{"name":"bigjob","choice":"summary"}}
```

and never a shell string, never a command line, never a path.

The failure being designed against is not a bug in the coordinator. It is the
coordinator **compromised outright** — a bad deploy, a leaked API token, a
dependency — while it is driving boxes that run unsupervised shells with
`--dangerously-skip-permissions`. With a fixed verb set the blast radius is
bounded **by the verb set**; with command strings it is every box in the fleet.

**What that bound actually is, corrected.** This paragraph said *"someone
started and stopped some sessions"* for a year. That was true of the original
eight read-and-lifecycle verbs and stopped being true when v2 added `link`,
`unlink`, `connect` and `renew` — verbs that **write credentials**. A
compromised coordinator can put a token it controls into a member's row, and
every session that member starts afterwards is seeded with it. That is
exfiltration rather than lifecycle, and `start` + `peek` never bought it: those
read a credential, they do not replace one.

The bound is still real and still worth having. It is *"whatever the verb set
permits"* — which is why [security.md](./security.md) §6.3 lists the five
conditions a new verb must meet, and requires this paragraph to be **re-derived**
rather than repeated whenever one of them touches a credential. A fixed
vocabulary whose bound nobody revisits is a fixed vocabulary that quietly grows.

## Where the authority lives

One module, two roles, and only one of them is in the trust path.

The **coordinator** calls it to build well-formed intents. That is a
convenience, not a control — a compromised coordinator would simply not call it.

The **sidecar** calls it to validate what arrives, and that is the control. It
runs on the host, in a different process on a different machine, and it
re-validates every field rather than trusting a flag or a signature over a
payload it did not itself parse. Sharing a source file across that boundary is
fine; sharing trust across it is not.

Behind the sidecar there is a second allowlist — fleetwright's own command
registry — but **do not lean on it**:

> `POST /api/command` runs whatever line it is handed, `/login` included, and
> the sidecar holds fleetwright's token.

So the verb set below is what stands between a compromised coordinator and that
endpoint. It is not defence in depth; it is the defence. `v` is how the two ends
stay in step — **change the verb table, bump the version.**

## Envelope

Coordinator → host:

```json
{
  "v": 3,
  "kind": "intent",
  "id": "01J8ZK3QH4",
  "verb": "resume",
  "params": { "name": "bigjob", "choice": "summary" },
  "issuedAt": 1755400000000,
  "actor": "you@example.com"
}
```

| Field | Rule |
|---|---|
| `v` | must equal `3` (`PROTOCOL_VERSION` in `intents.js`). A mismatch is refused, never guessed at. |
| `kind` | `"intent"`. |
| `id` | **idempotency key**, `[A-Za-z0-9._:-]{8,128}`. Required on every intent. |
| `verb` | one of the forty-eight in `VERBS` in `intents.js`, which is the authority: the table below, the five under "The workspace", and `secrets` and `vmctl` ([credential-broker.md](./credential-broker.md), [hypervisors.md](./hypervisors.md)). Checked with `hasOwnProperty`, so `toString` is not a verb. |
| `params` | object. **Unknown keys are refused, not ignored** — see below. |
| `issuedAt` | epoch ms. Bounds replay when the host passes `maxSkewMs`. |
| `actor` | optional, `[A-Za-z0-9._:@+-]{1,128}`. Becomes `fleet:<actor>` in `createdBy`. |

Host → coordinator:

```json
{ "v": 3, "kind": "reply", "id": "01J8ZK3QH4", "ok": true, "text": "…", "sessions": [] }
```

`replayed: true` marks a reply served from the idempotency cache, or, for
`enginesignin`, one asked afresh because nothing of a sign-in's answer is
kept there ("Idempotency", below). A refused
intent also carries `error: {code}` — one of `bad_envelope`, `unsupported_version`,
`unknown_verb`, `bad_params`, `stale`, `internal`. A reply is always sent: a
coordinator that gets no answer cannot tell a refused intent from a dead host,
and "dead host" is the one it retries.

## The verb set

| Verb | Params | Mutating | Maps to |
|---|---|---|---|
| `list` | — | | `/list` |
| `status` | `name?` | | `/status [name]` |
| `peek` | `name`, `lines?` (1–500) | | sidecar-local — `GET /api/peek` |
| `health` | — | | sidecar-local — `GET /api/state` + `os` |
| `start` | `name?`, `mode?` (`safe`\|`dangerous`), `title?`, `brief?` (stored, never delivered), `profile?`, `archive?` (`owner/repo`, v11, set by the coordinator), `boxSecrets?` (`yes`\|`no`, v14, set by the coordinator), `member?` (a member's id, v19: the session runs as that member, [members.md](./members.md)), `memberName?`, `memberRole?`, `memberBrief?` (v19, set by the coordinator from the member's record), `taskId?`, `taskBranch?`, `taskRepo?` (v20: the session is the assignee's work on that task, [tasks.md](./tasks.md); all three are signed with the words), `memberEngines?` (v21, set by the coordinator: the member's engines in order, cut to what the host runs, as `claude-code,codex=<model>`; a host before 21 is sent only a member who is Claude Code alone, [engines.md](./engines.md)), `engines?` (v25, signed: a person's own engines for a start with no `member`, in the same form; refused with `member` or with no signed-in identity behind it, and a host before 25 is refused by name. A start with neither `member` nor `engines` runs Claude Code: the box drops a fleet-set `memberEngines` from it, which nobody signed. What the box leaves out of the list is in the reply, as `enginesLeftOut`, [engines.md](./engines.md), "A session of your own"), `tree?` (v26, signed: the tree a session heads when its person let it start sessions, sent only with the spawn grant the phone signs in the same request; refused from anywhere else, and a host before 26 is refused by name), `treeDepth?`, `treeParent?` (v26, set by the fleet on a start it makes for a session's ask, and removed from anything a caller sent: how deep the session is, and the session that asked for it as `<machine>/<name>`, [session-trees.md](./session-trees.md)), `checkpointBranch?` (a branch of its own, v35: its checkout is committed and pushed there on an interval, [checkpoints.md](./checkpoints.md)), `checkpointEvery?` (whole minutes, 5–240, v35; 15 when absent), `checkpointPublic?` (`yes`\|`no`, v35: `yes` lets checkpoints go to a public repository). All three are signed with the start and none is set by the coordinator | ✅ | `/new [name] [--safe\|--dangerous] [--profile=<name>] [--archive=<owner/repo>] [--box-secrets=yes\|no] [--checkpoint-branch=<branch>] [--checkpoint-every=<minutes>] [--checkpoint-public=yes]` |
| `profiles` | — | | `/profiles` |
| `resume` | `name`, `choice?` (`summary`\|`full`), `boxSecrets?` (`yes`\|`no`, v14, set by the coordinator) | ✅ | `/resume <name> [summary\|full] [--box-secrets=yes\|no]` |
| `stop` | `name` | ✅ | `/stop <name>` |
| `forget` | `name` | ✅ | `/forget <name>` — bins for seven days |
| `restore` | `name` | ✅ | `/restore <name>` |
| `purge` | `name` | ✅ | `/purge <name>` — the irreversible one |
| `answer` | `name`, `option` (1–9), `promptId?` | ✅ | `/answer <name> <1-9> [promptId]` |
| `send` | `name`, `text` (raw, up to 8,000 bytes, words and line breaks, v34), `interrupt?` (`yes`, v34) | ✅ | `/send <name> [--interrupt]`, with the words beside the line as the field `message` and never on it. Types a message into a running session's prompt as its next instructions. Only the session's own person may send; the machine checks that again from its own record. Answers `sent` (`delivered`, `typed` or `queued`), `position`, `queuedMessages`, and `interrupted` when an interrupt was asked for. `docs/task-at-start.md`, "v34" |
| `logs` | `name?`, `service?` (`hub`\|`coordinator`\|`sidecar`\|`boot`), `machine?` (18), `lines?` (1–200) | | `/logs [name\|service] [lines]`; `boot` is answered by the sidecar itself (`docs/proxmox.md`, "A machine that does not join") |
| `update` | `restart?` (`yes`\|`no`) | ✅ | `/update [--restart]` |
| `upgrade` | `apply?` (`yes`\|`no`), `held?` (v24: the id of the held-back plan `updates` showed, 16 hex digits; the box upgrades those packages only while that is still the plan, and a host before 24 is refused by name) | ✅ | `/upgrade [--apply\|--held <id>]` |
| `reboot` | `pin?`, `confirm?` | ✅ | `/reboot [pin] [hostname]` |
| `pinadmin` | `email`, `op` (`add`\|`remove`) | ✅ | sidecar-local — changes `pinned-admins.json` beside the host key, and only from an admin the box already pins, signed for this request (never a delegation). Never the first pin, which is set on the box (`FLEETWRIGHT_ADMINS`, `fleetwright-sidecar pin-admin`), and never a removal that leaves nobody who can sign. Not a shell command |
| `egressallow` | `site` (a lowercase name, never an address), `kind` (`https`\|`http`), `scope` (`me`\|`machine`), `op` (`add`\|`remove`), all v31 | ✅ | `/egressallow --site=… --kind=… --scope=… --op=…`. Taken only signed by the person asking, whatever the box's mode, and never under a delegation; `machine` only from whoever administers the box, and a pinned admin where it pins them. A host before 31 is refused by name ([egress.md](./egress.md#allowing-a-site-from-the-phone)) |
| `lasting` | `op` (`make`\|`remove`), `name` (its fleet name), `template?`, `cpus?`, `memory?`, `disk?`, `network?`, `token?` (set by the fleet, never signed), all v32 | ✅ | sidecar-local: makes or deletes a lasting machine on the signer's own Proxmox VE cluster or Xen Orchestra pool ([hypervisors.md](./hypervisors.md#a-lasting-machine)). Taken only signed by the person asking, whatever the box's mode, and never under a delegation; a host before 32 is refused by name. Not a shell command |
| `egresslan` | `to` (`on`\|`off`), v33 | ✅ | `/egresslan --to=on\|off`. Whether every session on the box may reach the box's own network through its proxy; off unless turned on. Taken only signed by whoever administers the box, whatever its mode, never under a delegation and never through MCP, and from a pinned admin where it pins them. A host before 33 is refused by name ([egress.md](./egress.md#the-machines-own-network)) |
| `updates` | — | | `/updates` |
| `channel` | `to?` (`stable`\|`rolling`) | ✅ | `/channel [stable\|rolling]` |
| `sandbox` | `to?` (`minimal`\|`browser`\|`engines`\|`browser-engines`; the last two v25, and a host before 25 is refused them by name) | ✅ | `/sandbox [minimal\|browser\|engines\|browser-engines]` |
| `labels` | `add?`, `remove?` | ✅ | `/labels [+label\|-label]` |
| `connect` | `provider?` (`claude`\|`github`\|`cloudflare`), `scope?` (`me`\|`host`) | ✅ | `/connect` lists; with a provider only `scope: host` (the box's own, admin-only) is a command, and a person's own is refused: their credentials are kept in their vault ([vault.md](./vault.md)) |
| `link` | `provider`, `secret`, `scope?` | ✅ | `/link <provider> <token> --host` for the box's own; a person's own is refused, as `connect` is |
| `verify` | `provider`, `scope?` | | `/verify <provider>` |
| `unlink` | `provider`, `scope?` | ✅ | `/unlink <provider>`, `/accounts remove <email>` |
| `forgetperson` | — (the person is the actor) | ✅ | sidecar-local — `POST /api/forget-person` on the hub's loopback: every session the person started here stopped and binned, and their Claude account, sign-ins, renewal material and vault copies deleted. Coordinator only |
| `renew` | `provider`, `clientId`, `refresh`, `client` | ✅ | `/renew <provider> <client-id> <refresh> <secret>` |
| `exchange` | `provider` (`github`\|`cloudflare`), `code`, `clientId`, `origin` | ✅ | sidecar-local — refused for a person before the code is spent: their GitHub is finished by the minter for their phone ([vault.md](./vault.md)) |
| `provision` | `platform` (`macos`\|`windows`\|`linux`\|`android`), `minutes?` (5–350), `ticket`, `repo?` (v6), `image?` (one of `RUNNER_IMAGES` for that platform, v16) | ✅ | `/provision <platform> [minutes] [--image <image>]` |
| `endrunner` | `runner` (a runner's name, `gha-…`, v23), `repo` (`owner/repo`, v23), `run` (an Actions run id, v23) | ✅ | `/endrunner <owner/repo> <run> <runner>` — cancels the run with the asking person's own GitHub sign-in from their vault; `repo` and `run` are the coordinator's, from the runner's enrolment. Sent to a permanent machine with that person's connection, never to the runner. Owner only. See [runner-central.md](./runner-central.md#ending-a-runner-early) |
| `runnerrepo` | `repo` (`owner/repo`, v6) | | `/runnerrepo <owner/repo>` |
| `linkrepo` | `role` (`archive`\|`runners`\|`templates`, v11), `repo` (`owner/repo`, v11) | | `/linkrepo <role> <owner/repo>` |
| `setuptoken` | `code?` (secret), `reply?` (a P-256 public key), `kind?` (`token`\|`login`, v15) | ✅ | `/setuptoken` starts `claude setup-token` in a pane and returns the sign-in page; `/setuptoken <code> <reply>` finishes it and returns the token sealed to `reply`. `--login` (`kind: login`) makes the whole `claude auth login` sign-in instead, which Remote Control needs, read from its own directory only and sealed to `reply` as `signIn` |
| `mint` | `repo` (`owner/repo`), `job` (a GitHub Actions job token), `key` (a P-256 public key) | | sidecar-local — `/githubaccess <owner/repo>` asks the hub what the person can do there; the token is minted and sealed in the sidecar |
| `vmlogin` | `name` (`vm-<12 hex>`), `key` (a P-256 public key) | | sidecar-local — the Claude login the box holds from the machine's owner's vault, sealed to `key`, for a machine this box made for them (by the VM's id, or for a machine on the box itself by its container's labels: [api-engines.md](./api-engines.md), "A machine on a box of your own"), still running, and only once. Coordinator only |
| `xoprobe` | `address` (host or IP, optional port), `relay?` (v12: a relay through the asking phone) | | sidecar-local — one TLS handshake and one GET of `/signin`; answers reachable, Xen Orchestra or not, and the certificate's SHA-256. Beside it, `ssh-keyscan` at the address on port 22: where no Xen Orchestra answered, `ssh` says the host keys' fingerprints and whether the machine can install Xen Orchestra there. Fanned out to every permanent machine; with `relay`, sent to the relay's machine alone and run through the phone: one attempt, HTTPS only, and no `ssh-keyscan`. A fan-out that reached nothing names a machine that can work through a phone (`relay.hostId`). Admin only |
| `xosetup` | `phase` (`begin`\|`run`\|`status`\|`cancel`\|`policy`), `job?`, `address?`, `pin?` (certificate SHA-256), `sealed?` (secret), `trust?` (`accepted`: the person accepted a certificate that does not check out), `plain?` (`accepted`, with no `pin`: the person accepted setting it up over plain HTTP), `relay?` (v12, for `begin`: every connection of the job goes through the asking phone, as TLS the machine opens; never with `plain`); phase `deploy` takes `address` and `pin` (the hex SHA-256 of the pool master's SSH host key), and refuses `relay` | ✅ | sidecar-local — onboards a Xen Orchestra pool: a signed key for the job, the admin sign-in sealed to it, steps reported as `xosetup.progress`. A job whose sealed sign-in says `purpose: policy` changes what the fleet may use instead: the pool's inventory sealed to the phone in `status`, the person's choice sealed back in `policy`, no progress events. A job begun with `deploy`, for a pool with no Xen Orchestra, installs it first with the installer's `xo-remote-deploy.sh` (the root password and the new admin password sealed in `run`), then onboards it, reporting as `purpose: deploy`. Pinned to one machine; admin only. See `hypervisors.md` |
| `xolook` | `address` (v13), `reply` (a P-256 public key, v13) | | sidecar-local — a pool's page for a phone away from it: the methods the person's token may call and the pool's hosts, VMs, storage and disks, cut to what the page draws and sealed to `reply` under `fleetwright-xolook/v1:<address>`. Sent only to a permanent machine that reported holding the asker's token for that address, the one that last reached it first. Owner only. See `manage.md`, "From away" |
| `xoact` | `address` (v13), `method` (one of `XO_ACTIONS`, v13), `args` (JSON, v13) | ✅ | sidecar-local — one of the page's actions, under the person's token, `args` held to the shape that method takes by the coordinator and again by the machine. Routed as `xolook`. Owner only |
| `enginesignin` | `member` (a member's id, v22; optional from v25, and absent is the signer's own engines, in their own engine home and against their own vault), `engine` (`codex`\|`opencode`, v22), `action` (`start`\|`status`\|`cancel`\|`signout`, v22), `reply` (optional: a key of the asking phone's that the answer is sealed to, v22) | ✅ | sidecar-local — `POST /api/engine-signin` on the hub's loopback, once the box has checked that the asker may start a session as that member: on the list the minter signed, and signed or delegated in a grant that names the member, whatever the box's mode. `start` runs the engine's own device-code sign-in in a short container with the member's engine home mounted, and answers with the page to open and the code; `status` says where it stands; `cancel` stops it; `signout` has the engine sign out. Sent to one named machine, a permanent one that acts for the asker. See [engines.md](./engines.md), "Signing in on the machine" |
| `boxengines` | `engines?` (v25: the comma list of engines turned off on this box, of `codex` and `opencode`; `""` turns none off), `providers?` (v25: the comma list of API providers turned off, of `openrouter` and `ai-gateway`), `spawnEngines?` (v26: what sessions started by sessions run on when they land on this box, as an engines line in a member's form, or `""` to leave it to the fleet's setting; it wins over the fleet's on this box, inside the engines each spawn grant was signed with, [session-trees.md](./session-trees.md), "What children run on") | ✅ | `/boxengines [--engines=<list>] [--providers=<list>] [--spawn-engines=<line>]`, each list held to its pattern by both ends, so it is names and commas and never a second flag. With no params it reads; a list sent replaces what is off of that kind, and a list left out is left as it was. Kept in the box's state directory, and health is pushed at once, as after `sandbox`. Answers `{ ok, text, enginesOff, apiProvidersOff }`, and from 26 `spawnEngines`: the line, `""` when not set on the box, null when the box cannot read it. `spawnEngines` is kept as `spawn-engines` beside the two lists, checked as an engines line before it is written, and a write naming it to a box under 26 is refused by name rather than dropped. On a custom image an `engines` write is refused and nothing is written, and so is one while the box cannot tell which image it is on; `providers` alone still applies. A setting, so it goes to one named box or fans out over a tag, and only to a box's admins (`administers`); on a box that pins its admins a write is box-wide, taken only from a pinned admin (`isBoxWide`). Not offered by the MCP server unless an operator allows it (`DEFAULT_DENY`). See [engines.md](./engines.md), "The image, and narrowing it, on a box" |

`provision` is the other odd one, and in the opposite direction: every verb
above acts on a host that has already enrolled, and this one asks for a host to
come into existence. What makes it safe is what it cannot say — no workflow
file, no ref, no inputs, only a platform from a fixed list, a number of minutes,
and where. The workflow file is derived from the platform, so a compromised
coordinator can ask for a Mac and cannot ask somebody's GitHub token to run
something of its choosing. `ticket` and `repo` are the exceptions to "the caller
supplies the params": the coordinator sets both and overwrites whatever arrived.
`ticket` is what tells the fleet whose runner this will be; `repo` is the asking
person's own runner repository, absent for somebody who has not set one, who
gets the fleet's off the config frame. `runnerrepo` is the check that comes
before a repository is saved — public, reached by the Fleetwright GitHub App
with Actions write, and which runner workflows it carries — asked with the
person's own GitHub connection and changing nothing. See
[runner-central.md](./runner-central.md#your-own-runner-repository).

`endrunner` is `provision` run backwards, and holds to the same rule: the
caller says which runner and nothing else. `repo` and `run` are set by the
coordinator from the runner's enrolment, the repository and the run GitHub's
own job token named when it joined, and replace anything that arrived, so a
caller cannot point a person's GitHub connection at a run of its choosing.
Only the runner's owner may ask, an admin included; somebody else's runner, a
name that is not a runner and one that has gone are refused alike
(`unknown_host`), so asking is not a way to learn which exist. A box older
than 23 is refused by name before anything is sent.

`linkrepo` is `runnerrepo` for any role of a linked repository: `archive`
(private and writable), `runners` (the runner check itself) or `templates`
(readable), asked with the person's own GitHub connection on a permanent box and
changing nothing. A new verb rather than a `role` on `runnerrepo`, because an
older host would drop the role and refuse a private archive for being private.
Beside it, protocol 11 gave `start` an `archive`: the starter's own linked
archive, set by the coordinator and removed from anything a caller sent, as
`provision.repo` is. It reaches the hub as one `--archive=owner/repo` token and
is kept on the session's record. A host older than 11 is not handed it, and the
start goes ahead with a reply saying the session will not be archived. See
[linked-repos.md](./linked-repos.md).

Protocol 14 gave `start` and `resume` a `boxSecrets` the same way: `yes` when
the session's owner administers the box, `no` otherwise, set by the coordinator
once the box is chosen and removed from anything a caller sent, and decided
again on a resume for the session's owner rather than whoever pressed it. The
hub keeps it on the record and answers a `fleet-secret` from the box's own
store only on `yes`, or for a session somebody on the box started; every other
session gets its owner's vault alone. Absent, from an older coordinator, is
`no` for anybody the fleet started. A host older than 14 is not handed it, so a
`secret` start for somebody who does not administer such a box is refused
`host_outdated` rather than sent. See [security.md](./security.md) G12.

`mint` is one of three verbs nobody calls. A runner sends a `mint` **frame** up its
own socket when one of its sessions' git asks for a repository; the coordinator
relays the ask to the minting Worker, a separate script that holds the fleet's
GitHub App key, over a service binding — that is not this verb at all. Only
when the Worker holds no key or cannot be reached does the coordinator send this
verb, as the runner's owner, to each of their permanent boxes in turn until one
holding the key answers. `dispatch` refuses it from any caller and the
MCP server does not offer it. Its three params are each held to one shape and
none of them reaches a command line: the sidecar verifies `job` against GitHub's
own keys, checks that its audience binds this `repo` to this `key`, asks the hub
only `/githubaccess <repo>`, and seals the token it mints to `key`. So the reply
the coordinator relays is ciphertext. See
[runner-central.md](./runner-central.md#private-code-on-a-runner).

`forgetperson` is another. The coordinator sends it to each of the fleet's own
boxes when somebody is removed, with the person as the actor and no params, and
keeps sending it until the box says it is done; `dispatch` refuses it from any
caller with `coordinator_only`, and the MCP server does not offer it
(`COORDINATOR_ONLY`). The sidecar takes the address from the actor alone and
asks the hub on `/api/forget-person`, a loopback route no command surface
reaches, which stops and bins every session the person started there, marked
not to resume on boot, and deletes their Claude account, their GitHub and
Cloudflare sign-ins with the renewal material, and what the vault gave the box
for them. It adds no reach: `forget` of each session and `unlink` of each
sign-in could already be asked by name. An older box answers `unknown_verb`,
which the coordinator treats as not done: it asks that box the old `stop` and
`unlink` meanwhile, and `forgetperson` again when it reconnects. See [security.md](./security.md) G13.

`vmlogin` is the third. A machine made on somebody's pool used to boot with
their Claude login on its cloud-init drive, which every box holding the pool's
token may export through Xen Orchestra ([security.md](./security.md) G14). Now
the machine asks once it has enrolled, with the `claude-login` **frame** a
runner sends and no job token, and the coordinator sends this verb, as the
machine's owner, to the boxes holding their pools until the one that made it
answers; the others say `notHere`, and a box from before the verb answers
`unknown_verb` and is passed over. The box hands the login only to a machine it
noted making, by the VM's id Xen Orchestra gave it, still under that name and
running, and only once, sealed to `key`, so the reply the coordinator relays is
ciphertext. `dispatch` refuses it from any caller with `coordinator_only`, and
the MCP server does not offer it (`COORDINATOR_ONLY`).

`enginesignin` writes a credential, so the bound at the top of this page is
derived again for it, as that paragraph asks. **What a compromised
coordinator gains is nothing it can do alone, and against a phone that
checks, no code of its own.** A box takes the verb only with a custodian's
signature over it, or a delegation that names the member, so the
coordinator cannot start a sign-in or sign a member out by itself; the
sign-in the engine makes never leaves the box, and no answer carries a
token. A `start` is taken only by a box approved for that member's vault,
which the box hears from the vault in an answer the minter signs
([vault.md](./vault.md), "On the box"), so it is not the coordinator's to
say.
What the coordinator carries back, for a phone, is ciphertext: the phone
sends `reply`, a key it made for the one request, inside what it signs,
and the box seals to it the page, the code, who is signed in and where the
sign-in stands, with the box's own key and its signature over
`signingInput('engine-signin-answer', { v: 1, id, host, member, engine,
url, code, at, signedIn, state, detail, expiresAt })`, `id` being the
request's own id and `host` the hash the vault names that box's grant by.
The phone opens it, compares that hash with the grants in the member's
vault `list` answer, which the minter sealed to it, checks the signature
over everything it opened, and only then shows anything, and in that
sheet it shows nothing that came from outside the seal. So the
coordinator does not read the code and cannot enter it first; a payload it
seals itself to `reply`, which is a public key, is signed by no approved
machine; an older genuine answer is over another id; the account a sign-in
ended on is the box's signed word; and so is the sentence that says how an
attempt ended.

**Both halves of that bold sentence were false as first merged**, and a
second outside review showed each against the code. *No code of its own:*
`state` and the engine's `detail` were beside the seal and unsigned, and
both phones drew a refusal's `text` and a failure's `detail` as they
arrived, so a coordinator put a sentence naming its own code in the sheet,
beside a page button that had passed every check. They are now inside the
seal, signed, and a phone writes a refusal in its own words. *Only by a
box approved:* the vault's answer to a box was sealed to a key the box
sends in the clear and was signed by nobody, so the coordinator could
write it, approval and items both. The minter now signs it and a box
takes nothing from one that is not.

**Still open**, and [engines.md](./engines.md) says so under "What it does
not stop": a phone that skips the checks; a phone or a box from before
those two fixes; and the MCP path, which sends no `reply`, is answered in
the clear, and is told after every answer that none of it is verified and
that the coordinator can read the code and enter it first. The page half
of "The exclusion that got answered" below is otherwise closed for this
verb.

It is one verb with an `action`, which "The workspace" below argues
against for `files`. The argument there is that a scheduler and an MCP
server could not tell a read from a delete. Here all four actions are one
custodian's act on one sign-in, held to one rule by the box, routed to one
named machine, and none is offered to an agent unless an operator says so;
`status` answers with the code, so it is checked as `start` is and gains
nothing from being a read. The one place the difference matters is the
audit ring, and the coordinator leaves `status` out of it there. A new
verb needs no version, and this one carries 22 for the reason `xolook`
carries 13: the number is how the coordinator knows a box has the verb
before it asks, so an older box is refused by name, as a machine to
update, and is never sent it. The health field and the event that come
with it (`engineSignins`, `engine.signin`) are read only from a box that
speaks 22.

**Protocol 25: every person runs every engine** ([engines.md](./engines.md)).
Before it, an engine was a member record's, `enginesignin` always named a
member, and only admins and managers file members, so Codex and OpenCode
were theirs to hand out. 25 adds one parameter, stops requiring another,
gives a third two more values and adds one verb, and changes the meaning of
nothing an older envelope could say:

- `start.engines`, signed, is a person's own list for a start with no
  `member`. It is in what the person signs, so the coordinator passes it on
  whole and the box cuts it to what it runs; `memberEngines` stays the
  coordinator's, from a member's record, and a box drops it from a start
  that names neither, which runs Claude Code. A start with both is
  `bad_params`.
- `enginesignin.member` is no longer required. Absent, the sign-in is the
  signer's own: their engine home, their vault, their own signature or a
  delegation of theirs that carries `enginesignin`. Every envelope before
  25 carried `member`, so every one of them still means what it meant. The
  append-only test checks when a parameter arrived, and this one arrived
  in 22.
- `sandbox.to` takes `engines` and `browser-engines`, the two published
  images with Codex and OpenCode. A box older than 25 would answer
  `bad_params`, so the coordinator refuses those values to it as a machine
  to update.
- `boxengines` is new: a box's own narrowing of what its image can run, set
  by its admins.

**What a compromised coordinator gains, derived again for the two that touch
a credential or what a box runs.** A sign-in for yourself is still the
person's own act: the box takes it only over that person's signature or a
delegation they made that carries the verb, never over an actor the
coordinator names, and the answer is signed and sealed as a member's is.
`boxengines` writes no credential and names nothing free-form: two lists,
each a subset of a fixed set, and only from a box admin, and on a box that
pins its admins only from a pinned one. The most it does
is turn engines off, or on again up to what the image and the box's own
environment allow, which narrows what sessions there can run and never
widens it past the image. `sandbox` was already a bounded enum, and two
more values are two more tags on the repository the box was configured
with.

25 also brings health fields (`enginesImage`, `enginesOff`,
`apiProvidersOff`) and a second shape of entry in `engineSignins` for a
person's own sign-in, `{ owner: "person.<tag>", engine, since }`. The
coordinator shows such an entry only to the person whose tag it works out
from their address, an admin not included, and only from a box that
speaks 25; no address travels.

**Protocol 26: a session may start sessions, if its person let it**
([session-trees.md](./session-trees.md)). A person turns on Let it start
sessions in New session, and the phone signs the start with a new `tree`
and, in the same request, a **spawn grant**: a delegation with one more
signed key, `spawn`, naming the tree, how deep its sessions may go, how
many a day, in which mode and on which engines
([signed-intents.md](./signed-intents.md)).
The session asks its own box over its hook socket, the box puts it to the
coordinator in a `sessionask` frame answered by `sessionanswer`, and the
coordinator starts the child under the grant. 26 adds three parameters to
`start`, one to `boxengines` and a frame, and changes the meaning of
nothing an older envelope could say:

- `start.tree`, signed, and refused unless the request carries a spawn
  grant by the same person for that tree.
- `start.treeDepth` and `start.treeParent`, the fleet's to write
  (`setBy: 'fleet'`), only on a start it makes for a session's ask, and
  removed from anything a caller sent. A grant without `spawn` never covers
  a start that carries either.
- `boxengines.spawnEngines`, what a box's admins set for children that land
  on it, kept on the box and winning there over the fleet's setting
  (`/api/spawning`), and box-wide on a box that pins its admins. Either
  setting only narrows what a grant was signed with: the spawn grant's
  `engines` is the fleet's setting as the phone read it, and a box runs a
  child only on that line narrowed by its own.
- Health, from a box that speaks 26 and from no other: `startsSessions`,
  whether a session there may start sessions, which needs its sessions
  contained with their own hook sockets; `spawnEngines`; and each session's
  `tree`, `treeDepth` and `treeParent`.

**Why an older box is refused rather than sent it.** A host under 26 would
drop `tree` and start a session that can start nothing; drop
`spawnEngines` and answer ok having changed nothing; and rebuild a spawn
grant without `spawn` and find it badly signed. So the coordinator heads no
tree on one, places no child there, and refuses the setting by name, before
anything is sent.

**What a compromised coordinator gains** is bounded by the box, which
checks the tree against what the person signed whatever its signature
mode: under a live spawn grant, up to the grant's day of children on each
box, at any depth the grant allows, with any task, as exactly the grant's
member or the person where it names none, in the grant's mode, on the
engines it was signed with, on a box whose sessions are contained. [security.md](./security.md) derives it in full.

`renew` is the odd one and is worth a sentence. Every other verb here is
somebody asking a host to do something; this one is the coordinator **handing a
host what it needs to stop asking**. A GitHub App user token lasts eight hours
and is not renewed by being used — only by an explicit exchange that needs the
App's client secret — so without this the refresh token arrived at the
coordinator and was discarded, and every App connection died overnight.

`exchange` is `renew`'s companion, and turns the flow the other way round. A
host that holds the App's client secret (it arrives on the config frame) mints
a PKCE verifier when it answers `connect` and puts only the challenge on the
catalogue entry; the coordinator builds the challenge into the authorize URL,
and when the callback brings the code it does not exchange it — it sends it
down this verb to the host that can. The host exchanges with its verifier and
its secret, stores the token by its own `/link`, and the renewal material by
its own `/renew`. What a compromised coordinator sees at link time drops from
"the access and refresh tokens" to "a code it cannot spend". A host that
predates the verb never offers a challenge, so the coordinator exchanges as
before and never sends it this.

It is sent **once**, at the end of the OAuth flow, and the host renews on its
own timer from then on. The material lands in a third file that no session is
ever given: an access token in a container expires in eight hours, and the
thing that replaces it must not travel with it. See
[accounts.md](./accounts.md) for the custody argument and `trust.md` for the
rule it follows.

## The workspace

Five verbs rather than one taking an `op`. A single `files` verb with
`op=list|read|write|delete` would be a remote procedure call in an intent's
clothes: the scheduler could not tell a read from a delete, `mutating` would
have to be wrong on one side or the other, and the MCP server could not withhold
the destructive half — which it does, by default.

| verb | params | mutating | command |
|---|---|---|---|
| `files` | `name`, `path?` | | `/files <name> [path]` |
| `readfile` | `name`, `path` | | `/readfile <name> <path>` |
| `writefile` | `name`, `path`, `content` | ✅ | `/writefile <name> <path>` |
| `copyfile` | `name`, `path`, `to` | ✅ | `/copyfile <name> <path> <to>` |
| `deletefile` | `name`, `path` | ✅ | `/deletefile <name> <path>` |

**`path` is the one exception to "no verb accepts a path", and a narrow one.**
The original rule was about `start`: fleetwright's `/new <name> <path>` takes any
path with no validation, so the parameter simply does not exist here and no
validator has to be correct about it. That is unchanged — `start` still takes
none. A workspace path is a different animal: relative by construction, confined
to one podman volume holding nothing but that session's own work, and checked
twice. See [filesystem.md](./filesystem.md).

**`content` is `raw`, not `text`.** Every other prose parameter goes through
`cleanText`, which collapses runs of whitespace and strips control characters —
right for a title, catastrophic for a file, which would come back reindented and
with its blank lines joined while reporting success.

**`answer` is an ordinal and never text**, and that is the whole of its design.
`send-keys` into a Claude Code pane reaches `!` bash mode, slash commands, and a
root shell after one Ctrl-C — so a `reply { text }` verb would be strictly worse
than the shell string design.md §5 forbids, because it would look bounded and
would not be. An ordinal selects an option the HOST published: a compromised
coordinator can pick one and can never originate one.

`promptId` closes the temporal hole. A notification tapped four minutes late
would otherwise send `2` to whatever dialog is on screen now — a different
question, answered confidently, by somebody who never saw it. The host
recomputes the id from the live pane and refuses if it moved.

Note that adding this verb needed **no protocol bump**: an older host answers an
unknown verb with `unknown_verb`, which is a named refusal rather than a silent
failure. Adding a PARAMETER to an existing verb is the thing that strands a
fleet — `bad_params` arrives after the version check has already agreed — which
is why `title`/`brief` cost a version and this did not.

**`logs` takes an enum, not a service name.** The host runs `journalctl -u <x>`,
and the difference between an enum and a string is the difference between naming
the three units this project installs and handing a remote caller the unit
namespace of the box.

**A session's logs are a different question from a service's.** `peek` shows the
live pane — what a session looks like *now*. `logs <name>` shows what it *said*:
the container's stderr, which outlives the pane. That distinction matters most
exactly when it is hardest to get at, because a session that died has no pane
left to peek and the reason it died is in the container's output. A name beats a
service when both arrive, since naming a session is the more specific request.

**Health says which of the three a box can answer for.** `logs` on the health
frame is the subset of `hub`, `coordinator` and `sidecar` whose unit is
installed on that box, so a screen offers a button for exactly those rather
than three where one says "no log entries" about a service that was never
there. The chat surface has always filtered this way; a phone drawing a list
of machines cannot ask per row, so the answer travels with health. `null` is
*cannot tell* — a host older than this field — and the verb still works there.

**Health says what a box puts into every session, as a number.** `houseRules`
on the health frame is the size in characters of the file a box writes into a
new session as `~/.claude/CLAUDE.md`. A number rather than a flag because the
size *is* the fact worth knowing: rules are read on every turn of every session,
so a 2,000-token house style is a 2,000-token tax on a one-line question, and a
boolean would leave the one decidable question unanswered. Three states: a
count; `0` for a file that is present and **not in use** (over the cap, empty,
unreadable — a fault somebody should see rather than silence); `null` for no
file at all, which is the normal case and also what a host too old to send this
reads as. Nothing about the rules crosses the wire — not the content, not even a
name. There is no verb that sets them; putting the file on a box needs a shell
on that box, which is the same bound `profile` has and one fewer thing than
`profile` needs.

**Health says how full each running session's window is, as a count.** `context`
on each session record is `{ tokens, model }`: the tokens that were in the
window at the last assistant turn (what was sent, what was newly cached, what
was read from cache — the same sum Claude Code's own status line draws) and the
model that answered, both read off the transcript by whichever process can see
it. Inside a sandbox that is the hook, which posts it with every lifecycle event
because the volume is the session's and the hub cannot read it; for a session on
the box it is the hub, reading the file the SessionStart hook named, only when
it has changed. No window size and no percentage: the transcript does not say,
and a table about somebody else's models would be wrong the week one changed.
`null` is *cannot tell* — not running, no turn yet, an older host — and a
screen draws it as nothing rather than as empty. `src/core/context-usage.js`.

**Health, `list` and `status` say what a session cost, how its run spent its
time, and since when it has been blocked on a person.** Three fields on each
session record, all additive and all `null` for *cannot tell*:
`awaitingSince` (epoch ms, a floor: the earlier of the hook's moment and the
watcher's first look), `phases` (`{ since, current, currentSince, workingMs,
awaitingMs, readyMs }`, closed time per phase for this run, so a client adds the
open stretch on its own clock) and `spent` (`{ usd, complete, inputTokens,
outputTokens, cacheReadTokens, cacheWriteTokens, asOf }`, Claude Code's own
`cost-state` figure, at API prices, never computed by the fleet). The `list`
reply also carries `prompt` and `startedAt` now, which health always had and
the reply the phones read never did. `openapi.json`'s Session schema is the
contract; [`telemetry.md`](./telemetry.md) is the reasoning.

**The Claude row of a person's connections says how much of their limit is
used.** `connect` (the listing) returns `connected`, and the `claude` row now
carries `usage: { checkedAt, windows, why }`, where `windows` is the four
rate-limit windows Claude Code's own `/usage` draws — `fiveHour`, `sevenDay`,
`sevenDayOpus`, `sevenDaySonnet`, each `{ used, resetsAt }` with `used` a
percentage and `resetsAt` epoch ms — or `null` with `why` saying what stopped
the box asking (an expired credential, a refused token, an answer in a shape
this version does not read). It is on the ACCOUNT's row and not on the health
frame because an account is a person's, not a machine's: the same address
linked on three boxes is one plan with one window, and the coordinator's merge
of the listing keeps the freshest box's answer. The box asks because the token
lives there (`src/core/usage.js`, every `FLEETWRIGHT_USAGE_CHECK_MS`, ten
minutes, 0 off), on exactly the terms that file sets out: the shape the
endpoint answered with is what is read, and anything else is *cannot tell*
with a reason, never a number. `null` on the whole field is a box that has not
asked yet, one where it is off, or an older host. It is the difference between
"sessions are failing" and "sessions are failing because this plan is out
until 15:10".

**Health says what a box runs and what its disk holds, as two versions.**
`version.head` is what the service sending the frame is running — from inside
a process the install root resolves through `current` to the real directory,
so a sidecar that was never restarted keeps reporting the release it started
on. `version.installed` is what `current` points at: what the box would run
after a restart. A phone draws the difference as `main-102 installed, restart
waiting`, and draws it *before* anything about downloads, because "up to
date" used to be decided by what was left to fetch — which was nothing, about
a service fourteen releases behind its own disk. `installed` is absent on a
checkout, which has no second answer, and on a host too old to send it; a
phone with only `head` says what it always said.

**Health says whether root's half of a box is the release's.** `version.helper`
is `"current"`, `"stale"`, or `null`. The update helper is what every update
runs as root, and the installer is the only thing that writes it; a box whose
helper the installer never refreshed takes every update, restarts its services
from the marker, and refreshes nothing root owns — the units, the hook and the
sudoers rules stay as an earlier installer left them. One box did exactly that
for two days, and the only place that said so was a warning in the hub's
journal. The host establishes the fact without root: the release ships its copy
of the helper under `install/`, the installer writes exactly that copy, so the
same bytes is a heal that ran and different bytes is one that did not. Compared
against the tree the sidecar runs rather than `current`, because `current` is
newer than the helper for a few seconds between an update's symlink swap and
its heal. A phone adds `update helper out of date` to the row *beside* what the
box runs, not instead of it — a box can be up to date on downloads and still be
in this state — and the host page says what still works before what to do. The
one command, with the real path, comes from the host in the `updates` reply;
neither phone carries a shell command of its own. `null` is cannot tell: a
checkout, a box with no helper, or a host too old to say.

**`reboot` keeps all three of the chat flow's confirmations, unchanged.** Sending
it bare is step one: the host says what will be lost — every running session, by
name — and issues a six-digit pin. Sending it again with the pin *and* the
hostname is step two. Two round trips, deliberately: a remote reboot should be
**harder** than a local one, not easier.

The hostname is either of the box's two names: the kernel's, or the one it has
in the fleet, which is the only one a phone shows. The second is kept where only
the sidecar can read it, so the sidecar says it beside the reboot, as
`fleetName` on `/api/command`. A box that read it for itself found nothing,
and refused every reboot from a phone with *"This box is RPI-7550-ARM, not
rpi-7550"*.

A boolean `confirm: true` would be one tap from a phone in a pocket, and a token
the coordinator minted would let a compromised coordinator mint its own. The pin
is issued by the **host**, which is the party that would be rebooted.

**A Mac is not rebooted or upgraded from the fleet, and its health says so.**
A box reports a `platform` block on `/api/state` and on its health frame:
`os` (`linux` or `darwin`), `service` (`systemd`, `launchd` or `none`),
`selfRestart` (the hub restarts itself to apply an update, which it can under
systemd, or under launchd where the plists say so), `autoRevert` (the update
watchdog is installed and its window is not zero, so a release that does not
start is put back), and `sandbox`, `systemUpgrades` and `reboot`, each
`available` or `unavailable`. A Mac says all three are unavailable: it has no
session sandbox, FileVault leaves a Mac rebooted from afar at its unlock
screen, and its system updates are installed on the Mac. The coordinator
refuses `reboot` and `upgrade` for a box that says `unavailable`, before
anything is sent, with `error.code` `platform_unavailable` and a sentence that
names the machine; a box that sent no block is asked as before and answers for
itself. The block is additive and changes no protocol version. A box too old
to send it has not said, which every reader takes as cannot tell and never as
available, and the coordinator keeps each field only as one of its own words,
dropping a block with none left. Both phones send an update's restart only to
a box that says `selfRestart: true` or sent no block, and neither maps
`platform_unavailable` to a word yet: they show the coordinator's sentence.

**`pinadmin` changes who a box takes that from, and only a pinned admin may.**
A box can pin its own admins (`src/fleet/host/pinned-admins.js`,
`signed-intents.md` "Pinned admins"); while it pins nobody it takes the
coordinator's word, exactly as before. Once it pins somebody, `reboot`,
`upgrade apply=yes` or `held`, `update`, `channel` and `sandbox` with a `to`, and a
`restore` of somebody else's work need one of them, signed or delegated. `pinadmin` itself takes `email` and `op` (`add`
or `remove`) and needs the signature of an admin the box already pins, made for
this request: a delegation is refused, because it is the coordinator holding a
standing permission. The **first** pin never comes over the wire, since a
coordinator can list a throwaway account as a member and the minter would list
its key; whoever runs the box sets it there. Nor does a removal that leaves
nobody who **can sign**, the last name or the last whose key the minter lists,
which would leave the box refusing everybody or hand it back to the
coordinator's word. A box
says whom it pins in its health (`admins`), which is also how a phone knows the
verb exists there; a box from before answers `unknown_verb`.

**`updates` answers both questions at once, and that is the whole point of it.**
`update` is this software; `upgrade` is the operating system. They are different
subjects with different answers, and the app's Check button asked only the
second — so a real fleet showed *"The box is up to date."* printed directly
above *"running 0223f94 · 1 commit behind"*, with an Apply update button beside
it. Both sentences were true. Neither said what it was about.

**And what the last update left undone.** Each step of an update that can
fail on its own — the session image pull, the credential tidy, the root
repair on a packaged box — is recorded by the host as it is known
(`src/core/update-outcome.js`, `<state dir>/last-update.json`), and `updates`
reads it back: `waiting.incomplete` is one sentence naming what did not
finish and why, or `null` when the last update finished what it recorded or
there is no record. For the root repair, why is the helper's or the
installer's own `FAIL` line, or a plain statement that nothing it printed
says why (`docs/packaging.md`, "Why it stopped is the box's own sentence"). The reply's text leads with the same sentence. The
sidecar carries it into the health frame as `updates.incomplete`, and both
phones say *last update incomplete* on the machine's row where they would
otherwise say *up to date*, with the sentence on its page. It stays until an
update finishes the step: a pull that failed and said so in paragraph three
under `ok: true` is how boxes stayed on an old image while the fleet called
them current.

Two verbs would have been two round trips and two chances to render them apart.
One answer cannot disagree with itself, and every line in it names its subject.

It is a **new verb rather than a `check` parameter on `update`**, which is the
rule at the top of this page paying for itself: adding a verb is free, because
an older host answers `unknown_verb`. Adding a parameter is a flag day — v3
hosts were in the field the morning this was written.

It also **forces** the app-side check. The commit count in a health frame comes
from a cache refreshed every fifteen minutes, which is right for a frame sent
every fifteen seconds and wrong for somebody who just pressed a button.

**And it carries the next answer, not only the count.** "1 package can be
upgraded" and "0.3.1 is waiting" are facts that ask a question each — which
package, and what is in it — and both answers existed on the box or one fetch
away. `waiting.system.packages` names the packages; `waiting.app.notes` is the
changelog sections between the version the box runs and the one waiting, read
from `CHANGELOG.md` at the release's tag (the same parser the stores use, so a
phone and TestFlight describe a version in the same words), newest first, one
fetch per version. Both come after the three summary lines in the reply's
text, so a chat reads them as prose; the row's own sentence stays the count.
`notes: null` is cannot tell — GitHub could not be reached, and the reply says
so — and never "a release with nothing in it".

**And what the box allows.** `waiting.grants` is `{ upgrades, reboot }`, both
booleans, read from the box's own env file; the sidecar carries it into the
health frame as `updates.grants`, null from a hub too old to send it. A phone
draws Reboot only where it would work, and where it would not, the one line
that changes that: `sudo fleetwright grant reboot on`. There is no verb to
change a grant, on purpose — it is a root-owned sudoers rule, and a service
that could write it for itself would already hold the privilege.

**And what Apply system upgrade leaves, with what upgrading it would do.**
apt keeps back a package whose new version needs another package installed or
removed, and the system upgrade is exactly `apt-get upgrade`, which keeps it
back. So rpi-7550 said *"1 package can be upgraded"* (`rpd-applications`, a
Raspberry Pi OS metapackage) over a button that could never upgrade it.
`waiting.system.held` names those packages (`[{ name, from, to }]`; `[]` none;
`null` cannot tell, never drawn as none), leaving out what the operator holds
with `apt-mark hold` and the fleetwright package, which has its own door.
`waiting.system.heldPlan` is what upgrading them would do, read off
`apt-get -s install --only-upgrade`: `{ id, install, upgrade, remove }`, or
`null` when nothing is held or the plan cannot be read. The reply's text says
the same in words, and the row's count adds *N held back*.

**`upgrade` with `held` upgrades them, by that plan and no other** (protocol
24). The phone shows the plan and asks; a yes sends its `id`. The host works
the plan out again and refuses unless it is the same, with the plan as it is
now at the top level of the reply (`heldPlan`) for the phone to ask again. On
a match it writes the names and the id to a request only the service user
writes and starts `fleetwright-upgrade-held.service`, whose root script
(`install/fleetwright-upgrade-held`) believes none of it: every name must be
one apt says is held back right then, and the id must be the plan root works
out itself, before it runs `apt-get install --only-upgrade` with the system
upgrade's conffile answers. `apply` and `held` together are refused. An older
host is refused by name by the coordinator, as a machine to update, because
dropping `held` would turn a yes into a report. A box whose sudoers rule
predates the unit says so, with the repair that lays it.

**`channel` is what makes `update` mean anything.** It decides which releases a
box is eligible for: `stable` takes published releases, `rolling` takes the
newest build of `main` on every merge. Changing it installs nothing by itself.

It exists because the answer used to live in `/etc/fleetwright.env`, which is
root-owned and installed `0600` — so changing an update channel meant SSH, on a
product whose premise is that nothing should. The stored answer is one word in
the state directory, which the service owns and can write.

**The environment still wins, and setting it refuses rather than being
overridden.** `FLEETWRIGHT_RELEASE_CHANNEL` is what configuration management sets,
and a phone quietly writing a file the next read ignores would be this
repository's recurring failure exactly: true where it was written, quietly false
one layer up. The refusal names the file to edit instead, and health carries
`channelPinned` so an app shows the answer without offering the change.

The channel travels **with health**, not fetched per host when a screen opens —
a list of machines would otherwise be a round trip per row. `null` there is
*cannot tell*, meaning a host older than this verb, and must not be rendered as
`stable`.

**`sandbox` is `channel`'s sibling, deliberately.** It decides which of the
published images new sessions run in: `minimal` has no browser and is the
default, `browser` is the same image with Chromium, and since 25 `engines`
and `browser-engines` are each of those with Codex and OpenCode (`:engines`
and `:web-engines`), which is how a box comes to run them
([engines.md](./engines.md), "What a machine reports"). Same storage, same
"travels with health so a list of machines is not a round trip per row", same
`null` meaning *cannot tell*.

**Not the same environment rule, and the difference was a bug somebody hit.**
The installer writes `FLEETWRIGHT_SANDBOX_IMAGE` into `/etc/fleetwright.env` and
never writes the channel's variable — and until it stopped, it wrote the
default, the same value the hub derives when the variable is absent. Under
"the environment wins" that made the picker dead on every installed box: the
first tap answered "set on the box, remove it from /etc/fleetwright.env" about a
choice nobody had made. So for `sandbox` the rule is: an environment value
naming one of our tags is the variant the box **starts on**, and the stored
word wins once somebody chooses; an environment value naming anything else — a
`localhost/` build, a digest, a tag we never published — is a pin, reported
as `custom`, because there is nothing here to switch it to.

**The rule for any setting a phone can change, written down once.** The
installer writes into `/etc` only what a person answered or what identifies
the deployment, never a default the code already knows. A setting with a verb
reads its environment variable as the starting value when that value is one
the verb could have chosen, and as a pin when it is not — and reports which,
so an app shows an answer without offering a change it cannot make. A default
that needs to reach every box should arrive on the config frame, not be
written into every box's file.

**A bounded enum, never an image reference.** A verb that took an image name
would let a coordinator point a box at any registry on the internet and run
somebody's credentials inside whatever came back. The fixed verb set bounds
nothing the moment one of its verbs takes a free-form string.

**A session asks for a browser by ROUTING, not by naming an image.** There is no
`variant` parameter on `start`, and that is the flag-day rule paying for itself
again: a new verb costs an old host an `unknown_verb`, a new parameter costs
every host at once. So the question travels beside the intent, in the envelope
that already exists:

| Ask | How |
|---|---|
| a session that can open a browser | `start` with `tag: browser` |
| this box's default | `sandbox { to }` with `host: <name>` |
| every box with a label's default | `sandbox { to }` with `tag: <label>` — a fan-out |

**A setting is not new work, and `channel` was routed as though it were.**
`channel`, `sandbox` and `labels` change what a box *is*; none of them starts
anything. They fell through to the placement path that ranks by free capacity
and round-robins, which was wrong twice over and both halves were reachable from
a phone: a **full box could not be configured at all** (`schedulable()` drops it,
so the answer was a capacity error about a setting), and **`tag` silently picked
one** of the matching hosts and reported success without saying which.

They now sit with `update`, `upgrade` and `reboot` — questions about one box,
answered whether or not it is busy — and `tag` **fans out** over every reachable
host carrying it, which is what makes "per label" a real answer rather than a
description of round-robin. `reachable()` and not `schedulable()`: a degraded box
is exactly the one somebody wants to move off rolling.

`reboot`, `upgrade`, `update`, `pinadmin` and `logs` deliberately do **not**
fan out on a tag. "Reboot everything labelled prod" is a fleet-wide outage
expressible in one line, and four apt runs merged into one reply answers
nobody. Changing who a box takes its reboots from is one box, said out loud,
for the same reason.

`browser` is an **auto label** (`src/fleet/host/auto-labels.js`), derived from
the image the host actually resolves rather than from the one it was configured
with — so changing the variant from a phone changes what `tag: browser` finds,
with nobody maintaining a list. `codex` and `opencode` are auto labels too,
since 25, from the engines the box actually runs once its image and its own
settings are both counted, so `tag: codex` finds a box a Codex session can
start on.

Running sessions keep the image they started in. The new image is fetched when
the next session needs it, not inside the verb: pulling 400MB in a command meant
to answer a phone would block the reply past every timeout on the way.

**`labels` is the third sibling, and the one the other two aim through.** A
label is what `tag` matches on, so it decides which boxes a fan-out reaches.
They came from `FLEETWRIGHT_LABELS` in a root-owned env file and from
`auto-labels.js`, so "this box is on the noisy switch, keep long jobs off it"
was a decision somebody could make and not express.

Three sources, and the source travels as data:

| Source | Where from | Removable from an app |
|---|---|---|
| `auto` | the machine's own facts — os, arch, distribution, browser, and since 25 the engines it runs | no |
| `env` | `FLEETWRIGHT_LABELS`, set at install | no |
| `set` | added from an app | yes |

**An auto label cannot be switched off from a phone,** and the refusal says
where it comes from. `arm64` is a fact; a fact somebody can turn off is not one,
and `tag: arm64` finding a box that turned its label off is the scheduler lying
about what it matched. An app that showed a flat list would offer a Remove that
gets refused — a control that exists and does not work, which is C-2 in the
place it is easiest to get wrong.

**`add` and `remove`, never a list.** A `set` that replaced the whole list makes
two people editing labels from two phones a last-write-wins race over a value
neither of them read.

`FLEETWRIGHT_LABELS` lives in the **sidecar's** environment, which fleetwright
cannot read — so the sidecar carries what the box is already labelled beside the
command, the same way `provision` carries the runner repository. Without it,
`/labels -arm64` would answer "this box does not have that" about a label the
app is displaying.

`update`, `upgrade` and `reboot` join `logs` in going to one named box, for the
same two reasons: merging four apt runs into one reply answers nobody, and the
new-work path filters on free capacity — a full box can still be updated.

It is also the one read that is **not** a fan-out: three journals merged into one
stream is something nobody can read. It goes to one named box — with a single
host there is no choice to make, and with several it refuses and names them,
exactly as an ambiguous session name is refused rather than resolved by
iteration order.

`peek` and `health` are the only two that do not go through `POST /api/command`:
they read host state rather than acting on a session, so they use `GET /api/peek`
and `GET /api/state` instead. Everything else goes through the same command
registry Telegram, the web UI and fleetwright's own CLI use, so a fleet command
cannot work differently from the same command typed into chat — or exist when
that one does not.

One limit the host imposes on this table, covered in
[`sidecar.md`](./sidecar.md): `lines` can only ever narrow a peek (fleetwright
serves a fixed 60). The `actor`, once verified, does travel: the sidecar posts
`fleet:<email>` and fleetwright records it as `createdBy` — an attribution as
trustworthy as the hub token that carried it, which is to say a label for
honest surfaces, not an audit trail.

### v3, and what a version bump costs

The jump from eight verbs to thirteen was **one** version bump, and that was
the whole reason they were designed together rather than shipped as they were
asked for.

**v3, 2 Sep 2026: `start` gained `profile`, and `profiles` was added beside
it.** The second flag day, spent on the highest-ranked finding in both beta
reports — a session could not be given anything to do. `brief` was stored and
never delivered, so the loop the MCP server's own instructions taught (start →
await → read the log) produced an idle REPL, an empty log, and no error
anywhere, which is the worst shape a failure can have.

The two halves cost differently and shipped together on purpose:

- `profiles` is a **new verb**, so it is free — an old host answers
  `unknown_verb`, which strands nothing.
- `start { profile }` is a **new parameter**, which is the flag day. It is what
  the version number was actually spent on.

A second verb (`launch`) would have dodged the number. It was rejected:
`start` and `launch` would accumulate separate parameters forever, and the only
thing the second one buys is not writing down that the protocol changed.

**Upgrade hosts first, then the coordinator.** A v3 host answers
`unsupported_version` to a v2 coordinator and a v2 host answers it to a v3 one,
so the fleet is visibly down either way rather than subtly wrong. The window is
loud, which is the property to preserve; `fleetwright update --restart` from
the app is how a host crosses it without a shell.

### The rescue envelope

The version check runs **before the verb is read**, which for a long time meant
a host on the wrong number refused the command that would have fixed it. That
was [#323](https://github.com/TheTechNetwork/Fleetwright/issues/323): a box that
was up, connected, reporting health, and repairable only by somebody walking to
it.

One verb is exempt, and only one. `update` has taken exactly one parameter —
`restart` — since it shipped, and its meaning cannot change without ceasing to
be the verb that repairs a box. An envelope whose shape is identical at every
version has nothing to disagree about, so its `v` is not consulted:

```json
{ "v": 2, "kind": "intent", "id": "01J8ZK3QH4", "verb": "update",
  "params": { "restart": "yes" }, "issuedAt": 1755000000000 }
```

Accepted by a v3 host. Everything else about it is still checked — a bad id, a
`restart` value that is not `yes` or `no`, an actor with a space in it are all
refused for their own reasons. It is an exemption from the number and from
nothing else.

The parameter list is **frozen separately from the verb**. `update` may gain a
parameter one day; a rescue `update` may not, because the guarantee is that a
host built at any version understands it. An envelope carrying anything beyond
`restart` is not the rescue shape and goes back through the ordinary version
check.

The coordinator does the other half. A host already in the field runs code from
before this paragraph and checks the number regardless, so `buildIntent` stamps
a rescue `update` with the version *that host reports* — after validating the
envelope at the current one, and only when the host is behind. A host that is
**ahead** is not sent a downgrade: it does not need pulling, the coordinator is
the thing that is behind, and the remedy is to finish the deploy.

What this does not fix is a box pinned to a channel that has no newer release.
It pulls, finds nothing, and comes back on the same version — the one case that
still needs somebody on the machine, and the drift message says so rather than
promising the update will work.

**A profile's content never travels.** A profile is a file on the host —
`/var/lib/fleetwright/profiles/<name>.md` — and the intent carries its name.

**A task's does, since v7.** `start { task }` is the session's first message in
words: raw text, newlines kept, up to 8000 bytes, and either a task or a
profile, never both. Until v7 the rule was [`wanted.md`](./wanted.md)'s — *the
coordinator may NAME a profile; it may never CARRY one* — and a runner minutes
old has no profiles, so every session started on one came up idle with nothing
able to give it work. The owner dropped the rule on every host on 4 Oct 2026;
[`security.md`](./security.md) §4.1 states what that adds to a compromised
coordinator's reach. A host older than 7 is refused a task with
`host_outdated` rather than handed a start without it, which would start the
idle session `task` exists to end. There is still no way to send text into a
session that is already running.

The asymmetry is worth knowing by heart, because it decides how much a change
costs:

- **Adding a VERB costs no bump.** An old host refuses it with `unknown_verb`,
  which is a clean, specific, correctly-attributed failure. A new client talking
  to a host that has not been updated gets told exactly that.
- **Adding a PARAM to an existing verb costs a bump.** `validateIntent` refuses
  unknown keys rather than ignoring them, so an old host answers `bad_params` —
  and that answer arrives *after* the version handshake has already agreed. A
  client that looks compatible and then fails one verb at a time is a far worse
  failure than one that is refused at the door.

So the rule is: new capability, new verb. Reach for a new parameter on an
existing verb only when the whole fleet is going to move at once anyway.

The corollary is the one that bit here — a **client** that sends `"2"` where the
protocol types an `int` produces `bad_params` too, from a host that is on the
right version. Both apps convert `option` and `lines` to JSON numbers
explicitly, for that reason and no other.

### The exclusion that got answered

This section used to say there was no `login`/`code` verb, on the grounds
below. It is kept rather than deleted, because **half of the reasoning was
answered and half of it is still true**, and a document that quietly rewrites
its own conclusions teaches nobody which half was which. The verbs shipped as
`connect`/`link`/`unlink` — see [connectors.md](./connectors.md).

**PARTLY ANSWERED: the aiming.** There is no email, account, user or owner
parameter anywhere in the verb set, and a test refuses any identity-shaped
parameter name on any verb. That is real: no ordinary caller can aim a link at
somebody else's row.

**It does nothing against a compromised coordinator, and this section used to
say it did.** `scope: me` resolves against the *actor string*, and the actor
string is put on the wire by the coordinator. The host does not verify it — it
strips a `fleet:` prefix (`src/core/accounts.js`). So against the adversary this
protocol is designed for, aiming moved from a parameter we refuse to a field we
trust absolutely. [trust.md](./trust.md) has always said so — *"coordinator →
host: trusted absolutely"* — and this paragraph contradicted it. See
[security.md](./security.md) SEC-ID-3.

**STILL TRUE: the page.** A compromised coordinator can show somebody a
different authorization page and harvest what they paste into it. What bounds
it is that the same coordinator can already `start` a session on that box in
dangerous mode and read the credential file out of it — `connect` is inside
that blast radius, not outside it. The proxy in [trust.md](./trust.md) is what
removes this, and it has not been built.

The original text follows.

**No `login` / `code`, yet.** fleetwright can authenticate its own box from chat, which
is genuinely useful there — it is what lets a coworker stand up an instance
without SSH. Reachable from the coordinator, it means a compromised coordinator
can point a box at an attacker's Claude account, or harvest an authorization
code mid-flow. That is far outside "started and stopped some sessions", and it
is not worth the blast radius to save one SSH session on a box that needs
re-authenticating.

That reasoning holds for a *shared* account and stops holding for a guest one.
A guest brings their own Claude credential and has no shell on the box, so
"just SSH in" is not a smaller inconvenience for them — it is the whole feature
missing. When `login` does ship it will not be this verb with the guard rails
removed: the authorization URL is opened by the *person*, the code goes to the
box that minted the request, and a coordinator that never sees either cannot
redirect the flow. That is a design pass, not a table row, which is why it is
last.

**No path parameter anywhere.** fleetwright's `/new <name> <path>` accepts any path
with no validation (a known gap, §1), and a sandboxed session's working
directory is a fixed `/work` mount anyway (§2). Leaving the parameter out
*removes the question* rather than answering it: the coordinator has no way to
express "start a session in `/etc`", so no validator on the host has to be
correct about it.

Also not expressible: the resume dialog's third option, "Don't ask me again".
It flips a global preference for every future session, interactive ones
included. fleetwright refuses to offer it; the protocol cannot name it.

## Rules worth stating

**Unknown parameters are refused, not ignored.** Ignoring is the friendlier
default and the wrong one here. A parameter the host silently drops is a
coordinator and a host that disagree about what a command means — and a fixed
verb set exists precisely so that they cannot.

**A name can never become a flag.** The name charset is anchored at the first
character (`[A-Za-z0-9]`), which is load-bearing rather than cosmetic:
fleetwright's `parse()` treats any whitespace-separated token beginning with `--`
as a flag, so a session named `--dangerous` would turn `/stop --dangerous` into
a flag with no argument, and `/new --dangerous` into a permission override.
Anchoring makes this impossible by construction instead of by careful quoting
downstream. The same anchor is what stops `../escape` being a name.

**The command line is built, never received.** `toCommandLine()` assembles it
from literals in the sidecar's own source plus values that have already been
charset-checked. There is no point at which a coordinator-supplied string
reaches a shell, a tmux argv, or even fleetwright's command parser as anything but
a single token. This matters more out-of-process than it would in: the endpoint
on the other side of it will run any line at all.

**The idempotency key belongs to whoever owns the retry.** `buildIntent()`
requires one rather than generating it — a key minted per call is a new key on
every attempt, which makes it decoration. The point is that the *retry* of a
`start` carries the key the first attempt did.

**A replayed `/stop` is harmless; a replayed `/new` is not** — it burns a slot
against the concurrency cap and starts work nobody asked for twice. So the host
caches mutating replies for 10 minutes, keyed by `id`. It caches the *promise*,
not the result, so a retry arriving while the first attempt is still in flight —
which is exactly when a retry arrives — waits for that attempt instead of
starting a second session. Read-only verbs are never cached: a stale session
list is worse than a re-read.

**One verb's replies are not kept: an engine sign-in's.** For every
`enginesignin` answer, whatever it said, the host remembers the id and
nothing of the answer, and a retry of that id is answered with where the
sign-in stands now for the member and engine the retry names, sealed to
the retry's own `reply`, which is the attempt in flight while there is one
and never a second attempt ([engines.md](./engines.md), "Signing in on the
machine"). Only an answer that carried a code or was sealed used to be
left out, so a clear answer with no code, the account among it, was
replayed to any later sign-in request under that id, for whichever member
it named. And an id is one request's: another verb under a sign-in's id,
or a sign-in under another verb's, is refused with `id_reused`.
A code a person types at a provider has no business outliving its use in
a cache.

## What this does not cover

- **Origin pinning** is the transport's job (§5: "the agent pins the expected
  coordinator origin"). The adapter refuses to start without one, but does not
  itself verify it — that belongs where TLS and the credential live.
- **Authorization.** Authenticating the actor does not answer *which sessions
  this actor may touch*. The `actor` field reaches `createdBy` now, but that is
  attribution, not policy. The policy belongs in the coordinator regardless —
  one chokepoint instead of N hosts — and that is where §5 argues per-session
  ownership should live.

Host → coordinator **events** are no longer in this list: the watcher raises
`session.awaiting-input`, `session.ended`, `session.error`, `session.rc-online`
and `session.ready`, the sidecar sends them as `kind: "event"` over the socket
it already holds, and the coordinator pushes the ones in `NOTIFIABLE` to
registered devices (`src/fleet/host/watcher.js`,
`src/fleet/coordinator/core.js`). `session.ready` is the transition back to
the CLI's own prompt after the session was seen working, once per return; it
carries the NAME of the profile the session was started with, never its
content, and the coordinator pushes it only for a profile session or a
session on a temporary machine (`docs/push.md`).

One event is not about a session: `engine.signin`, which a box sends when an
attempt to sign an engine in on it ends, when one is signed out, and when a
session finds one no longer works ([engines.md](./engines.md), "Signing in
on the machine"). It carries a member's id, an engine, one of seven states
and a time, and nothing a box could write a sentence into. The coordinator
reads it only from a box that speaks 22, tells that member's custodians on
their own phones in its own words, and writes nothing to the ring.
