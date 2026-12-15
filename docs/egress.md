# What a machine's sessions can reach

> Every machine now says whether its sessions can reach the whole internet or
> only a list of sites, and every session says which it started with. A
> machine that asks for a limit it cannot give does not start. On the
> machine, `fleetwright doctor --egress` checks the limit with real
> containers and prints what it found; CI runs the same check on rootless
> Podman.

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

The words every side uses are in `src/fleet/protocol/egress.js`. How a
machine works out its own mode is `resolveEgress` in `src/config.js`. The
probe is `src/core/egress-probe.js`.

## The modes

| mode | what a session gets | how a machine gets it |
|---|---|---|
| `open` | any site on the internet, as before | the default, and `FLEETWRIGHT_SANDBOX_EGRESS=open` |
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

**`observe` is not built.** The word is fixed in the protocol, and both
phones already have the words for it ("Watched"), so that every side holds
the same list from the start. A hub with this release does not understand
it: `FLEETWRIGHT_SANDBOX_EGRESS=observe` is ignored with the warning
`FLEETWRIGHT_SANDBOX_EGRESS=observe is not a mode this understands (open or
allowlist); ignoring it.`, and the machine is open. The same is true of any
other word.

## What a machine reports

Three facts in health, from `/api/state` through the sidecar and the
coordinator to the phones:

| field | values | what it means |
|---|---|---|
| `egress` | `allowlist`, `open`, `none` (and `observe`, which no hub sends yet) | what a session started on this machine now gets |
| `egressSource` | `env`, `default` (and `admins`, which no hub sends yet) | where the mode came from: `FLEETWRIGHT_SANDBOX_EGRESS`, or the release's default. Null beside `none`, which no setting decided |
| `egressWhy` | `args` (and `docker`, `machines`, which no hub sends yet) | why the machine is open when somebody asked for a limit. Null beside anything but `open` |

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
machine's page on every phone says Limited once it reports. Sessions
already running keep what they started with, and their page says so, until
they restart.

The hub refuses to start, with the reason in its log (`config: …`), in two
cases where it could not keep the promise:

- **On docker** (`FLEETWRIGHT_PODMAN_BIN` is docker): `FLEETWRIGHT_SANDBOX_EGRESS=allowlist needs
  podman: the limit puts each person's sessions on a podman network of their
  own, and FLEETWRIGHT_PODMAN_BIN is docker. Set it to open, or run podman.`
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
writes under `egress/<tag>/`, mounted at `/etc/agent-egress/`: `allow.list`
and `http.list`, one host per line.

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
  default). Other private addresses are allowed, so a registry on the LAN
  can be listed. The tunnel goes to the address that was checked, never a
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
`scheme`, `chunked`, `malformed`, `too-large`, `slow`, `source`, `busy`, or
the kind of address a listed name answered (`loopback`, `link-local`,
`unspecified`, `multicast`, `podman`, `egress-subnet`). `host` and `port`
are null where it could not tell. Nothing is printed for a request it lets
through. These lines are what the next round, observe mode, builds on.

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

**Each person's proxy is replaced at their next launch, at the same
address.** The lists and the image are new, so the first launch of each
person's after the hub is upgraded builds the image once and starts their
proxy again. Their running sessions keep the same address and keep
working, but each of their open tunnels drops once, as it does whenever
their list changes; a client that reconnects carries on. Nobody else's
proxy is touched, and a person with nothing launched keeps the old one
until they launch.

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
egress  this machine: <allowlist|open|none> (<env|default>)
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

## What the phones show

The words are the same on both phones, held equal by
`test/egress-in-apps.test.js`, and live in `Egress.swift` and `Egress.kt`.
Nothing here is a control: a machine's limit is set in its own
configuration in this round, so the phones only say it.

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

The phones also carry the sentences for `observe` and for `docker`, which no
machine sends yet, so they are ready when one does.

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
- `test/egress-proxy.test.js`: the proxy itself, run on loopback with a
  lookup and a connection of the test's: a listed site on 443 answered 200
  with bytes both ways, to the address the lookup gave; a site off the
  list, port 80, an address, and a listed name answering loopback,
  link-local, unspecified, multicast, podman's network or an egress subnet
  each refused with 403 and its line; plain HTTP refused unless listed, and
  a listed request forwarded alone in origin-form; capitals and a trailing
  dot the same host; headers over 8 KiB answered 431; a client outside the
  private ranges refused; the 65th client at once refused.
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
