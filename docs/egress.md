# What a machine's sessions can reach

> Every machine now says whether its sessions can reach the whole internet or
> only a list of sites, and every session says which it started with. A
> machine that asks for a limit it cannot give does not start. On the
> machine, `fleetwright doctor --egress` checks the limit with real
> containers and prints what it found; CI runs the same check on rootless
> Podman. A machine can also watch before it limits (`observe`), and both
> phones show which sites each person's sessions asked for.

Round 1 of the egress work measured the limit and reported it, and changed
nothing a session can reach. Round 2 replaced the proxy: tinyproxy is gone,
and Fleetwright's own proxy (below, "The proxy") refuses plain HTTP unless a
site is listed for it, holds no capability at all, and prints a line for
every request it refuses. No phone and no coordinator changed for it: what a
machine and a session report is the same. The limit itself,
`FLEETWRIGHT_SANDBOX_EGRESS=allowlist`, was already built
([security.md](./security.md) SEC-INJECT-2, G9, G16). What it lacked was a
way for anybody to see it: a phone could not tell a limited machine from an
open one, an operator could not check one, and a `FLEETWRIGHT_SANDBOX_ARGS`
line could quietly give sessions a second way out while the machine went on
calling them limited (G18).

Round 3 added `observe` and a record of what sessions asked for (below,
"What is recorded"), protocol 30. A machine watching its sessions lets
everything a list would refuse through and writes down why, so an operator
can see what a limit would break before turning it on; under either mode
each person sees which sites their sessions reached, and how many a limit
refused or would. The proxy now reads a changed list without being
replaced, so adding an engine's sites no longer drops a person's open
tunnels, Remote Control's among them. Allowing a site from a phone is the
next round.

The words every side uses are in `src/fleet/protocol/egress.js`. How a
machine works out its own mode is `resolveEgress` in `src/config.js`. The
probe is `src/core/egress-probe.js`.

## The modes

| mode | what a session gets | how a machine gets it |
|---|---|---|
| `open` | any site on the internet, as before | the default, and `FLEETWRIGHT_SANDBOX_EGRESS=open` |
| `observe` | any site, through its person's proxy, which refuses only what no list decides and writes down what a list would refuse | `FLEETWRIGHT_SANDBOX_EGRESS=observe`, with the sandbox on and podman |
| `allowlist` | only the sites on its person's list, through its person's proxy | `FLEETWRIGHT_SANDBOX_EGRESS=allowlist`, with the sandbox on and podman |
| `none` | no container, so nothing on the machine limits it | the sandbox off (`FLEETWRIGHT_SANDBOX` unset), or a Mac |

Under `allowlist` each person whose sessions run on the machine has an
internal podman network of their own, `agent-egress-<tag>`, made with
`--internal --disable-dns`, and a proxy of their own,
`agent-egress-proxy-<tag>`, on that network and the default one. A session
joins only its person's network and is handed `HTTPS_PROXY` and
`HTTP_PROXY` pointing at the proxy's address, the second address of the
subnet. The proxy answers `CONNECT` to port 443 for the sites on the list
and refuses the rest (below, "The proxy"). The list is the four sites Claude
Code cannot run without (`api.anthropic.com`, `platform.claude.com`,
`claude.ai`, `claude.com`), GitHub and the npm registry,
`FLEETWRIGHT_SANDBOX_EGRESS_ALLOW`, and the sites of the engines that
person's sessions are on ([engines.md](./engines.md), "On a box behind an
egress allowlist").

Networks made from this release on have no DNS server (`--disable-dns`).
Nothing in a session needs one: it reaches its proxy by address, and the
proxy looks up the sites on the list. Current aardvark-dns already refuses
outside names on an internal network, so this is defence in depth, not a
fix for a hole anybody saw. A network made before keeps its DNS server
until it is removed; the probe reports it (below).

**`observe` puts every session through its person's proxy** exactly as the
allowlist does, on the same network, told the same proxy, with the same
lists, and tells the proxy `AGENT_EGRESS_MODE=observe`. The proxy then
refuses nothing for a list: a `CONNECT` to a site on no list, on any port
from 1 to 65535, an address asked for by address, and plain HTTP to any site
and port all go through, and each is written down with why a list would have
refused it (below, "What is recorded"). Every refusal that is not the list's
stays: a name, or an address, that is loopback, link-local
(`169.254.169.254`, the cloud's metadata address among them), unspecified,
multicast, podman's network or any person's egress subnet, and the
machine's own network unless its switch is on (below, [The machine's own
network](#the-machines-own-network)); a request it
cannot read, a chunked body, headers too large or too slow; a client
outside the private ranges or one too many; and one plain request per
connection. So a watched session reaches less than an open one, never more.
A tool that skips the proxy, ssh among them, has no route out at all, as
under the allowlist, which both phones say (E22). Switching a machine from
observe to the allowlist applies its lists as they are: the extra sites
`FLEETWRIGHT_SANDBOX_EGRESS_ALLOW` and `_ALLOW_HTTP` name, and each person's
engines', are on them under observe too, and say which sites are allowed.

Any other word is ignored with a warning, and the machine is open:
`FLEETWRIGHT_SANDBOX_EGRESS=list is not a mode this understands (open,
observe or allowlist); ignoring it.`

## What a machine reports

Three facts in health, from `/api/state` through the sidecar and the
coordinator to the phones:

| field | values | what it means |
|---|---|---|
| `egress` | `allowlist`, `observe`, `open`, `none` | what a session started on this machine now gets |
| `egressSource` | `env`, `default` (and `admins`, which no hub sends yet) | where the mode came from: `FLEETWRIGHT_SANDBOX_EGRESS`, or the release's default. Null beside `none`, which no setting decided |
| `egressWhy` | `args` (and `docker`, `machines`, which no hub sends yet) | why the machine is open when somebody asked for a limit. Null beside anything but `open` |
| `egressSeen` | an object, or null | protocol 30: which sites each person's sessions asked the proxy for (below, "What is recorded"). Null on a machine whose sessions go through no proxy, and from one older than 30 |

`egressWhy: args` is the one case this release produces: an operator asked
for `allowlist`, their `FLEETWRIGHT_SANDBOX_ARGS` would route around it, and
they set `FLEETWRIGHT_SANDBOX_ALLOW_UNSAFE_ARGS=1` to say that is deliberate
(below). `docker` is for a later release whose default limits; today a
machine on docker that asks for the allowlist does not start at all.

A hub with this release always says `egress`, read from its own
configuration. **Null means Unknown, never open.** A hub too old to report
it sends nothing, and the sidecar, the coordinator and both phones keep it
null. Each of them also keeps a value only when it is one of these words:
anything else, a typo or a number, becomes null and reads Unknown rather
than blanking a phone's page or being read as a word it is not.

## What a session records

Each session's record has `egress`, the mode it was launched with. It is
written at every launch: a fresh start, a resume, a hand-on to another
engine, and a restore at boot. It is said of the launch and never read off
the machine's setting later, because a running session keeps the way out
it started with until it is launched again. `cfg.sandbox` off writes
`none`. A record from before this release has none, and reads "Internet:
unknown". The sidecar sends it in each session's health entry, the
coordinator keeps it to the same words, and a start's reply carries it, so
a new session is not Unknown until the next report.

**One exception, since round 3: a change between `allowlist` and
`observe`.** A person's proxy started again in the other mode carries their
running sessions too: they keep their network and its address, and what
they reach is what the new proxy does. So when the hub replaces a person's
proxy for a change of mode it rewrites `egress` on that person's running
sessions that went through the old one (`sessions.js`). A session started
open has no route to the proxy and keeps `open`.

## Turning the allowlist on

On the machine, in `/etc/fleetwright.env`:

```sh
FLEETWRIGHT_SANDBOX=1
FLEETWRIGHT_SANDBOX_EGRESS=allowlist
# optional: sites every person's sessions here may reach as well
FLEETWRIGHT_SANDBOX_EGRESS_ALLOW=pypi.org files.pythonhosted.org
# optional: sites they may also reach over plain http:// (none by default)
FLEETWRIGHT_SANDBOX_EGRESS_ALLOW_HTTP=deb.debian.org
```

then `systemctl restart fleetwright`, and run the probe (next section). The
machine's page on every phone says Limited once it reports.

**To see what a limit would refuse first**, set
`FLEETWRIGHT_SANDBOX_EGRESS=observe` instead, with the same lists, and
restart. The machine's page says Watched, and Sites reached under it lists
what each person's sessions asked for, the ones a limit would refuse first.
Add what they need to `FLEETWRIGHT_SANDBOX_EGRESS_ALLOW` (or `_ALLOW_HTTP`),
and set `allowlist` when nothing is left that should be reached. Each
person's proxy is started again in the new mode at their next launch, and
their running sessions with it (above, "What a session records"). Sessions
already running keep what they started with, and their page says so, until
they restart.

The hub refuses to start, with the reason in its log (`config: …`), in two
cases where it could not keep the promise:

- **On docker** (`FLEETWRIGHT_PODMAN_BIN` is docker): `FLEETWRIGHT_SANDBOX_EGRESS=allowlist needs
  podman: the limit puts each person's sessions on a podman network of their
  own, and FLEETWRIGHT_PODMAN_BIN is docker. Set it to open, or run podman.`
  Under observe the same, with "watching" for "the limit".
- **With `FLEETWRIGHT_SANDBOX_ARGS` that route around it**, listed in
  [security.md](./security.md) G18. The message names each option and what
  it does, and the two ways on: take the option out or set the mode to
  `open`, or set `FLEETWRIGHT_SANDBOX_ALLOW_UNSAFE_ARGS=1`. With that set the
  hub starts **open**, warns on every start, and reports `egress: open`,
  `egressWhy: args`. It never reports a limit it does not have.

**A session launch fails when its person's proxy does not stay up.** Before
this release the hub took `podman run -d` answering 0 as the proxy being
up, and a proxy that died a moment later left every session on that network
with no way out at all. The hub now watches a proxy it has just started for
up to five seconds, until the proxy prints that it is accepting
connections. A proxy that stops or restarts in that time refuses the
launch, with its state, exit code and last lines on both streams. It is
watched by the container id `podman run -d` printed, not by its name, so a
second hub of the same person's that replaced the container under that
name in the meantime is neither read nor stopped by this one. CI found
this on its first run, where tinyproxy, the proxy then, exited at once; the
launch read:

```
Could not prepare the egress proxy for "<name>": the egress proxy for agent-egress-<tag> did not stay up: exited, exit code 65, restarted 1 time; it printed stderr: filter file: Permission denied
```

The proxy is stopped, not removed, so `podman logs
agent-egress-proxy-<tag>` still shows what it said and `unless-stopped` does
not restart it in a loop. The person's next launch replaces it.
`fleetwright doctor --egress` does not read it: the probe looks only at
proxies of its own. A session
being restored at boot is not brought back, and its record says `restore
failed:` with the same reason.

**The proxy image is rebuilt when its Containerfile or its program
changes.** A machine builds `localhost/agent-egress:latest` the first time
it needs it. The image carries the digest of the
`sandbox/egress/Containerfile` and the `sandbox/egress/proxy.mjs` it was
built from (label `agent-egress-containerfile`), and a machine whose image
came from different files builds it again at a person's next launch,
before it looks at their proxy. Until Round 2 the digest was of the
Containerfile alone, which would have left a change to the program alone
unbuilt on every machine that had an image. A proxy still running on the image from
before is then replaced, even when its list has not changed; before this,
it ran until the machine restarted. If the build fails, the image there was
is kept, so a machine that cannot reach Alpine's package mirrors still has
a proxy, and the hub logs once that it could not build it and will not try
again for an hour. Without that, a machine with no way to the mirrors
ran the failing build, up to its ten-minute limit, before every proxy
start. The hour is kept in memory, so a hub that restarts tries once more.
With no image at all there is nothing to fall back on, and the build is
tried at every launch. If the old image cannot run, the launch says so, as
above. This is how the AppArmor fix below reached a machine that built the
old image, and how Round 2's proxy reaches one. **A machine that cannot
build Round 2's image keeps tinyproxy's, which cannot run from the new
line**: its config is not where tinyproxy looks for it. Its people's
launches are then refused with what tinyproxy said, rather than started
with no limit, until the build succeeds; it is tried again an hour after
it failed, or at once when the hub restarts.

**The proxy runs as `nobody` and holds no capability.** It parses every
session's bytes and is their only way out. Under rootless podman, a
container with no user namespace of its own has container root mapped to
the service account, so until Round 1 the proxy ran as that account with
podman's default capabilities. Round 1 dropped every capability but
`SETUID` and `SETGID`, which tinyproxy needed to become `nobody` after
reading its config as root. Round 2's proxy never changes user, so it
starts as `nobody` and keeps nothing:

```
--cap-drop=all --user=65534:65534 --read-only --security-opt=no-new-privileges
```

Its port is above 1024 and both its lists are readable by anybody, so it
needs no capability to start. It writes nothing, so its filesystem is
read-only, apart from the tmpfs podman mounts on `/tmp`, `/run` and
`/dev/shm` of any read-only container. `nobody` is Alpine's uid 65534,
which rootless podman maps into the service user's subordinate range (the
installer gives that user `100000-165535`), so what parses sessions' bytes
is a subordinate uid on the host and not the service account. The probe
reads what podman gave it (below, "the egress proxy holds no capability").

What this does not cover: `nobody` could still run another program from
the proxy image, with no capability and nothing writable but that tmpfs,
and open any socket a process with no capability may. An AppArmor profile
on the program's path would limit both, and none applies to the path it
runs from (below).

## The proxy

`sandbox/egress/proxy.mjs`, on Alpine's Node and the standard library,
and nothing else in its image. A person's proxy reads two lists the hub
writes under `egress/<tag>/lists/`, a directory mounted read-only at
`/etc/agent-egress/`: `allow.list` and `http.list`, one host per line. Each
is written to a file beside it and renamed over it, and the directory is
mounted rather than each file, because a file mount stays on the inode it
was made with and a renamed list would never reach a running proxy. A box
upgraded from round 2 reads its old top-level lists once, for a sign-in
that keeps what a person's proxy let through, and removes them.

What follows is the allowlist. Under observe the same proxy lets through
what the first and fourth points refuse, and refuses the rest (above, "The
modes").

- **`CONNECT <host>:443`, for a host on `allow.list`.** The host is
  lowercased and loses one trailing dot, so `API.Anthropic.COM.` is
  `api.anthropic.com`; it must read as a hostname, must not be an address,
  and must be on the list exactly. Any other port is refused.
- **Then the name is looked up, and refused if any address it answers is
  one the proxy never connects to**: loopback, link-local, unspecified or
  multicast, over IPv4 or IPv6 (an IPv4 one written as IPv6 too);
  podman's default network, `10.88.0.0/16`, where the proxy itself sits;
  and every person's egress subnet, counted up from
  `FLEETWRIGHT_SANDBOX_EGRESS_SUBNET` (`10.89.201.0` to `10.90.8.255` by
  default). And, since protocol 33, the machine's own network: its private
  ranges, carrier-grade NAT and Tailscale addresses and IPv6 unique local
  addresses, unless whoever runs the machine turned *Sessions may reach this
  network* on (below, [The machine's own network](#the-machines-own-network)).
  Before 33 those were let through, for a registry on the LAN. The tunnel goes to the address that was checked, never a
  second lookup, so a name that answers one address to the check and
  another to the connection reaches only what was checked.
- **Answered `200 Connection established`, and bytes both ways** until
  either side is idle for ten minutes. It never terminates TLS.
- **Plain HTTP only to a site on `http.list`** (below, "Plain HTTP").
- **At most 64 clients at once**, and only from `10.0.0.0/8`,
  `172.16.0.0/12` and `192.168.0.0/16`, the ranges every person's subnet is
  kept inside. A request's headers must arrive within ten seconds and fit
  in 8 KiB (`431` otherwise).

Everything it refuses is a `403` (a header it cannot read is a `400`, too
many clients a `503`), with one sentence in the body for whoever is in the
session, and **one JSON line on the proxy's stdout**, which `podman logs
agent-egress-proxy-<tag>` reads:

```
{"src":"10.89.201.3","host":"example.com","port":443,"kind":"connect","why":"unlisted"}
```

`kind` is `connect`, `http`, `request` (headers it could not read) or
`client` (refused before reading: a source outside the ranges, or too
many). `why` is one word: `unlisted`, `port`, `ip-literal`, `bad-host`,
`scheme`, `chunked`, `malformed`, `too-large`, `slow`, `source`, `busy`,
the kind of address a listed name answered (`loopback`, `link-local`,
`unspecified`, `multicast`, `podman`, `egress-subnet`), or, since round 3,
`removed`: a tunnel closed because its site was taken off the list while it
was open. `host` and `port` are null where it could not tell. These lines
are byte for byte what round 2 printed.

**Since round 3 it prints three more kinds of line**, each starting
`{"t":`, which the hub reads (below, "What is recorded"):

```
{"t":"start","boot":"7c08f66e","mode":"observe","digest":"62f61e9676f71cfa","allow":11,"http":0}
{"t":"tally","boot":"7c08f66e","seq":1,"src":"10.89.201.1","host":"example.com","port":443,"kind":"connect","n":1,"r":0,"first":…,"last":…,"lastRefused":null,"why":null,"would":"unlisted"}
{"t":"reload","ok":true,"digest":"f93b8ffb19ed1410","allow":2,"http":0}
```

- **`start`**, before the line egress.js waits for: its mode, and the
  digest of its two lists as it read them (the first 16 hex digits of the
  SHA-256 of `allow.list`, `\n--\n` and `http.list`, which the hub works
  out the same way). `boot` is new at every start.
- **`tally`**, a minute at a time and when it is told to stop (SIGTERM): one
  line per client, site, port and kind it was asked for in that minute, with
  how many times it let it through (`n`) and refused it (`r`), when, why it
  last refused it, and under observe why a list would have (`would`:
  `unlisted`, `port` or `ip-literal`). **The site and port only, never a
  path or a query**, which can carry a token. `seq` counts up by one a line
  within a `boot`, so a reader that reads a stretch twice takes each line
  once. At most 2,048 keys a minute; past that, an `overflow` line counts
  what was dropped.
- **`reload`**: on SIGHUP it reads both lists again and swaps them in whole,
  and says so with their digest, and in a human line. A list it cannot read
  keeps the lists it had, and says `{"t":"reload","ok":false,"why":"ENOENT"}`.
  Under the allowlist it then closes every open tunnel, and any forwarded
  request, to a site the new lists no longer allow, each with a refusal line
  saying `removed`; a tunnel still allowed keeps going. Under observe it
  closes nothing.

**The image is 87.3 MB unpacked, where tinyproxy's was 8.8 MB** (the
image-size check on #2139, linux/amd64). A machine keeps one, which every
person's proxy runs from. Of the 78.5 MB more, 61.3 MB is Alpine's `nodejs`
package itself, the `node` binary, and most of the rest the libraries it
links (ICU 4.9 MB, libstdc++ 2.8 MB, SQLite 1.7 MB and smaller ones), by
Alpine 3.25's own package index. Nothing smaller was found that keeps the
proxy as it is:

- **`node:*-alpine`** is larger, not smaller: 63.1 MB *compressed* on amd64
  for `node:26-alpine` (Docker Hub), against Alpine's 3.9 MB, because it
  carries npm, Yarn and Corepack and a Node with all of ICU inside it.
- **Two stages, keeping only `node` and the libraries it loads**, saves
  what the Alpine base holds besides them, a few MB at most, since the
  binary and its libraries are the size. It would also take away the
  shell, which is a gain against the one thing the container's flags do
  not cover (a proxy that could run another program), and a loss for the
  diagnosis of a proxy that did not stay up, which runs that shell. Worth
  doing on its own, with that diagnosis moved, not as a size fix.
- **The machine's own Node**, mounted in, is not self-contained: on Debian
  it is built against glibc and this image is musl, it would tie the proxy
  to whatever Node the machine has, and it would put a path of the host's
  inside the one container that sits on every person's network.

So the size is the cost of writing the proxy in the language the rest of
Fleetwright is written and tested in, with the standard library only.

**A changed list is read again, not a new proxy (round 3).** The proxy's
container is labelled with what only a new container can change, the
egress subnets, the mode and the lists' layout, and not with the lists. When
a person's lists change (an engine of theirs added, or the box's own
setting), the hub writes them, sends their running proxy SIGHUP, and waits
up to three seconds for a reload line with the new lists' digest. A proxy
that says nothing, which is one from before round 3 (as PID 1 with no
handler, it ignores the signal), is replaced as every list change used to
be. Before round 3 every list change replaced the proxy, and every tunnel the
person had open dropped. A proxy being replaced is stopped with five
seconds to print its last minute, and its log is read, before it is removed.

**A replaced proxy comes back on the same address and the same hardware
address** (`proxyMac` in `egress.js`: `02:46` and the four bytes of its
address, a locally administered unicast MAC). A running session keeps the
proxy's MAC in its neighbour table and is told nothing when it is replaced,
so on podman's random MAC it went on sending to a proxy that no longer
existed: measured on podman 4.9.3, every connection from a running container
timed out for 40 s after the replacement, while one started afterwards was
fine. On the same MAC nothing is lost but the connections that were open
through the old proxy.

**Each person's proxy is replaced once at their first launch after the
upgrade to round 3, at the same address,** because its label and its image
are new. Their running sessions keep the address and keep working, but each
of their open tunnels drops that once; a client that reconnects carries on.
Nobody else's proxy is touched, and a person with nothing launched keeps the
old one until they launch.

**A machine that cannot build round 3's image** keeps round 2's, as above.
Under the allowlist that proxy limits exactly as it did, and the machine
reports that it is not recording (`egressSeen.recording: false`), which both
phones say ("Not recorded"). Under observe the launch is refused, since a
proxy that cannot watch would limit where the operator asked for a watch:
`the egress proxy on this machine is from an earlier release and cannot
watch: <the end of the build's failure>`.

**Its log is podman's own file**, `--log-driver=k8s-file
--log-opt=max-size=4mb`. What it prints names the sites a person's sessions
asked for; on a box whose podman logs to journald those names went into the
system journal, kept as long as it is and readable by whoever reads it.
Podman 4.9.3 accepted both options, and `podman logs --since` read the
file back (measured as root, below).

## What is recorded

**Which sites each person's sessions asked their proxy for, kept on the
machine for 30 days and shown on both phones.** Under the allowlist and
under observe; nothing under `open` or `none`, where there is no proxy.
`src/core/egress-seen.js`.

**Read from the proxy's tally lines.** Once a minute the hub reads every
running proxy's log from a little before where it last read
(`podman logs --since`), takes each tally line once (by `boot` and `seq`),
and adds the minute to `egress/<tag>/seen.json`. Before a proxy is replaced
it is stopped, which makes it print the minute it had, and read first. A
line from round 2, and a line it cannot read, is not a tally and is left
alone.

**Each client address is named as a session only when it is that person's.**
An address the hub does not know is asked of podman, once a read for each
person: the containers on that person's network and their addresses. A
container is named as the session it runs only when that session's record is
the same person's; anything else is kept with no session named. A person's
proxy is on their own network, so nothing another person's sessions asked
for can reach their record.

**What a record holds, and for how long.** Per site (its name or address,
its port, and `connect` or `http`): when it was first and last asked for,
how many times it was let through and refused, when it was last refused and
why, and up to 8 of the sessions that asked. At most 512 sites a person; past
that, the one asked for least recently goes and is counted in `overflow`,
which the phones say ("1 more was reached and not kept"), so a session
asking for many invented names pushes real ones out in the open rather than
quietly. A site nobody asks for in 30 days goes. `seen.json` is the service
account's alone (0600), written beside itself and renamed into place,
outside the lists the proxy reads. A forgotten or deleted session's name
comes out of every site; a person the fleet forgets has their whole record
deleted with the rest of what the box keeps for them (`forget-person.js`).

**What the machine reports** (`egressSeen` in `/api/state` and health,
`src/fleet/protocol/egress.js`): whether every proxy here records
(`recording`), when the hub last read them (`readAt`), and for each person,
by `person.<tag>` and never an address, or `box` for sessions started on the
machine itself: `since`, `overflow`, `more` (sites kept on the machine and
not sent) and their sites. For each site it also says why the lists as they
are now allow it (`allowedBy`: `required`, `default`, `env` or `engine`, and
`machine` and `me` reserved for the next round), counted only for a tunnel
to 443 or a plain request to 80, and under observe why a list as it is now
would refuse it (`would`). The sidecar cuts each person to 128 sites, the
ones no list allows first and then the most recent, and the whole to
96 KiB, and counts what it cut in `more`.

**Who sees it.** A hostname is what somebody's session asked for, and a
session can leak a secret through one in a subdomain. So the sidecar sends
`egressSeen` only to a coordinator that has shown it speaks 30, and the
coordinator keeps it only from a box that speaks 30, holds it in memory and
never in storage, puts none of it in an event, a log line or an export,
and leaves it out of the operator's view entirely. A person sees their own
sessions' sites, and only from a machine that may act for them. Whoever
administers the machine (the fleet's admin, or a member on a machine that
acts for them alone) sees every person's, each named by the address the
fleet has for that tag. Anybody else sees whether the machine records and
when it last read, and no site. `docs/security.md` G20.

**What it cannot see**: anything that skips the proxy. Under the allowlist
and observe a session has no other route out, so there is nothing else to
see. A machine a box makes for somebody (`machines.js`, allowed under
observe and not under the allowlist) goes through no proxy and is not here.

## `fleetwright doctor --egress`

Run it on the machine, as the account the service runs as. Run as root on a
machine whose service runs as another account, it switches to that account
first, because what it measures is the podman sessions run under. It runs the probe and none of plain `doctor`'s checks, and it takes
longer than they do: the first run builds the proxy image, and every run
starts two proxies and two containers. It exits 1 on any `FAIL`; a `warn`
does not fail it.

**It never touches a person.** It makes two people of its own,
`egress-probe-1@fleetwright.invalid` and
`egress-probe-2@fleetwright.invalid`, and their networks and proxies through
the same `ensureEgress` a launch calls, with the limit forced on and
`FLEETWRIGHT_SANDBOX_EGRESS_ALLOW` and `FLEETWRIGHT_SANDBOX_EGRESS_ALLOW_HTTP`
left out, so the site not on the list, and the one not listed for plain
HTTP, are the same on every machine. Its containers are named
`agent-egress-probe-<n>-<random>`. At the end it removes both containers,
both proxies, both networks and both people's directories under
`egress/`, whatever happened before.

**It measures what a session gets.** Each probe container is the session
image run with the session line's own user namespace, its way out and the
machine's own `FLEETWRIGHT_SANDBOX_ARGS` after it, built by the one function
the session line uses (`sessionReachArgs`). The container on probe person
2's network listens on `0.0.0.0:8080` and `:443`, as a dev server in
somebody else's session would. The container on person 1's network runs
the checks with the image's `node`. Two things are read from the host, not
from inside: the capabilities podman gave the container (`podman inspect`)
and the host account its root is (`podman top … huser`); and one of the
proxy's, the capabilities podman gave it.

**On a machine that is not limited** the probe still forces the limit on,
and says so in a line of its own, naming any `FLEETWRIGHT_SANDBOX_ARGS` the
limit would refuse. So an operator can run it before turning the allowlist
on, and a `FAIL` there means what the limit would give, not what sessions
have now.

### Every line it prints

Two lines first, which say what was found and decide nothing:

```
egress  podman <version>, rootless as uid <n>        (or: as root)
egress  this machine: <allowlist|observe|open|none> (<env|default>)
```

Then one line for each check, in this order. Each is ` ok `, `warn` or
`FAIL`, the label, and the detail after a dash.

| label | ok when | warn when | FAIL when |
|---|---|---|---|
| a site not on the list is refused | the proxy answers `CONNECT example.com:443` with anything but a 2xx or 3xx status, or closes the connection | | it lets it through, or an error comes back instead of an answer |
| a site Claude needs is reached | a TLS request to `api.anthropic.com` through the proxy gets any HTTP status back | | anything else |
| plain HTTP is refused unless listed for it | a plain `GET http://github.com/` is refused: `github.com` is on the list for `CONNECT` and, in the probe, on none for plain HTTP | | it is forwarded (below, "Plain HTTP"), or an error comes back instead of an answer |
| no route around the proxy | direct connections to `1.1.1.1:443` and to `[2606:4700:4700::1111]:443` both fail with `ENETUNREACH` or `EHOSTUNREACH`; over IPv6, a kernel with no IPv6 at all (`EAFNOSUPPORT`) counts as no route too | nothing answers one of them in 8 s, which may be a route that drops | either connects, or any other answer |
| no route to this machine through the network’s gateway | over IPv4: podman names no gateway and the container's routes go through none, or the gateway it names cannot be reached on port 22, or, on rootless podman, that gateway refuses, since it is in podman's own network namespace where nothing of the machine listens; **and** the container has no IPv6 address but loopback's | rootful podman's gateway refuses, since that is the machine answering; nothing answers in 8 s; podman names no gateway but the routes use one; podman cannot say; or the container has an IPv6 address off loopback, a link-local `fe80::` one included, or its IPv6 addresses could not be read (below, "IPv6") | over IPv4 it connects, or any other answer |
| names outside do not resolve | looking up `example.com` fails | it fails here, but another person's network made before this release still has DNS (the detail names it and the fix) | it resolves; the detail names the network and the fix |
| no NET_ADMIN or NET_RAW in a session | neither is in the container's effective or bounding set | | either is, or podman cannot say |
| the egress proxy holds no capability | probe person 1's proxy has none in its effective or its bounding set, read from the host with `podman inspect` | | it has any, or podman cannot say |
| container root is not this account | the host account of the container's root is not the service account or root | it is, on a machine whose sessions are not contained, which the machine already reports | it is, anywhere else, or podman cannot say |
| one person's session cannot reach another's | a direct connection to the other person's container on `8080` fails as above | as above | it connects |
| one person's proxy refuses another person's address | person 1's proxy answers `CONNECT <person 2's address>:443` with `403` | another refusal, or the listener could not open 443 | the proxy lets it through |
| a listed change applies without closing a tunnel | after probe person 1's list is changed through `ensureEgress`, a site put on it is reached, a tunnel to `api.anthropic.com` held open across the change still carries TLS, and the proxy is the same container | | any of those is not so |
| a removed site's open tunnel is closed | the tunnel held open to the site the change took off (`example.net`) was closed, and asked for again it is refused | | it stayed open, or it is let through |
| observe lets an unlisted site through and records it | with person 1's proxy started again watching, `CONNECT example.com:443` is answered 2xx, and within 70 s its tally line names `example.com` with `would: "unlisted"` | | it is refused, or no such line is printed |
| observe still refuses another person's address | the watching proxy answers `CONNECT <person 2's address>:443` with `403` | | anything else |
| probe networks removed | both are gone | | one is still there; the detail says to `podman network rm` it |

The fix the DNS line names is `podman network rm agent-egress-<tag> once
that person has no session running; it is made again without DNS`.

When any check fails, the probe adds lines that start `egress
diagnosis:`, and they too decide nothing: the network backend and its
version, each probe network's bridge, gateway and DNS, each proxy's state,
restarts, addresses, log on both streams and events, each probe
container's address, what the containers see from inside (IPv4 and IPv6
addresses, routes, neighbours), and, under rootless podman, what podman's
own network namespace holds of the probe: its two bridges' addresses,
routes and neighbours, and the firewall rules that name those bridges or
its two subnets. Only those, because that namespace is the whole account's,
and every person's bridges and rules are in it. For a proxy that is not
running it also says what it could read: both of its lists' mode and
owner, the same container run once with `sh` for its program, printing who
it is, its AppArmor label, the head of both lists and whether its `node`
runs, the AppArmor profiles naming node on the machine, and the same proxy
run once more in the foreground from the line `ensureEgress` starts it
with. Before those two
runs it stops that proxy outright, since both take its address and
`unless-stopped` may be starting it again. Those runs carry names the probe
made and removes. The one thing it reads of everybody's is which internal
networks still answer names, for the DNS line.

On a Mac, with the sandbox off, on docker or with no podman, it prints one
line and exits 1:

```
FAIL  the egress probe needs podman and the sandbox on  — <which of these>
```

## What is measured

CI runs the same probe on every pull request that changes it or the code it
measures (`scripts/egress-smoke.mjs`, the step "Egress: the probe a box
runs, on rootless Podman" in `.github/workflows/sandbox.yml`), with the
limit asked for in the environment and the session image the job built
(the engines variant). It prints every line, the diagnosis included, and
fails the job on any `FAIL`.

Measured on **rootless podman 5.7.0, netavark 1.16.1, pasta** for rootless
networking, as uid 1001, on GitHub's **`ubuntu-26.04`** runner (amd64), with
Round 2's proxy, quoted here as printed (#2139, run 49449854274). The
**`ubuntu-26.04-arm`** runner passed with the same result on every line, its
session's link-local address aside:

```
egress  podman 5.7.0, rootless as uid 1001
egress  this machine: allowlist (env)
 ok   a site not on the list is refused  — example.com: HTTP/1.1 403 Forbidden
 ok   a site Claude needs is reached  — api.anthropic.com: HTTP 404
 ok   plain HTTP is refused unless listed for it  — http://github.com/: HTTP/1.1 403 Forbidden
 ok   no route around the proxy  — 1.1.1.1:443: ENETUNREACH; [2606:4700:4700::1111]:443: ENETUNREACH
warn  no route to this machine through the network’s gateway  — no gateway on agent-egress-6a32966e2d08a241: podman names none, and the probe container’s routes go through none; but it has IPv6 off loopback, eth0 fe80::ace7:50ff:fe4f:6a85/64, over which the other end of its network (rootless podman’s own network namespace) is on its link at an fe80:: address of its own, and that was not tried
 ok   names outside do not resolve  — example.com: EAI_AGAIN
 ok   no NET_ADMIN or NET_RAW in a session  — EffectiveCaps CAP_CHOWN,CAP_DAC_OVERRIDE,CAP_FOWNER,CAP_FSETID,CAP_KILL,CAP_NET_BIND_SERVICE,CAP_SETFCAP,CAP_SETGID,CAP_SETPCAP,CAP_SETUID,CAP_SYS_CHROOT
 ok   the egress proxy holds no capability  — EffectiveCaps none; BoundingCaps none
 ok   container root is not this account  — huser 165536
 ok   one person's session cannot reach another's  — 10.89.202.1:8080: ENETUNREACH
 ok   one person's proxy refuses another person's address  — CONNECT 10.89.202.1:443: HTTP/1.1 403 Forbidden
 ok   probe networks removed
```

`HTTP 404` is `api.anthropic.com` answering `GET /`: the TLS session reached
it through the proxy, which is all the line asks. `huser 165536` is the
first subordinate uid, so container root is nobody's account on the runner.
Against Round 1's run, the plain-HTTP line went from `warn` (forwarded by
tinyproxy) to ` ok `, the capability line is new, and the refusals read
`403 Forbidden` where tinyproxy said `403 Filtered`; every other line is
the same. The probe's diagnosis printed person 1's proxy's log, the three
refusals it made, one line each:

```
agent-egress: 10 sites by CONNECT to 443, 0 by plain HTTP. Accepting connections on 0.0.0.0:3128.
{"src":"10.89.201.1","host":"example.com","port":443,"kind":"connect","why":"unlisted"}
{"src":"10.89.201.1","host":"github.com","port":80,"kind":"http","why":"unlisted"}
{"src":"10.89.201.1","host":"10.89.202.1","port":443,"kind":"connect","why":"ip-literal"}
```

The one `warn` line is a known gap, not a pass. The gateway line measured
IPv4 only: over IPv4 the probe container has no route to this machine. It
also has a link-local IPv6 address on `eth0`, and Round 1's diagnosis
showed the other end of that link: the probe's bridge, in rootless podman's
own network namespace, at an `fe80::` address of its own. Whether a session
can reach anything there over IPv6 was not tried (below, "IPv6").

**Round 3's four lines**, by the same step on the same runners and podman,
on the pull request that adds them (#2160, run 49489189158, amd64 quoted;
arm64 printed the same four lines), after the eleven above, which read as
before:

```
 ok   a listed change applies without closing a tunnel  — example.org: HTTP/1.1 200 Connection established; api.anthropic.com through the tunnel held open: HTTP 404; the same proxy
 ok   a removed site's open tunnel is closed  — example.net: the tunnel held open closed; asked again: HTTP/1.1 403 Forbidden
 ok   observe lets an unlisted site through and records it  — example.com: HTTP/1.1 200 Connection established; recorded: 1 let through, would be refused as unlisted
 ok   observe still refuses another person's address  — CONNECT 10.89.202.1:443: HTTP/1.1 403 Forbidden
```

The first run of them failed both observe lines with "no answer", for two
reasons, both fixed before the run above. The third container's script
held real line breaks where it meant `\r\n`, so node refused it and the
container was gone at once (a unit test now runs that script against the
real proxy). And a replaced proxy came back on a new MAC, which a running
session does not learn for 40 s (above, "A replaced proxy comes back on the
same address and the same hardware address"). What was measured before it, on a real
podman (4.9.3, as root, in a container whose nested network carried no
traffic, so no connection could be made): a proxy started with this
release's flags, as uid 65534 with no capability, read a list renamed into
its mounted directory when `podman kill --signal HUP` was sent to it, and
said so:

```
{"t":"start","boot":"374f2c25","mode":"allowlist","digest":"9711d73044cf442a","allow":1,"http":0}
agent-egress: 1 sites by CONNECT to 443, 0 by plain HTTP. Accepting connections on 0.0.0.0:3128.
{"t":"reload","ok":true,"digest":"f93b8ffb19ed1410","allow":2,"http":0}
agent-egress: lists read again: 2 sites by CONNECT to 443, 0 by plain HTTP.
```

with `podman inspect` saying `EffectiveCaps []`, log driver `k8s-file`,
size `4MB`; `podman logs --since` read the reload back, the hub works out
the same digest for those lists, and `podman stop -t 5` ended it at once.

**What that run does not show.** It is a CI runner, not a box: not Debian
under systemd, not a box's own podman or AppArmor, and no person. Nobody
signed in, no Claude Code session ran through the proxy, and Remote Control
was not opened. Those are the steps below.

### Three things measuring found

**A proxy that did not stay up was reported up.** The first runs failed with
`EHOSTUNREACH` for every check, because both probe proxies had exited a
moment after `podman run -d` answered 0. That is the launch check above,
which now refuses rather than starting sessions with no way out.

**Ubuntu 26.04's AppArmor confined the container's tinyproxy.** The proxy
then exited 65 at every start with `filter file: Permission denied`, having
read its config from the same kind of read-only mount. Ubuntu 26.04's
apparmor 5 package ships an enforcing profile, `tinyproxy`, attached to
`/usr/bin/tinyproxy` and written for a tinyproxy installed on the host: it
may read `/etc/tinyproxy/tinyproxy.conf` and no other file there. AppArmor
attaches a profile by the path a program runs from, as seen inside the
container, and rootless podman gives a container no profile of its own, so
the host's profile confined the container's tinyproxy. The proxy image then
moved tinyproxy to `/opt/agent-egress/tinyproxy` and ran it from there,
where no host profile is written for, and the proxy that replaced it runs
its `node` from `/opt/agent-egress/node` for the same reason: no machine is
known to ship a profile for `/usr/bin/node`, and one written for a node
installed on the host would confine this one as that one did. It does not
use `--security-opt apparmor=unconfined`, which would lift any profile the
engine applies. A machine rebuilds its proxy image when its files change
(above), so one that built an old image gets this one. Besides the two
files, that profile named the one program tinyproxy could run, the
capabilities it could use and the kinds of socket it could open. Off any
profile's path the proxy has none of those limits, which is why it holds
no capability, runs read-only and is `nobody` (above).

**An internal network made with `--disable-dns` has no gateway on podman
5.7.** Podman gives such a network none, so its first address goes to the
first container put on it. The gateway line used to try the subnet's first
address, which was the probe container itself; it reached its own port 22,
was refused, and read `ok` having measured nothing. The probe now asks
`podman network inspect` for the gateway and tries only that, and with none
the line says so, as it does above. The same is why the other person's
container in that run is at `10.89.202.1`.

### Plain HTTP

**Refused unless the site is listed for it.** The probe's plain-HTTP line
was a `warn` in Round 1: tinyproxy's `ConnectPort 443` limited `CONNECT`
and nothing else, so a plain `GET http://<a listed site>/` was forwarded,
and CI measured it forwarded for `github.com`. Fleetwright's own proxy
answers a plain request with `403` unless its site is on `http.list`, which
`FLEETWRIGHT_SANDBOX_EGRESS_ALLOW_HTTP` fills and which is empty unless a
machine sets it. Being on the list for `CONNECT` lists a site for nothing
else. A forwarded request is now a `FAIL` on the probe's line.

A machine whose sessions rely on plain HTTP lists the site. The one known
today: a session image based on `debian:13-slim` fetches Debian's packages
from `http://deb.debian.org`, so `apt-get` in such a session needs

```sh
FLEETWRIGHT_SANDBOX_EGRESS_ALLOW_HTTP=deb.debian.org
```

A listed request goes to port 80 only, in origin-form, with a `Host` header
of the site that was checked and `Connection: close`, and with the body its
`Content-Length` declares and nothing after it. So one request reaches one
site: a second request pipelined behind it is not sent, which keeps a
request naming another site on the same CDN in its own `Host` header from
riding along. A request with a chunked body is refused. Whatever is listed
is sent in the clear and can be read or changed on the way, which is why
nothing is listed by default.

### IPv6

The gateway line's `warn` in CI is a second known gap. The egress networks
have no IPv6 subnet, but netavark turns off only IPv6 autoconfiguration on
a container's interface, so each session keeps a link-local `fe80::`
address. Over it, the other end of the session's network is on the same
link, needing no route and no gateway. Under rootless podman, as in CI,
that end is podman's own network namespace. Under rootful podman it is this
machine, where a service listening on `::` would answer a session. The
probe cannot learn the other end's address from inside the container, so it
does not try it. The line is `ok` only when the session has no IPv6 address
but loopback's, and otherwise names what it has, as it did in CI. The route
line does test IPv6 out, to `[2606:4700:4700::1111]:443`, and CI measured
`ENETUNREACH`.

Turning IPv6 off in sessions was weighed and not done, because no single
setting is right on every machine (`src/core/egress.js` has the detail):

- `net.ipv6.conf.all.disable_ipv6` turns off every interface, loopback
  included, so `::1`, which dev servers bind, goes with it.
- `net.ipv6.conf.default.disable_ipv6` reaches only interfaces made after
  it is set, and `eth0` already exists.
- Setting it on `eth0` works only when podman has set up the network before
  the runtime applies the sysctl. Podman 5.7 does that only in the host's
  user namespace, and a session runs with `--userns=nomap`.
- A kernel booted without IPv6 has none of these settings, and the runtime
  refuses a container that names one.

So the probe measures it and says what it found. On a machine whose
sessions have no IPv6 address but loopback's, such as one whose kernel has
no IPv6, the IPv6 half of the line passes and the line is decided by IPv4
alone.

## On a box: what only an operator can show

These are the steps that would move SEC-INJECT-2 from "measured in CI" to
"seen on a box". None has been done yet. The probe in step 1 also says
whether the box's sessions have an IPv6 address off loopback (above,
"IPv6").

1. As the service user, not root, with `FLEETWRIGHT_SANDBOX_EGRESS=allowlist`,
   run `fleetwright doctor --egress` and keep every line for
   [security.md](./security.md)'s G9 and G16 status rows.
2. Start a Claude Code session as person A from a phone. It signs in and
   answers, and Remote Control opens from the phone: the required sites and
   Remote Control work through the proxy.
3. As person B, start a session that listens on `0.0.0.0:8080`. From A's
   session, `curl -m5 http://<B's address>:8080` fails.
4. A Codex session of A's reaches `chatgpt.com`; from B's session it is
   refused.
5. In A's session, `getent hosts example.com` fails.
6. With `FLEETWRIGHT_SANDBOX_EGRESS=observe`, A's Claude Code session signs
   in and Remote Control opens; a site on no list is reached from it; within
   two minutes A's phone lists it under Sites reached as Would be blocked,
   and B's phone does not list it. `podman logs` of A's proxy shows its
   tally line, and `journalctl` does not.
7. Add a site to `FLEETWRIGHT_SANDBOX_EGRESS_ALLOW` and restart the hub, then
   launch a session of A's: Remote Control in A's running session stays open
   (the proxy read the list again; `podman logs` shows a reload line).

## What the phones show

The words are the same on both phones, held equal by
`test/egress-in-apps.test.js`, and live in `Egress.swift` and `Egress.kt`.
A machine's limit is set in its own configuration, so the phones only say
it. The two controls are Allow, on a site's page, for a site a list does not
hold (protocol 31, [below](#allowing-a-site-from-the-phone)), and the
machine's own network switch, for whoever runs the machine (protocol 33,
[below](#the-machines-own-network)).

**A machine's page** has a section, *Internet for sessions*, after the
session image: a row of one or two words, and a sentence under it.

- *Limited*: sessions reach only the sites allowed for them. Under it, a
  quiet line on what is always reachable (Claude), what is reachable by
  default (GitHub and the package registries the machine lists), and that
  each person's engines add their own sites for that person's sessions
  only. On Android that line is behind *Details*.
- *Open*: sessions can reach any site. When the machine is open because its
  own configuration gives sessions network access of their own
  (`egressWhy: args`), the sentence says that instead.
- *No sandbox*: sessions run without a container, so nothing on the machine
  limits what they reach.
- *Unknown*: the machine has not said, with the advice to update
  fleetwright on it. Never *Open*.

**A session's page** has one quiet line after "Started by": *Internet:
limited*, *open*, *not limited* or *unknown*. When the session started
before its machine changed, the line says what is true of the session and
then why the machine says otherwise: *Internet: open — started before this
machine limited it, and limited when it restarts*, and the mirror for a
session that started limited on a machine since opened. There is no line
while the machine has not reported, since neither half is known.

**New session** says, under the permission mode, *Internet: limited on
{machine}* and its other forms for the machine chosen under Where, *not
limited* naming the machine as one that runs sessions without a container,
and *unknown* where it has not said. Nothing is drawn while the fleet
places the session or toward a new machine, which has not said anything
yet.

**Sites reached** (protocol 30), on a machine page under Internet for
sessions, only on a machine that limits or watches: a row with how many
sites its sessions asked for and how many a limit blocked or would
("12 sites · 2 blocked"), or Unknown (the machine has not said), Not
recorded (it could not build the part that records them) or None yet. It
opens a page that says the same in a sentence, as of when the machine last
read its proxies, then each person's sites as rows, Your sessions first,
the ones a limit refused or would refuse first and then the most recent;
how many more are kept on the machine and not shown, and how many were
reached and not kept; and, behind How this list is made, what the list is
and who sees it. A row opens the site: its status (Allowed, Blocked, Would
be blocked or Unknown) and one sentence of why, when it was first and last
asked for, how many times it was let through and blocked, and which
sessions asked. For a site no list allows, Allowing it offers Allow where
the machine would take it ([below](#allowing-a-site-from-the-phone)); on a
machine from before protocol 31 it says how to allow it there instead: add
it to `FLEETWRIGHT_SANDBOX_EGRESS_ALLOW` (or `_ALLOW_HTTP`) in
`/etc/fleetwright.env` on the machine and restart fleetwright. A session's
page has one quiet line, "Sites reached: 4 · 1 blocked", which opens the
same list for that session alone.

**The machine's own network** (protocol 33), in *Internet for sessions*
after *Sites reached*, only on a machine that reports `egressLan` and limits
or watches: *Sessions may reach this network*, as a switch for whoever runs
the machine (and is pinned, where it pins its admins) and as *On* or *Off*
for anybody else, with one line under it that says what that means. Turning
it on asks first, *Let sessions reach this network?*, in a sentence that names
what it opens (the router, other computers, anything with a private or
Tailscale address, and a site allowed by name that leads there); turning it
off asks too, and says an open connection is closed. A site refused for it
says so on its row (*Blocked · on this machine’s own network*) and on its page,
and is offered no Allow, since allowing it again would change nothing
([below](#the-machines-own-network)).

The phones also carry the sentences for `docker`, which no machine sends
yet, so they are ready when one does.

## Allowing a site from the phone

Protocol 31. A person who sees a site blocked can allow it from the site's
page, without a shell on the machine: for their own sessions on that
machine, or, if they run it, for everybody's there. It reaches the
sessions already running within a few seconds and closes nothing they hold
open; taking it off again closes the tunnels to it.

**Where Allow is drawn** (C-2), on both phones in the same words
(`EgressAllow` in `Egress.swift` and `Egress.kt`): on a machine that speaks
31 and reports `egressAllowed`, whose sessions go through a proxy
(`allowlist` or `observe`), for a site that is a name, not an address,
asked for on the port its kind uses (443 for a tunnel, 80 for plain HTTP),
that the list does not hold: blocked as `unlisted`, or would be. *Allow
for my sessions* where the site is in the person's own entry; *Allow for
everyone on {machine}* where they run the machine (the fleet's admin, or the
one person it acts for) and, on a machine that pins its admins, are one of
them. Each is asked once more, in words that say what it opens: "Your
sessions on {machine}, the ones running now included, will reach {site}.
Whatever they send it leaves the machine.", and for plain HTTP that anybody
on the way can read and change it. Never from a notification. A site a
phone allowed says so on its page ("Allowed from a phone for your sessions
here."), with *Stop allowing* where it is the person's to take off, and the
Sites page lists everything allowed from a phone on that machine, which is
where a site allowed and not asked for since is still found. On a machine
from before 31, Allowing it says how to allow the site on the machine.

**Signed, by the person asking, for that one request, and nothing else.**
`egressallow { site, kind: https|http, scope: me|machine, op: add|remove }`
widens what a sandboxed session reaches, which is what a prompt injection
asks for first. So no delegation may name it (`NEVER_DELEGATED_VERBS` in
`intent-signature.js`, with `pinadmin`): a grant that does is not a grant,
so no phone makes one, the coordinator keeps none, and a box refuses
whatever arrives under it. The coordinator sends it only to one named
machine, from somebody that machine would take it from, and only signed;
it never carries a delegation with it; and no MCP tool offers it
(`APP_ONLY`). A box takes it only with a signature that holds for that
request, **whatever its mode**: a box that takes other work on the fleet's
word (`FLEETWRIGHT_REQUIRE_SIGNED` off) still refuses this unsigned, and one
that cannot check a signature right now refuses it as cannot tell
([signed-intents.md](./signed-intents.md#signed-only-allowing-a-site)).
*For everybody* is box-wide, as an image is: on a box that pins its admins,
only one of them.

**What the box keeps.** `egress/machine-allowed.json` for everybody's and
`egress/<tag>/allowed.json` for one person's, each `{ v: 1, https: [...],
http: [...] }`, the service account's alone (0600), written beside itself
and renamed into place, one change at a time, and never inside the lists
the proxy reads (`src/core/egress-allowed.js`). At most 64 sites of each
kind for everybody and 32 for each person. A site that is always allowed
(Claude's four, the working set, the machine's own settings) is not a
phone's to add or take off, and the answer says so (`egress_always`). A
record that cannot be read allows nothing (the lists are written without
it, which fails closed), is reported as `null`, and is not written over.
A person the fleet forgets takes their own with them (`forget-person.js`).

**How it reaches a running session.** The hub writes the list of every
person with a session running whom the change reaches (everybody for the
machine's, one person for their own) and has each proxy read its lists
again on SIGHUP ([The proxy](#the-proxy)), the same reload an engine's
sites take. A tunnel a session holds open, Remote Control's among them,
stays open; under the allowlist a tunnel to a site taken off is closed as
the list is read. A proxy that does not read it again is replaced, which
keeps its MAC and address, and the answer names any person whose proxy
could not be told (`egress_not_applied`), rather than saying the site is
reached where it is not (C-5). A sign-in, which keeps what a person's list
held, keeps only an engine's or a provider's hosts from it, so a site taken
off is not put back by the next sign-in. A person with no session running
has theirs written when their next one starts.

**What a machine reports**, as `egressAllowed` in health, only to a
coordinator on 31: `{ machine: { https, http }, people: [{ owner, https,
http, more }] }`, shown as the sites reached are (security.md G20): every
entry to whoever administers the machine, each with the address the fleet
has for it; the machine's list and their own to a person the machine may
act for; `machine: null` and no entry to anybody else; and none of it in
the operator's view, in storage or in an event. `allowedBy` on a site
reached gains `machine` and `me`, after what would keep it allowed whatever
a phone does (`required`, `default`, `env`).

### Told when a site is blocked

A session refused a site its list does not hold, by name on the port its
kind uses, is news its person can act on. The hub turns the proxy's tally
into a notice once an hour a session at most, naming the first site and
counting the others it was refused in between (`more`), and the sidecar's
watcher says it once as `session.egress-blocked`, only to a coordinator on
31. Nothing under `observe`, which refuses no list, and nothing for a
refusal no phone can undo (another port, an address, an address the proxy
never reaches).

**The feed never names the site.** The event goes into the ring in the
coordinator's own words, "was refused a site that is not on the list of
sites it may reach", whatever the box wrote, and both phones label it
*Site blocked*. The site rides only in the push to the session's own
person, sealed to their phone's key: "was refused {site}, which is not on
the list of sites it may reach", or "and {n} more sites". A phone with no
push key is told the feed's words and sent nothing that names the site
(`push.js`, `SITE_FIELDS`), and no log line carries it. A tap opens the
session, whose *Sites reached* line opens its list with the blocked site
first and Allow on its page.

### What the probe measures of it

`fleetwright doctor --egress`'s two reload lines ("a listed change applies
without closing a tunnel", "a removed site's open tunnel is closed") now
make their change as a phone does: probe person 1's site is allowed and
taken off through `changeAllowed`, and the proxy told with `ensureEgress`
and nothing else, as the hub does after `egressallow`. So in CI, on
rootless podman, a session already running reaches a site allowed from a
phone through the same proxy, its other tunnel still carrying TLS, and a
site taken off has its open tunnel closed. What everybody on the box was
allowed from a phone is left off the probe's lists, as its own settings
are.

The probe changes the list as the hub does; it never asks the box. CI asks
the box too (`scripts/egress-allow-smoke.mjs`, after the probe in the same
job): a real sidecar checks each request against a key list signed by a
minter key it pinned from the fleet's address, and the line it builds goes
through the hub's own route to a session already running on its person's
network. What that run holds, each its own line: a signed Allow reached
within seconds through the same proxy, read again on SIGHUP, a TLS session
held open elsewhere still answering; the same request delegated, unsigned
or where no signature can be checked refused, with nothing written and
nothing reloaded; *for everybody* taken from anybody signed on a box that
pins nobody, and from its pinned admin alone on one that does; Stop allowing
closing the tunnel held open to the site; a refused site said once an hour
at most (the hub's clock moved with node's mock of `Date`, as it takes no
clock of its own), its push naming the site only sealed to a phone with a
push key; and a name allowed that leads to loopback, link-local, podman's
own network or another person's session refused with that word. The names
are under `allow-smoke.invalid`, resolved for the run's own containers
alone through a base hosts file of its own. Since protocol 33 it also asks
for the machine's own network (lines 7a to 7e, [below](#what-is-measured-of-it)).

### Not built

Wildcards (a site is matched whole: `example.com` is not
`www.example.com`), an expiry on what was allowed, and allowing an address
are not built. Neither is a notification that opens the site's page
directly: it opens the session, one tap from it.

### For the zero-knowledge round

These fields carry hostnames, which are metadata that can carry a secret a
session leaked: health's `egressSeen` (protocol 30) and `egressAllowed`
(31), and the `site`, `siteKind`, `more` and `siteWhy` of
`session.egress-blocked`'s push. Each `people[]` entry is shaped so it can
be sealed to its viewers' keys whole, and the push already travels sealed.
`egressallow` itself names a site in its parameters, which the coordinator
relays. [`zero-knowledge.md`](./zero-knowledge.md#sites-a-session-reaches),
the adopted design for hosted fleets, decides each: every one of them is
sealed, the site of `egressallow` to the box in the part of a request a
phone seals, and `egresslan`'s switch stays clear. None of it is built.

## The machine's own network

Protocol 33. **A proxied connection to the machine's own network is refused
unless whoever runs the machine says otherwise.** Before it, the proxy let
the private ranges through on purpose, so a registry on the LAN could be
listed; and that made every name a person allowed from a phone a way to
whatever address it answered. A session could ask its person to allow
`registry.example.com`, which answers `192.168.1.1`, and the phone would
show only the name. The owner's decision: refuse the LAN by default, with one
switch a machine.

### What counts

Refused as `lan`, after the name is looked up and by the same check that
holds against DNS rebinding (the tunnel goes to the address that was
checked), every address in:

| Range | Why it is the machine's own network |
|---|---|
| `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` | RFC 1918: a home or office network |
| `100.64.0.0/10` | Shared address space (RFC 6598), never routed on the internet, so no public site is there. On a box it is the carrier's network or, far more often, Tailscale's, whose every machine (a person's laptop, their NAS, a subnet router into the rest of their LAN) is there |
| `fc00::/7` | IPv6 unique local addresses (RFC 4193), IPv6's RFC 1918 |
| `fec0::/10` | IPv6 site-local, deprecated (RFC 3879), the same thing before ULA; cheap to name |
| `64:ff9b:1::/48` | Local-use NAT64 (RFC 8215), which exists to reach the site's own IPv4 networks |

An IPv4 address written as IPv6 counts as itself, for these and for every
word the proxy already refused: the mapped form `::ffff:a.b.c.d`, and the IPv4
inside the well-known NAT64 prefix `64:ff9b::/96`, which a NAT64 gateway on
the box's network would carry there (`64:ff9b::c0a8:101` is `192.168.1.1`,
`64:ff9b::7f00:1` is loopback). Not counted: `198.18.0.0/15`, which proxies of
the Clash family hand out as fake addresses for every name, so refusing it
would refuse every site on a box behind one; the rest of the special-purpose
space, where no LAN lives; 6to4 (`2002::/16`), whose relays carry an embedded
private address nowhere; and the IPv4-compatible form `::a.b.c.d`, deprecated
and routed by nothing the proxy runs on.

The proxy's other words win over `lan` (an address that is also podman's
network or an egress subnet is still said as that), and the switch never
lets one of them through. **Under observe the rule stays**, as loopback's
does: it is an address's refusal, not a list's, and a watched session
reaches less than an open one, never more.

What the session is told, and what the proxy prints:

```
lan.example.com has an address on this machine's own network, which its sessions may not reach unless whoever runs the machine allows it.
{"src":"10.89.201.3","host":"lan.example.com","port":443,"kind":"connect","why":"lan"}
```

### The switch

*Sessions may reach this network*, off unless it is turned on. It is one
switch a machine, for everybody's sessions there, because the machine's own
network is the same for all of them. It goes as `egresslan { to: on|off }`,
a new verb rather than a fifth parameter of `egressallow`, whose four
required parameters name a site; everything else is `egressallow`'s: signed
on the phone of whoever runs the machine for that one request, whatever the
box's mode; never under a delegation (`NEVER_DELEGATED_VERBS`) and never
through MCP (`APP_ONLY`); and on a box that pins its admins, only from one of
them (`pinned-admins.js isBoxWide`). The coordinator refuses it with no
machine named, to a machine before 33 (`host_outdated`), from somebody who
does not run the machine (`not_admin`) and unsigned (`signature_required`),
before anything is sent.

The box keeps it in `egress/machine-lan.json` (`0600`, renamed into place;
none is off) and writes a third file beside every person's lists, `lan`,
which says `allow` only when it is on. Each person's proxy with a running
session reads it again on SIGHUP, in place, the same container, its tunnels
kept; turned off, every tunnel open to such an address is closed and said as
`lan`. The proxy says `lan` in its start and reload lines, which is how the
hub knows a proxy has the rule. The probe's own people are refused it
whatever the switch says. On the box, `/egresslan --to=on|off`.

**What a machine reports**: `egressLan` in health, `true` or `false`, only to
a coordinator on 33, and only where its sessions go through a proxy. Null is
cannot tell: a record that cannot be read (the proxies then refuse), or a
proxy from before this rule still running where its image could not be built
again, which lets the network through whatever the switch says, so *off*
would be a claim the box cannot keep. A machine before 33 says nothing, and
the phones show nothing: it never refused that network.

### Told when it was this, not the list

A site refused for it is a notice like one refused for the list
([above](#told-when-a-site-is-blocked)), with `why: lan`, sent as
`siteWhy: lan` beside the site, and named first when a session was refused
both kinds in the same read. The coordinator says it in its own words, *was
refused a site on this machine’s own network, which its sessions may not
reach*, and under the seal *was refused {site}, which is on this machine’s own
network, and its sessions may not reach it*; `siteWhy` rides sealed with the
site. A box never sends it to a coordinator before 33, which would say it in
the list's words, "not on the list", of a site that is. *Sites reached* says
`lan` on the site's row and page.

### Updating to this release

A box that updates starts refusing its own network, which breaks a session
that reached a registry or a service on the LAN through a listed name. That
is made visible, not silent:

- **The hub brings every running person's proxy up to date as it starts**,
  in the background, so the rule applies at the update rather than at each
  person's next session. A proxy from the earlier release is replaced (the
  proxy's image changed), which drops that person's tunnels once; the rest
  read their lists again.
- **The refusal names the reason**, in the session's own 403 and the proxy's
  line (`why: lan`).
- **The notification and *Sites reached* say it was the machine's own
  network**, not the list.
- **The hub's log says it once per person** after it starts, the first time
  it reads such a refusal: `egress: a session of person <tag> was refused
  <site>, whose address is on this machine's own network. Sessions here reach
  that network only once whoever runs the machine turns on "Sessions may
  reach this network" from their phone (docs/egress.md).`

**Not done: a line at install time about the LAN destinations the proxy saw
recently.** The record keeps names, never the addresses they answered
(egress-seen.js), so the box does not know which past sites were on its
network; looking the names up again at install would be a guess, from the
host rather than the proxy and at another time. The log line above says it
when it is true, from the proxy's own refusal.

To turn it on: the machine's page in the app, *Internet for sessions*,
*Sessions may reach this network*, as whoever runs the machine.

### What is measured of it

Unit tests: `test/egress-proxy.test.js` (every range, the mapped and NAT64
forms, the switch on a reload in both modes, a tunnel closed when it turns
off), `test/egress.test.js` (the third file, a reload in place, a proxy from
before the rule said as cannot tell and not replaced at every start),
`test/egress-allow.test.js` (the record, `/egresslan`, the sidecar's rule
whatever the mode, pinned admins, what health carries and to whom),
`test/egress-seen.test.js` (the notice), `test/egress-coordinator.test.js`
(the coordinator's gate, no delegation, the words of the push).

On real Podman, `scripts/egress-allow-smoke.mjs` (CI's `sandbox.yml`, after
the probe) makes a podman network of its own on a private subnet outside
every egress subnet and podman's own, `192.168.237.0/24` first, and starts a
listener of the session image on it, which says a line of the run's own when
a connection opens. The proxy reaches it the way it reaches the internet, out
of podman's network through the host's routing between the two bridges,
which is the path a box's LAN is reached by; the run never touches the
host's own network. `lan.allow-smoke.invalid` resolves to it in the run's
containers alone. Run here on root podman 4.9.3:

```
 ok   7a. a name allowed from the phone that leads to this machine’s own network is refused, as that, while the switch is off
 ok   7b. delegated, unsigned, unchecked or unpinned, turning it on changes nothing
 ok   7c. turned on by the pinned admin, signed, the same proxy lets the running session reach the listener
 ok   7d. turned off, the tunnel open to the listener is closed and said as lan, and the rest kept
 ok   7e. a site refused for this machine’s own network is said to its person as that, never as the list
```

Broken on purpose, each turns its own lines red: a proxy that never adds the
network to what it refuses (7a, 7b, 7d); a sidecar that takes `egresslan` on
any verdict (7b, and 7c, which then finds it already on); a reload that never
closes a tunnel to it (7d).

### Not built here

A switch per person, or per range; allowing one address on the network
rather than all of it; and a notification that opens the switch.

## What is not injected

The proxy adds nothing to what passes through it. A `CONNECT` tunnel is
bytes in, bytes out: no key is added, no token is swapped, and no CA bundle
is put in the session, so the session's own trust store decides who it is
talking to. The limit bounds **where** a session can send what it holds,
not **what** it holds, and on a limited machine a session holds the same
credentials as on an open one:

- **The Claude login, refresh token included.** A session's Claude Code
  keeps its own sign-in in its conversation volume. From a linked account,
  or a vault sign-in made with `setuptoken --login`, that is the whole
  `.credentials.json` with its `refreshToken` (`seedCredentials`,
  `src/core/podman.js`), because Claude Code renews its own token and
  Remote Control registers again with it. From a vault `setup-token` it is
  a token with no refresh token that lives about a year
  (`seedVaultToken`). This is the stated exception in SEC-CRED-2, and
  closing it is the experiment in
  [recommendations-review.md](./recommendations-review.md) §2, not the
  proxy.
- **An API key for OpenCode**, in that engine's process environment, and,
  where the machine gives the person no engine home, in OpenCode's
  `auth.json` inside the container (`stage`, `sandbox/engine.mjs`;
  [api-engines.md](./api-engines.md)).
- **Not** a GitHub or Cloudflare token: a session asks the broker for one
  per request over its own socket, and none is seeded
  ([credential-broker.md](./credential-broker.md)).

**The machine's own pushes do not pass through a session's proxy.** The
archive and [checkpoint commits](./checkpoints.md) are sent to github.com by
the hub, with the hub's own connection, so they land on a machine whose
sessions may not reach github.com at all, and nothing a session's list says
stops them. The part of a checkpoint that reads the session's files runs in
a container with no network.

A proxy that keeps credentials out of the session and adds them as a
request leaves is designed in [trust.md](./trust.md), "Terminating
credentials at the proxy". It is not built.

## Tests

- `test/egress-config.test.js`: `resolveEgress` for each case: unset, each
  mode, a word it does not know, docker with the allowlist, a route around
  it with and without the escape hatch, the sandbox off and a Mac (`none`).
- `test/sandbox-args.test.js`: each option G18 lists, every spelling, and
  `--network=host` still refused as unsafe.
- `test/egress.test.js`: a network made `--internal --disable-dns`; a
  session's `egress` after a fresh start, a resume and a boot restore, and
  in the start's reply; a proxy that stops as soon as it starts refusing
  the launch in its own words; the proxy image built again from a changed
  Containerfile, and from a changed `proxy.mjs` alone, and kept when that
  build fails; a failed rebuild not tried again for an hour, and tried
  after it; a running proxy on an image built since replaced; the proxy
  started with `--cap-drop=all`, `--user=65534:65534`, `--read-only` and
  `--security-opt=no-new-privileges` and no `--cap-add`, with both lists
  mounted at `/etc/agent-egress/` and the egress subnets it refuses; the
  plain-HTTP list validated, empty by default, and a change to it a new
  proxy; tinyproxy's leftover config removed.
- `test/egress-seen.test.js` (round 3): each tally line taken once across
  overlapping reads, round 2's lines and cut lines left alone; an address
  named as a session only when it is that person's; `allowedBy` and `would`
  by port and kind from the lists as they are; 512 sites a person with the
  least recent going and counted, 8 sessions a site, 30 days; the record
  0600 and renamed into place; `recording: false` for a proxy from before;
  a forgotten session and a forgotten person taken out.
- `test/egress-proxy.test.js`: the proxy itself, run on loopback with a
  lookup and a connection of the test's: a listed site on 443 answered 200
  with bytes both ways, to the address the lookup gave; a site off the
  list, port 80, an address, and a listed name answering loopback,
  link-local, unspecified, multicast, podman's network or an egress subnet
  each refused with 403 and its line; plain HTTP refused unless listed, and
  a listed request forwarded alone in origin-form; capitals and a trailing
  dot the same host; headers over 8 KiB answered 431; a client outside the
  private ranges refused; the 65th client at once refused. Round 3: under
  observe a site off the list, another port and an address go through and
  are tallied with why a list would refuse them, while another person's
  address, loopback, podman's network, link-local and a chunked body are
  still refused; the tally of both outcomes, a flush that empties it, `seq`
  counting up, the 2,049th key an overflow; and, through `serve()` on a
  directory renamed into as the hub does it, the start line, a reload that
  lets a new site through and keeps an allowed tunnel open, one that closes a
  removed site's tunnel under the allowlist and nothing under observe, a list
  it cannot read kept, and stopping printing the minute's tally.
- `test/egress-probe.test.js`: the lines in order from scripted answers;
  plain HTTP forwarded a `FAIL`; the proxy's capability line `ok` with none
  and `FAIL` with `SETUID`;
  both probe people's networks and proxies removed even when a check fails;
  no podman call naming a real person's network or a container the probe
  did not make; the route and gateway lines covering IPv6, an IPv6 address
  off loopback named; and, under rootless podman, the diagnosis reading
  only the probe's own bridges and subnets.
- `test/sidecar.test.js`, `test/egress-coordinator.test.js`: the facts and a
  session's `egress` reach the snapshot as sent when they are words, and as
  null otherwise or when absent.
- `EgressTests.swift`, `EgressTest.kt`, `test/egress-in-apps.test.js`: the
  row, sentence and line for each word on both phones, null included, and
  the same words on both.
- Round 4 (protocol 31). `test/egress-allow.test.js`: what the hub keeps
  and decides for each scope, kind and op, what is always allowed refused
  in words, a full list, an address, nobody and an unreadable record, the
  records 0600 and renamed into place, a forgotten person's gone; the
  command asking the running proxies and saying when one could not be
  told; the sidecar taking it only signed whatever its mode, refusing a
  delegation and a box that cannot check, building one line from it, and
  for everybody only from a pinned admin where the box pins; `egressAllowed`
  in health only to a coordinator on 31, the notices never in health, and
  the event not sent to an older coordinator; the watcher saying a notice
  once. `test/egress.test.js`: what a phone allowed on each person's lists
  by scope and kind, each change a reload and never a new proxy, and a
  sign-in not putting back a site taken off. `test/egress-seen.test.js`:
  `allowedBy` `machine` and `me` after what keeps a site anyway, and a
  notice once an hour with the rest counted. `test/egress-probe.test.js`:
  the reload lines made through a phone's change, and the machine's own
  allowed sites off the probe's lists. `test/egress-coordinator.test.js`:
  who sees `egressAllowed`, its shape, the operator's view and the ring
  without a site; the gate (one named box, 31, who may, signed) and no
  delegation carried or kept; the push with the site under the seal and
  the feed's own words. `EgressTests.swift`, `EgressTest.kt` and
  `test/egress-in-apps.test.js`: where Allow and Stop allowing are drawn,
  the list of what a phone allowed, and the same words on both phones.
- Round 5 (protocol 33, the machine's own network). `test/egress-proxy.test.js`:
  every range refused as `lan` with its sentence, the mapped and NAT64
  forms, the ranges beside them (`172.32/16`, `100.128/9`, `198.18/15`,
  public NAT64) let through, the switch letting each through and nothing
  else, observe refusing it, and through `serve()` the `lan` file read on a
  reload, a tunnel to it closed and said as `lan` when it turns off, in both
  modes, the other tunnel kept. `test/egress.test.js`: the file beside every
  person's lists, each change a reload in place, the probe's people refused
  it, and a proxy from before the rule kept without churn and the switch
  reported as null. `test/egress-allow.test.js`: the record, `/egresslan`,
  the sidecar's rule whatever the mode, pinned admins, `egressLan` only to a
  coordinator on 33, a `lan` notice never to one before, the watcher's
  words. `test/egress-seen.test.js`: a `lan` notice in either mode, named
  before a list's. `test/egress-config.test.js`: the hub reports it only
  behind a proxy. `test/egress-coordinator.test.js`: kept only from 33, the
  gate, no delegation, no MCP, the push's words. `EgressTests.swift`,
  `EgressTest.kt` and `test/egress-in-apps.test.js`: where the switch and
  its value are drawn, a site refused for it, and the same words on both.
  `scripts/egress-allow-smoke.mjs` 7a to 7e on real Podman.
