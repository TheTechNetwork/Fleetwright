# A machine from your own hypervisor

**Status: built.** A pool that already has Xen Orchestra is added through a
machine already in the fleet ("What ships first", below), and one that has
none gets one first ("A pool without Xen Orchestra"); the policy job
builds its edge router and its **machine image**; and a session starts on a
**new machine from that image** from New session › Where on either phone
("Machines from your pool", next). The policy job also makes the pool **a
machine of its own** that holds it ("A machine of its own"), and **labs**: networks of their
own on the edge router, open or closed, a session's machine alone on one
("Labs"). **Not yet run:** a real XCP-ng pool behind Xen Orchestra, and the
install on one. Seeing inside a lab is designed and not built ("Seeing what
crossed a lab"). XCP-ng, through Xen Orchestra; Proxmox is a second driver ("The
interface", below, and `proxmox.md`).

A session today runs in a container on a box, or on a GitHub Actions runner
that is gone in six hours. Neither is a real machine on a network you own:
a container shares the box's kernel and has no interfaces of its own to route
or sniff, and a runner is somebody else's computer on somebody else's network.
Some work needs a whole VM: a router in front of it, a network with nothing
else on it, a kernel it may break, traffic somebody can inspect. The shape
that gets there is the one runners already proved: a machine is cloned,
**joins by itself**, does the job, and is destroyed. The difference is whose
hardware it is, and where the credential that clones it lives.

## Machines from your pool

> Still can't run sessions on it.

What happens, from the phone to a session on a VM:

1. **The pool's token is kept in your vault.** Setup seals the limited user's
   token to your phone (the hand-off, below). The phone now also puts that
   record in your vault as `hypervisor:<address>`, after setup and from the
   hypervisor's page (Machines › the pool › Let my machines use this pool) for
   a pool set up before. The minter checks the record names that address.
2. **The boxes you approved hold it, in memory only.** Each sidecar pass
   (every ten minutes) hands an approved box everything you keep, and the box
   takes the pool records out before its hub sees the answer, so nothing
   writes them to disk (`src/fleet/host/xo-pools.js`). Sessions never see
   them: a pool's token is its own kind, not a named secret.
3. **The box looks at the pool.** Signed in with the limited token, it finds
   the Fleetwright machine images there (templates tagged
   `fleetwright-image` that are in the fleet's resource set) and reports them
   in its health, never the token. The
   coordinator offers each person the images on their own pools as
   `vmImages`, and both phones list them under New session › Where as "New
   machine from Fleetwright Debian 13 on rack".
4. **You start a session there.** `provision { platform: "vm", template,
   minutes }`, with the session beside it as a runner's is. The coordinator
   mints a single-use ticket bound to you, holds the session, and asks a box
   that holds your pool with that image; one that cannot reach the pool hands
   on to the next, and a refusal from the pool itself (no room in its limits)
   is the answer. A box whose last look at the pool failed is not asked, and
   when it is the only one holding the pool the refusal names it and says to
   check Xen Orchestra from its network, rather than that no box holds the
   pool.
5. **The box clones the image** onto the uplink, behind the edge router, or
   onto a network of the pool you chose (protocol 9, below), counted against
   the resource set, tagged `fleetwright-session`, with the time it must be
   gone by, when it was made, the image, the network and whose it is, and
   booted with a cloud-init drive holding one file: the coordinator, the
   ticket, whose machine it is, and a backstop for its end. Your SSH public
   keys go on the same drive, when you keep some. **Not your Claude login**:
   every box holding the pool's token may export the drive through Xen
   Orchestra (below, and `docs/security.md`, G14). Xen Orchestra is asked to
   destroy the drive once the machine has booted, which 5.211.0 does five
   minutes after the machine is running with its drivers detected
   (`vdiDelayBeforeRemovingCloudConfigDrive`).
6. **The machine joins by itself.** `install/fleetwright-vm-join` wipes the
   drive first, and says *wiped* only when the write took ("How a clone
   joins", below), moves the file beside the sidecar's key and starts the
   services, which the image left off. The sidecar enrols itself once at
   `/api/enroll/vm` with the ticket, under the name the coordinator derives
   from it (`vm-<ticket id>`). Then it asks for your Claude login over the
   connection its key opened, and a box holding your login hands it over,
   sealed to the machine (`vmlogin`, `docs/intents.md`): the box that made it,
   by the VM's id, or, when that one holds no login of yours (your pool's own
   machine is let in for the pool's item alone, and it is asked first to make
   machines), another of your boxes, which finds the machine on your pool
   under its name, tagged as made for you, in the fleet's set and running;
   still running either way, and once from each box. The hub keeps it as
   a runner's, and the file is deleted. It is then a temporary host in every
   way: yours, placed only by name, retired with its key on a goodbye, or
   the moment a box holding the pool reports the pool without it
   (`docs/ephemeral-hosts.md`).
7. **The session starts on it**, from the first health frame that says it
   can take one; a frame from before its login has arrived holds the start
   for the next. A machine handed no login says so on its page, with what
   your boxes answered when it asked (it asks once), and not the runner's
   remedy, which names a repository and Actions secrets it does not have.
8. **It ends on time.** The box holding the pool looks every two minutes,
   and removes, disks and all, every machine tagged `fleetwright-session`
   that has stopped past the end in its tag, and any still running a minute
   past it. One still running is stopped cleanly where it has the guest
   agent, so the sidecar inside is told and says goodbye to the coordinator,
   which retires the machine on the spot; a hard stop cut the socket
   instead, and the machine sat under Machines as "not reporting" for the
   ten minutes a runner gets to dial back. One stopped before its end was not done: a host reboot or an
   evacuation stopped it, and the box starts it again, once; stopped again
   after that, it waits for its end. One made less than five minutes ago is
   left to boot. The end is the box's to keep because a person can move it
   (Give it longer, below); the machine's own power-off is a backstop thirty
   minutes past the longest a machine can live, for a pool no box reaches
   any more. Nothing else on the pool is touched.

**What a session there runs on** is your own Claude login from your vault. A
setup-token cannot open Remote Control, so, as on a runner, the
notification that matters is the one when its task is done.

**The machine image** is built by the policy job, which already holds the
admin sign-in: switch on "Make the machine image for sessions" under Internet access.
It is Debian 13's own cloud image, pinned by its published SHA-512, with
Fleetwright installed from this fleet's `/install` and not enrolled, built
behind the edge router on the storage picked, and turned into a template in
the resource set. Its build is on the Lock Screen and in Android's ongoing
notification, like the router's. Details under "Templates, built by the
policy job".

Machines on the uplink cannot reach each other unless they are put in a
group ("Machines that work together").

**Not yet:** a pool has to be added and approved boxes have to reach it; the
first clone has not been run on a real XCP-ng pool.

## Machines kept ready

> Standby VMs to speed up session starts.

A session on a new machine waits for a clone, a boot and an enrolment: a
minute or two. **Kept ready**, it does not. Under Machines › Keep machines
ready a person keeps up to three machines from one image booted and joined,
on a network of the pool or behind the edge router (`PUT /api/vm-standby
{ template, count, network }`).

- **Taking one.** A session asking for that image on that network starts on
  a ready machine at once, as its owner, by name, and the coordinator makes
  another behind it. A machine is taken only while it is connected and
  healthy and has the time the session asked for still left on it, by the
  pool's last look; otherwise a fresh one is made as before.
- **Never given back.** A machine a session has used is that session's. The
  next session gets one nobody has used, so no session inherits another's
  files, processes or history.
- **Made like any other.** A ticket bound to the person, a box holding their
  pool, the image, its whole 350 minutes and no session. It is replaced when
  its life runs out, and swept by the box like every machine.
- **Topped up** from a holding box's health frame, at most once a minute and
  one machine per person at a time, so a burst cannot ask for a pool's worth.
  Asking for fewer, or none, ends the ones no longer wanted, as End it now
  would.
- **What it costs** is said on the setting before it is asked for: each kept
  machine is a machine's worth of the pool, all the time, inside the resource
  set's limits like any other.

The phones show how many are ready and being made, mark the image with one
ready in New session › Where as "ready now", and name a kept machine in the
list as kept ready. The coordinator keeps the wish and the machines made for
it as `vmStandby` (`src/fleet/coordinator/vm-standby.js`): a refusal past 32
people, at most six machines each, and a machine that never enrolled
forgotten after fifteen minutes.

**And why the last one did not come**, kept until one does: a machine that
did not join within those fifteen minutes, or a box that would not make one,
is a sentence beside the count (`failed`), and the one being made says when it
was asked for (`since`). It used to be forgotten in silence, so the count went
from "1 being made" to "0 being made" with nothing to say a machine had failed.
A kept machine counts as being made from its ticket, before the box is asked,
and one person's top-ups run one at a time: a real pool was asked for two
machines for one kept ready, by the Keep button and a health frame at once.
And a kept machine is counted until it is gone, not until it is unwell: one
that has enrolled but cannot take a session yet (its socket not up, or no
Claude login for it yet) counts as being made, and is forgotten only when
its enrolment is revoked or missing, it is no longer the person's, or it is
past its end by the pool's last look. It used to fall out of the count the
moment it was not ready, so the next top-up made another and Keep fewer could
not end one it had forgotten: two, three, four machines on a real pool for
one kept ready.

## Machines that work together

> Allow fleet pool tests, so think testing HA for something, which means the
> 3 VMs need to reach each other. Allow requesting VMs to be connected on
> their own network, with a default of isolate from each other and only
> allow outbound.

**By default a machine reaches the internet and nothing else, and nothing
reaches it.** The edge router already keeps every machine off your LAN, the
pool's API and the rest of private address space. But the machines behind it
share one network, the uplink, so without more they could reach each other
directly, without passing the router. Now each one, at every boot, drops any
connection opened to it from the uplink except by the router itself
(`install/fleetwright-net`, an nftables table `inet fleetwright`); replies to
what it opened still come back in, and inbound IPv6 is dropped. If the filter
cannot be put in place the machine powers off rather than sit open beside
everyone else's, and the box that made it removes it.

**A group is how machines that need each other are let through.** In a
pool's policy, under *Machines that work together*, a person asks for up to
four **group networks**, `fleetwright-group-1` to `-4`: private networks in
the way out's pool with no interface of their own, so nothing reaches them
but the machines on them. The policy job makes them with the admin sign-in
(the fleet's limited user cannot make networks) and puts them in the resource
set. It never removes one, because a machine may be on it, and applying a
policy keeps them in the set whatever the phone sent.

Then, in New session › Where, *Work with others on* puts the new machine on
one as well as its own network (`provision { group }`, protocol 10). Start
three machines with the same group and they reach each other on it:

- **An address each**, in 10.200.0.0/16, taken from the machine's ticket id
  and moved past any other machine in that group has. There is no DHCP on a
  group network; the address is set at every boot, on the interface whose MAC
  (also from the ticket id) the box gave it.
- **A name each**: `vm-xxxxxxxxxxxx.local`, over mDNS (avahi), so a test can
  name its peers rather than carry addresses.
- **Everything is let in on the group network**, and the uplink stays
  fenced: in a group, a machine is still closed to every machine that is not.
- **A group is the pool's, not a person's.** Two people who keep tokens for
  the same pool share its group networks: their machines in group 1 reach
  each other. A pool shared that way wants a group each.
- **The page says it.** A machine's page names its group, its address there
  and its `.local` name. The box tags it `fleetwright-grp:` and
  `fleetwright-gip:` in Xen Orchestra, so the next machine in the group, made
  by any box, avoids the address.

**A network of your own choosing is left as it is.** A machine put on one of
the pool's networks instead of behind the router gets no fence: that network
is yours, with whatever is on it already.

**What this is, and is not.** The fence is inside each machine, so it holds
against every other machine on the uplink, and not against the machine's own
root: a session that removes it exposes itself and nothing else. It does not
stop a machine with root sending forged frames on the uplink (ARP or spoofed
sources); the router's own rules are the boundary no session can touch, and
a lab (below), a network of its own on the router, is the shape for work that
must not share a segment at all. A group network, like the uplink, is local to one host of a
pool without Xen Orchestra's SDN controller, so the machines of a group must
land on one host to reach each other. The script and its unit travel on the
cloud-init drive, so machines from images built before them are fenced too;
images built now carry nftables and avahi, and an older clone installs them
when it can.

## Working a machine

> Vm console, settings, reboot, ssh os selection not just Debian.

**Each machine on your pools has a page**, under Machines › On your
hypervisor on both phones, and from a `vm-` host's own page. It says what the
box holding the pool last saw: the state, the image it was made from, the
Xen Orchestra it is on, its network, its size and when it ends. Each is
*cannot tell* when Xen Orchestra had not said, never a blank or a zero. The
box reports them in its health (`xo[].machines`), and the coordinator hands
each person their own as `vmMachines`.

**What you can do with it**, through the `vmctl` verb (protocol 9). The
coordinator asks the boxes holding your pools in turn, the one that last saw
the machine first, and the box signs in with your pool's token and works only
a machine tagged as made for you (`fleetwright-for:`), since two people can
hold the same Xen Orchestra. A box too old for the verb is skipped, and when
every box was, the answer is `host_outdated`: none was new enough to be
asked, each named with what it needs, rather than that none could find the
machine, which would send you looking for it. A pool's page from away
(`xolook`, `xoact`, [`manage.md`](./manage.md)) answers the same way, rather
than that none could reach the pool.

| Action | What the box does |
|---|---|
| **Restart** | `vm.restart`: clean where the machine reports its guest agent, hard where it does not or refuses the clean one (Xen Orchestra's clean reboot needs the guest agent, which every image carries: see "It carries the guest agent"). A session running on it ends; the machine is back in the fleet in a minute or so. |
| **Give it longer** | Moves the end in its tag, never past 350 minutes from when it was made, so asking again and again does not keep a machine alive for ever. |
| **Restart with this size** | Marks it busy (with the time: a mark older than half an hour is a sidecar that died mid-resize, and no longer holds the sweep off) so the sweep does not take the stop for done, stops it (clean or hard, as Restart), sets vCPUs and memory, and starts it again whatever the pool said. Xen Orchestra holds the size to the resource set; a refusal restarts it at its old size and says why. A machine that takes the size and then will not start with it (no host has that much memory free) is put back to its old size and started again; if it will not start at that either, it is left stopped and marked, not removed, and the reply says so. |
| **End it now** | Force-stops it and removes it with its disk. |

Each that interrupts a session asks first. None is held on the phone to be
sent later: a restart replayed hours after it was asked for is not what
anybody asked for.

**The console opens in the app** on a phone that holds the pool's token, for
a machine that is running: the same console as the pool's page under
Hypervisors (`docs/manage.md`, "The console"), the phone opening the socket
to Xen Orchestra with the token and the pinned certificate and a web view
drawing the bytes, from the pool's own network. Asked for: "Why not open in
web view". On a phone that does not hold the token, the console is Xen
Orchestra's own, opened in the browser at
`https://<address>/#/vms/<id>/console`, where you sign in to Xen Orchestra;
a console streamed through the fleet would make the phone hold a token it
does not have.

**SSH.** Keep your public keys under You › Credentials › SSH keys. They are
one secret in your vault, `SSH_AUTHORIZED_KEYS`, one key a line, checked on
the phone and again on the box to be public keys and nothing else. A machine
made after that takes them on its `fleetwright` account, which may then use
sudo: the machine is yours alone and exists for one job (Inside the VM). Its
page gives the command, `ssh fleetwright@<address>`, once its guest agent has
said the address. A machine on the uplink is reachable only from behind the
edge router; for SSH from your own network, start it on one of yours.

### SSH in the app

Asked for: "if it's not on local network should be able to reach it somehow
as well as ssh". **A running machine whose address its guest agent has said
offers Open a terminal**, on both phones, on Xen Orchestra and Proxmox VE
alike: a terminal in the app (xterm.js, the page `src/term/page.js` built by
`scripts/build-term.mjs`), signed in as `fleetwright` over SSH.

- **The phone's own key.** Each phone makes an Ed25519 key the first time
  (`PhoneSSHKey.swift`, `SshTerminal.kt`), keeps it (the Keychain, this
  device only; Android's encrypted secrets) and never hands it to the page.
  Its public half goes in your vault as an item of its own,
  `SSH_KEY_PHONE.<id>`, beside the keys you pasted: the vault gives nothing
  back to a phone, so adding to the pasted list would mean replacing it. The
  boxes take both (`isSshKeysItem`). Add it from the terminal when a machine
  refuses the phone's key, or under You › SSH keys › This phone. **A machine
  made after that takes it**; one already running keeps what it was made with.
- **On the machine's network first, then from away.** The phone dials the
  machine's address itself. When that does not answer, it goes through one of
  your machines that holds the pool: the console tunnel names the machine
  (`machine=vm-…`, `openapi.json`), and the box dials that machine's address,
  port 22, only for a running machine made for the person asking
  (`sshAddress`, `sshTarget`). The phone speaks SSH through those bytes, so
  the box and the fleet carry SSH's ciphertext.
- **The host key is held to the first one the machine showed**, by its name.
  Each machine is made fresh under a name nobody had, so a different key later
  is refused with nothing sent.

**The network.** New session › Where offers the pool's networks the fleet may
use besides the default, *Default (internet only)*. A network of yours puts the
machine beside your own machines, which is what SSH from your laptop needs and
exactly what the uplink exists to prevent, so it is a choice and never the
default. The box takes only a network it saw on that pool
(`provision.network`, protocol 9).

**The operating system.** The policy offers one switch per image the machine
can build: Debian 13, Ubuntu 24.04 LTS and Ubuntu 26.04 LTS, each from its
publisher's own cloud image, pinned by its published checksum (Ubuntu's by
SHA-256 from its release's `SHA256SUMS`). Every image is downloaded as the
qcow2 its publisher ships, and the box reads the raw disk out of it into Xen
Orchestra's disk import as it uploads (`src/fleet/host/qcow2.js`, Node's own
zlib, nothing to install). The pool cannot take the qcow2 itself: XCP-ng's
`qcow-stream-tool` refuses compressed clusters (`Compressed_unsupported`),
and every distribution compresses them. Each image is its own
template, tagged `fleetwright-image:<key>`, and New session lists every image
on your pools. A machine older than the choice is offered Debian alone. One
that is there can be kept, rebuilt or removed from the same screen ("Keep,
rebuild or remove", under Templates).

### A machine of its own

**The policy screen offers to make the pool a Fleetwright machine of its
own**, under Internet access, from a machine whose setup offers it (`holder` in
`can`). Until then, the boxes that hold a pool's token are whichever machines
its owner approved, and that is often the laptop that set the pool up. When
the laptop sleeps, nothing can start a machine on the pool. The pool's own
machine stays up.

**What Apply does**, last, after the router and the images:

1. It reuses the one on the pool if there is one, and starts it if it is off.
2. Otherwise it clones one from the pool's machine image (Debian's, where
   there is one) with the admin sign-in.
   **The clone takes the newest build of its suite before it joins**, five
   minutes at most, unless its owner chose that machines may not update
   themselves (Machines made here). An image is a snapshot of released
   versions or of main on the day it was built, and this machine stays up for
   months: one made from a months-old image joined on months-old code, and one
   whose package was too old to refresh its package lists through the fleet
   never caught up. Asked for: "Use main releases instead of published doesn't
   work on hypervisor". When it cannot reach a build it joins on the image's
   and says so in its journal, with `/var/log/fleetwright-first-boot.log`.
3. The clone goes on the way out, because it has to reach Xen Orchestra and
   the coordinator, and the uplink behind the router reaches neither by
   design.
4. The clone is made outside the fleet's resource set. It does not count
   against the fleet's limits, and the limited user the fleet works with can
   neither see it nor remove it.
5. It is tagged `fleetwright-holder` and `fleetwright-holder-for:<address>`,
   and carries none of the tags the sweep removes machines by. **The tags alone
   do not make it the pool's machine.** Anybody who may tag a VM could tag one,
   and the fleet's own user may tag every VM it creates; a machine counts only
   when it also sits in no resource set (seventh audit) **and is on the list of
   what the policy job made**, `fleetwright-made`, which only an admin of Xen
   Orchestra can write (eighth audit, `xo-holder.js`, `isHolder`). Sitting in
   no set says an admin made the VM, not who tagged it: tagging needs only
   `administrate` on the VM, so somebody given that on one VM an admin made
   could plant both tags, and the job then started it, the edge router sent
   its logs to it, and the phone showed it in place of the real one. The job
   lists the machine as soon as Xen Orchestra has made it.

   **A machine made before the list is not taken for one.** It cannot be told
   from a planted VM, and listing whichever is there at the next job would
   list a planted one as readily, on any pool, for as long as the rule stood.
   So the job passes it over: it is not started, the phone does not show it
   and offers to make one, and the next edge build stops sending it logs.
   Making one makes a new machine on the list. The old one is still an
   enrolled host, and still holds the pool if you approved it; delete it in
   Xen Orchestra once the new one has joined.

**Named for what it is.** In Xen Orchestra the VM is `fw-xo-` and its fleet
name, so `holder-d27a71` is the VM `fw-xo-holder-d27a71`; on Proxmox VE it is
`fw-pve-holder-…` (docs/proxmox.md). Asked for by the owner, who could not
tell which VM on a hypervisor was which holder in the fleet: a bare
`holder-…` among the hypervisor's VMs said neither that Fleetwright made it
nor which kind of hypervisor it held. Only the hypervisor's display name
carries the mark. Its fleet name, its hostname and the name it joins under
stay `holder-d27a71`, the name the coordinator gave and the pin was bound to
(`src/fleet/protocol/holder-join.js`, `holderVmName`).

One made before this is renamed the next time the policy job finds it there,
running or started: `vm.set` with its `name_label` and nothing else, never
made again. The job's sentence says so: "The pool’s own machine,
holder-d27a71, is already there. Named it fw-xo-holder-d27a71 in Xen
Orchestra; the fleet still knows it as holder-d27a71." Only the VM the job
already takes for the pool's own machine, by the tags and the list above,
and only while it still has the bare fleet name; a name somebody gave it is
theirs, and is left. A rename Xen Orchestra refuses is said in the same
sentence, and the job carries on, because the machine is there either way.

Whatever reads the name back reads either form as the fleet name
(`holderOfVm`): the report of one removed to be made again, which the
coordinator retires the host by, and the policy screen's "Replacing
holder-d27a71", which is the row under Machines the person came from.

Asking for one where the pool has no image also asks for Debian's image, and
for the router the image is built behind.

**It asks to join, and your phone lets it in.** A first boot can take longer
than the ten minutes an enrolment pin lasts, and a holder that missed its pin
used to sit running outside the fleet for good. So when the box running the
job says `holder-ask` in `can`, Apply also makes a **secret**: 32 random bytes,
made on the phone, kept there behind its owner (the Keychain with
`.userPresence` on iOS; on Android, encrypted to an RSA key in the Keystore
whose private half opens only after a strong biometric or the screen lock, for
each use, through the cipher the system's prompt hands back, so a hooked
prompt opens nothing).
The phone seals the secret to the job with the rest of the choice
(`holderSecret`), and the box puts it on the machine's cloud-init drive.

1. **The name is held for a day.** The box asks the coordinator for a pin as
   before (a `holder-pin` frame, at most three a job, only from the box running
   that person's policy job). With the pool's address in the frame, the
   coordinator also holds the name it chose (`holder-` and six hex, never one a
   host has) for that person for 24 hours (`src/fleet/coordinator/holder-joins.js`).
2. **The machine asks.** Its sidecar makes its key, and POSTs
   `/api/holder/join` with the name, the key, and a proof: HMAC-SHA-256 under
   the secret over `fleetwright-holder-join/1`, the name, the address and the
   whole SHA-256 of the key (`src/fleet/protocol/holder-join.js`). It asks
   again every ten minutes while the name is held, checks every minute whether
   it is in, and wipes the secret once it is. The coordinator keeps at most
   three requests a name, pushes `<name> is ready to join` to its owner, and
   never sees the secret.
3. **The phone checks it, not the coordinator, and the phone that made it
   lets it in by itself.** The secrets this phone made for that address are
   its own to read (kept as the fleet credential is: after the first unlock,
   this device only, and never in a backup), and it looks for a request one
   of them proves, made over the key the request carries. A coordinator that
   offered a key of its own under the holder's name has no proof to offer with
   it. The phone tries this the moment it sees the request: on Machines, where
   the name is the first card, and from the push that says it asks, which
   wakes the app. Asked for: *"If I authorize the creation of a holder why do
   I need to let it in? Carry the authorization from the creation: if it's
   the same VM, allow it in."* The proof is that authorisation, carried from
   Apply to the request. A request no secret proves is said as such, and
   nothing is let in; **Let it in** stays on the card, and on the push, for a
   request the phone could not settle by itself: a phone that did not make the
   machine says it cannot check it, and a secret from before this change is
   still behind Face ID (or the fingerprint, or the screen lock), which the
   tap opens.
4. **One approval does both.** The phone lets that key into the fleet
   (`POST /api/holders/<name>/approve`), and approves the same key in the vault
   with a grant scoped to `hypervisor:<address>` and nothing else (`only`, in
   docs/vault.md). The secret that proved it is deleted, and the notification
   that said it asks becomes the word that it joined. **Decline** drops the
   requests and keeps the name held for the right one.

   **Why the owner's face is not in front of it any more.** It stood between a
   process running as the app and the approval. That process already holds
   the fleet credential and the signing key that approve any box's key in the
   vault with no face, so the face on this one item guarded nothing the rest
   of the phone did not already give away, and it cost a second tap for a
   machine the person had just asked for. What carries the security is the
   proof: only the machine that read this phone's secret off its own
   cloud-init drive can make it, the coordinator never has the secret, and
   the grant it earns is one item, the pool's.

A box older than `holder-ask` still makes a machine that joins with its pin
alone, as a permanent host of nobody's. The pin is on the drive of one that
asks too, for an image whose join script predates the asking: a script that
reads the secret drops the pin unused and is not in the fleet at all until it
is let in.

**Make it again** is on the policy screen for the one there, from a box that
says `holder-ask`, and on the machine's own page under Machines, for the person
whose pool it is: Apply stops it, removes it with its disk, and makes a new
one that asks to join (`holderAgain`). From the machine's page the tap and the
sign-in are the whole of it: the screen opens, Face ID opens the kept sign-in
or the person types it, and once the box has read the pool the phone sends the
choice by itself, with the switch on and nothing else changed, in place of the
form and its Apply (asked for: "Recreate the holder from the holder page less
clicks"). The form opens instead, with one line on why, when the pool has no
such machine on the way out any more, the box cannot make one that asks, or
the choice as it stands would be refused. The snapshot says which pool a
holder holds (`holds` on its row, from its own health, to the person whose
pool it is and nobody else), which is how the phone knows to offer it there.
It is for a holder that never joined. One
that has joined does not need it. One that had joined and is made again anyway
is also retired from the fleet: the job reports the fleet name of the VM it
removed, from either name the VM had (`xosetup.holder-removed`, a name of the
coordinator's own shape only), and
the coordinator revokes that host if it is a pool's own machine of the job's
owner, so it does not sit under Machines as "not reporting" beside the new
one. Asked for: "Recreating holder didn't delete old one", about a row the
VM had already left behind.

**Machines says which hypervisor each one holds.** Where another machine says
who can start a session on it, its card and its page read *Holds Xen
Orchestra at 10.10.10.230. Runs no sessions.*, or *Holds Proxmox VE at
10.69.10.10:8006. Runs no sessions.* for a cluster's, and a calm one's row
leads with the same words before what it runs: *healthy · holds Proxmox VE at
10.69.10.10:8006 · main-956*. Asked: *"Which holder is for which
hypervisor?"*, by an owner with one of each. The one that wanted a look was a
card that said "Manages this pool", which names no pool, and the calm one was
a row that drew only what it runs, as if it were any other machine. The
snapshot sends the kind beside the address (`holdsKind`, `xo` or `proxmox`,
from the same entry of its health as `holds`), to the person whose pool it is
and nobody else. Anybody else, a machine that has not said, and a coordinator
from before it read *Manages this pool. Runs no sessions.*, which is cannot
tell (C-5); a coordinator that sent the address and no kind gives the address
alone. A Proxmox VE cluster's machine marks its entry `holder` before its
first look and while the cluster does not answer, as Xen Orchestra's always
did: only a look that answered used to say it, so one cut off from its
cluster stopped being named.

**It holds nothing until your phone approves it.** Without the asking, it
joins the fleet like any box, and the pool's token reaches it only as the
`hypervisor:` vault item, once you approve its key on its page under Machines.
With it, the approval is the one above, given by the phone that made it when
the proof checks, or by your tap, and holds that one item. Nothing the box or
the coordinator does can approve it.

**Once approved, it is asked first.** It asks the vault like any approved box,
every ten minutes, and is given that one item; its health then marks that
pool's entry `holder`. The coordinator asks it before the other boxes holding
your token, both to make your machines and to work them, after the box that
last saw the machine. The other boxes are the fallback. A machine from a
hypervisor is otherwise given no vault key at all, since nobody approved it;
the pool's own machine is the one whose key its owner did approve, and one
made before the sidecar knew that held nothing, so its journal had no `vault:`
line and the coordinator never learned which pool it held.

**It runs no sessions.** It holds the pool for the fleet, and a session on it
would share the one machine every other start on that pool goes through. The
coordinator knows it by its name, which only the coordinator gives out
(`holder-` and six hex, `HOLDER_ID_RE`), and asked for: "Should the pool's own
machine ever run sessions? No".

- **It is never placed.** Wherever fits passes it over, and a start named at
  it is refused with that reason (`src/fleet/coordinator/scheduler.js`).
- **It is still asked about itself.** Check for updates and its health go to
  it like any box's, and so do a full box's and a degraded one's: a question
  leaves nothing on the box it asks. They were held to the rules for new work,
  and Check for updates on it answered only that it runs no sessions.
- **It is never degraded for having no Claude account.** Nobody links one
  there, so the zero is its ordinary state (`registry.js`, `runsNoSessions`).
  The phones say "This pool’s own machine. It holds the pool for the fleet and
  runs no sessions." where another machine says who can start one, never in
  the attention colour.
- **New session › Where does not offer it**, and offers no machine a start
  would not reach: the snapshot says `takesSessions` for each host, by the
  rule placement uses, and `holder` for this one. Against a coordinator too
  old to say, the phones offer the healthy machines, as before.

### Machines made here

**What the pool's machines may do from the app is chosen on its policy**,
under Machines made here: update their system, and reboot. They are the
same two grants `sudo fleetwright grant upgrades on` and `grant reboot on`
set on a box you installed yourself (`docs/packaging.md`), chosen once for
every machine made on the pool from then on, the pool's own included. The
switches start from the image's own answers, updates yes and reboot no, or
from what this phone last kept for the pool, and only a box whose setup says
`machine-grants` in `can` offers them.

**A machine is born with them.** Apply sends them for the pool's own machine
it makes now (`grants` in the policy, `checkPolicy`). Once the job is done
the phone keeps the same answers in the pool's record, beside its token, and
keeps the record in the fleet, so the box that makes a session's machine
reads them where it reads the token (`poolRecord`, `src/fleet/host/xo-pools.js`).
Either box writes them into the machine's first-boot file, and the join
script runs `fleetwright grant` with each before it starts anything
(`install/fleetwright-vm-join`). Only a yes or a no is ever applied; a pool
whose phone never chose leaves its machines the image's answers.

**A machine already running keeps what it has.** Nothing running is asked
to change a rule, for the reason in `src/core/grants.js`: a service that
could write its own sudoers rule would hold the privilege already. On a
machine that is up, `sudo fleetwright grant upgrades on`, or `reboot on`, is
still the way. Make it again replaces the pool's own machine with one born
with the new answers, which asks to join and is let in again.
A machine image built before this keeps a join script that does not read
them; rebuild it to have them applied.

**A machine that joined with updates on before the fix wrote the rule and not
its units.** `fleetwright grant` runs the installer's grant mode, which stops
above most of the file, and the upgrade units were laid by a function defined
below it: the call failed, the rule went in anyway, and Apply system upgrade
answered *Unit fleetwright-upgrade.service not found*. The units are laid
from the grant mode itself now, and the rule only once they are there.

Such a machine cannot put itself right from the app: updating Fleetwright
from the app starts another of the units it was never given, and nothing the
app runs has root to lay them. The pool's own machine has no login either.
So it is made again, from the cluster's page, once a build with the fix is
in its suite: a machine made again takes the newest build of its suite
before it joins (UPGRADE_RUNCMD, `src/fleet/host/vm-image.js`), and it is
that build's join script that turns the grant on. On a box somebody can log
in to, `sudo bash /opt/fleetwright/current/install/install.sh --repair` lays
the units for the grant it has, and so does the repair the next package
update runs.

### Built from main

> Or should we build a path for the images to use main/rolling?

**What a pool's machine images are built from is chosen on its policy**, under
the images: *Released versions* or *Every merge to main*. It is the apt suite
the image installs Fleetwright from, `stable` or `rolling`
(`docs/packaging.md`, "A rolling suite for machine images"), and only a box
whose setup says `image-channel` in `can` offers it. The choice starts from
what the pool's image was built from, so Apply changes nothing nobody chose.

**It decides what the machines update along, not only what they start with.**
The image writes the suite into its apt line, and every machine cloned from it
keeps that line. A machine made from a rolling image takes each build of main
in turn, if it may update itself (Machines made here), and says `rolling` in
`/channel` and in its health, read from that line (`aptSuite`,
`src/core/channel.js`). Pinned either way: apt is its only updater.

**Chosen per build.** An image built or rebuilt by that Apply uses it
(`imageChannel` in the policy, `ensureImage`), and the template is tagged
`fleetwright-channel:<suite>`, which is how the policy screen knows to say
"It was built from main." beside one. An image that is there keeps what it
was built from until it is rebuilt. A rebuild from a phone that predates the
choice keeps the suite the image had.

**Changing it marks the images there to rebuild.** Asked for: "the build from
setting isn't saving". It was saved, but only a build reads it, so Apply kept
the image as it was and the screen opened again on what the image had been
built from. Now, where the machine rebuilds images (`image-manage`), choosing
the other suite sets each image there that was built from the first one to
Rebuild, and the line under the choice says "Apply rebuilds the image that is
there to match." Choosing the first suite again puts them back to Keep. An
image the person set to Remove, or to Rebuild themselves, is left as they set
it. The same on both phones (`setImageChannel`, `withImageChannel`).

**A rolling image is still a snapshot.** It is main at the moment it was
built. A machine made from it then updates on its own; the image itself does
not, so rebuild it to start new machines from a newer main. The pool's own
machine is the exception: it takes the newest build of its suite before it
joins ("A machine of its own"), so Make it again is enough for that one, and
"It was built from main." under the image says what the image is, not what
the machine made from it today runs.

**For a test pool, not the default.** Every merge reaches a rolling machine
before anybody released it. Released versions is what a new image is built
from unless somebody chooses otherwise.

### A user per box

> One compromised box can export another box's disk, Claude login included.

**Every box approved for a pool used to sign in to Xen Orchestra as the one
limited user setup made**, and `vm.create` gives that user `admin` on every
machine any of them makes, so a box could reach the machines the others made
([`security.md`](./security.md), G14; measured under "What Xen Orchestra lets
whom do" below). Now each box gets a user of its own, from the policy screen,
and nothing else changes for the person: Apply does it.

**Apply names the boxes.** Above Apply, where the machine says `box-users` in
`can`, both phones say so in one sentence, and on Apply the phone reads its
vault and the fleet's machines and names each machine that is approved for
this pool: enrolled and not revoked, a name the host can put in a user name,
and a grant under that name covering the whole vault, the shared item or its
own (`boxes` in the policy). The pool's own machine is one of them, since it
is approved for the shared item under its own name. A phone that cannot read
the vault or the host list names nobody, because cannot tell is not "no
machines" (C-5), and the shared user is left as it is. The job then mints
`fleetwright-box-<host id>` for each, a subject of the fleet's set with
permission `none`, signs in as it for a token with the same life as the
shared one, and seals the tokens back to the phone on `boxHandoff`, under the
hand-off binding and a field of their own (`xo-box-users.js`). The phone
files each as `hypervisor:<address>+<box>`, a copy of the pool's record with
that box's user and token, which the vault hands to that box alone
([`vault.md`](./vault.md)).

**A box with its own token uses it.** It makes machines signed in as its own
user, tags each `fleetwright-box:<box>`, and sweeps and works the machines
tagged for it; the shared token sweeps and works the machines with no box,
which are the ones it made (`operates`, `xo-pools.js`). Asked to stop or
resize a machine another box made, a box says it is not here and the
coordinator asks the next. The fleet's machine list is each box's view
joined, and a box holding both tokens for a pool reports the pool once.

**A box that is no longer named does not strand its machines.** Its session
machines are handed to the first named box, or removed where the sweep would
have removed them, by the sweep's own rule (`machine-verdict.js`: stopped past
its end, or running well past it, is done; a machine just made, or stopped
before its end, is not, and is handed on). The successor is given each
machine, then the tag says so, then the gone user's access comes off, and
only then is that user deleted. A machine in the middle of a resize keeps the
user that has it, and the user stays until the machine is not.

**The next Apply withdraws the shared user from the boxes.** Once every named
box has its own item in the vault, which the phone can see, it sends
`retireShared` with the list; the two go together, and the machine refuses
one without the other. Session machines still on the shared user are handed
to the first named box, its access taken off each, and the phone forgets
`hypervisor:<address>` from the vault, so the next vault pass stops handing
that token to boxes. A resize on one of those machines holds the withdrawal
for that job; the next Apply tries again. The shared user and its tokens are
not deleted: the phone still signs in as it to look at the pool, and that
page then lists the machines that user can still reach
([`manage.md`](./manage.md)).

**Nothing moves at once.** A machine from before the question reads a choice
without `boxes` and leaves the shared user; a phone from before it sends
none and leaves `boxHandoff` where it lies. Two Applies are the cutover, and
a machine approved between them holds the withdrawal until it has its token.
Run here against the stand-in Xen Orchestra (`test/xo-setup.test.js`,
`test/xo-box-users.test.js`, `test/vault.test.js`); not yet against a real
one, and neither app on a device.

### What a machine did on the network

**Its page has a section, On the network**, on both phones. It shows the last
half hour of what the machine sent and received, drawn as two lines on one
scale: received solid, sent dashed, so they do not depend on colour alone.
Beside the chart are the rate now and the total over that half hour.

**The counts are the hypervisor's, not the machine's.** On every look at a
pool, the box asks Xen Orchestra for `vm.stats` on each running machine it
made. That is the pool's own count at the machine's network interfaces. The
box adds the interfaces together and reports the last 30 one-minute samples
as `net`: bytes a second in and out, oldest first. A session is root inside
its machine and could make anything it reports itself say anything, but it
cannot reach these counters. The coordinator passes on at most 60 points and
drops a series that is uneven or has no end.

**A sample nobody counted is a gap, never a zero.** It breaks the line, and
the total says how many minutes were not counted. When the page has no
report, it says why in the machine's own terms:

- a stopped machine has nothing to count;
- for a running one, the pool has not said;
- with no state at all, it cannot tell.

**It is how much, not where.** A destination, a DNS name, or an alert from the
edge router's intrusion detection would need the fleet to read the edge
router, which it cannot. Those are not here; "Seeing what crossed a lab",
under Labs, is the design for reading them.

## The credential, which is the whole design again

A Xen Orchestra user that can create and delete VMs is root on the pool in
every way that matters. `docs/wanted.md` already says where it may not live:
the coordinator is the party this system treats as compromised, so a token
there is every VM behind it.

**The fleet keeps it in your vault, and the boxes you approved hold it in
memory.** The vault is the minting Worker's (docs/vault.md): sealed at rest
under its own key, changed only by you from your phone, and handed only to a
box whose key you approved, which checked the fingerprint. The coordinator
relays it sealed and cannot read it. A box holds it in its sidecar process
and writes it nowhere, and stops being given it on the next pass after you
remove the box or forget the pool. So no single machine is the only thing
that can reach the pool, and none keeps the key on disk.

**And what the token may do is bounded in Xen Orchestra, not here.** The
fleetwright user gets a **resource set**: the templates it may create from,
the storage and networks it may use, and limits on vCPUs, memory and disk.
A compromised box is then a quota's worth of VMs from the images in that
set, and nothing on the pool that predates it. This is the bound to write
down for the operator, because it is the one that holds when everything on
our side has failed. It is a little wider than that, measured below: the
token can also copy its own machines to templates outside the quota, and it
can read everything on the Xen Orchestra.

### What Xen Orchestra lets whom do

Measured, not read off its documentation: xo-server **5.211.0**
(`docker.io/ronivay/xen-orchestra:latest`, image `a7c2f28e636b`), its
JSON-RPC called as the admin, as a user made the way `xo-setup.js` makes the
fleet's (`user.create` with permission `none`, the subject of a resource set,
signed in with the token it minted), and as a plain user with permission
`none` and an `admin` ACL on one VM an admin made in no set. No XCP-ng was
attached; a stand-in XAPI gave Xen Orchestra a pool, templates, VMs and a
snapshot to check permissions on, and logged which calls Xen Orchestra let
through to it. So the table is Xen Orchestra's own checks, exactly; what XAPI
then does with a copy (which fields it carries over) is not measured here.

| Method | Fleet's user | Plain user | Governed by (xo-server `src/`) |
|---|---|---|---|
| `resourceSet.create`, `.set`, `.delete`, `.addObject`, `.removeObject`, `.addSubject`, `.removeSubject`, `.addLimit` | refused: `not enough permissions`, `{"permission":"admin"}` | refused, the same | `api/resource-set.mjs`: `create.permission = 'admin'` and the same on each |
| `resourceSet.getAll` | its own set only | `[]` | `xo-mixins/resource-sets.mjs`, `getAllResourceSets`: filtered to sets the user is a subject of unless `permission === 'admin'` |
| `resourceSet.get` by id | **any set**, `fleetwright-made` included | **any set** | `api/resource-set.mjs`: `get` has no `permission` and no `resolve`, so only a sign-in |
| `xo.getAllObjects` | **every object**: the pool, hosts, storage, every network, template, VM and snapshot, with all their fields | **every object** | `api/xo.mjs`: no `permission`; `xo.mjs`, `getObjects`, filters by nothing but the caller's filter |
| `xo.getAllObjects`, a VM's `xenStoreData` | **verbatim**: values an admin set with `vm.set` on a VM made in no set came back as set | **verbatim** | the same; `vm.set`'s `xenStoreData` is filed under `vm-data/` (`api/vm.mjs`, `autoPrefix`), and a key given as `null` is deleted (measured) |
| `user.getAll` (every user, with its `preferences`) | refused: `not enough permissions`, `{"permission":"admin"}` | refused, the same | `api/user.mjs`: `getAll.permission = 'admin'` |
| `session.getUser` | its own user only | its own user only | `api/session.mjs`: the signed-in user's id |
| `user.set { preferences }` on another user | refused: `a user can only change its own properties` | refused, the same | `api/user.mjs`, `set`: `id !== this.apiContext.user.id` for a caller who is not an admin |
| REST `/rest/v0/users`, `/rest/v0/users/<id>` | `[]`; 403 `not enough privileges` | `[]`; 403 | the REST API's own privilege check; an admin gets every user with its `preferences` |
| `disk.exportContent` of a cloud-init drive on a machine in its set | **allowed** with the `admin` ACL `vm.create` in the set gives: `$getFrom` returned; refused without it, `{"permission":"view"}` | refused, `view` | `api/disk.mjs`: `exportContent.resolve = { vdi: ['id', ['VDI', 'VDI-snapshot'], 'view'] }`, and a VDI's ACL follows its VM's. The stand-in XAPI served no export, so only Xen Orchestra's check is measured |
| `tag.add` | on the VM it made (it holds an `admin` ACL there, as `vm.create` in a set gives) and that VM's snapshot; refused on every template, network, storage, host and other VM: `{"permission":"administrate","object":{"id":…}}` | on the VM it was given, and that VM's snapshots and clones; refused elsewhere, the same | `api/tag.mjs`: `add.resolve = { object: ['id', null, 'administrate'] }`; `xo-acl-resolver`: a VM-template is `or(checkSelf, checkMember('$pool'))` |
| `customField.add` on a template | refused, `administrate` | refused | `api/custom-field.mjs`: `resolve object: ['id', null, 'administrate']`, and it writes only under `XenCenter.CustomFields.` |
| `vm.set { name_label }` | on its own VM; refused on templates | on the VM it was given; refused on templates | `api/vm.mjs`: `set.resolve VM: ['id', ['VM', 'VM-snapshot', 'VM-template'], 'administrate']` |
| `vm.set { resourceSet: null }` | refused: `not enough permissions` | refused | `api/vm.mjs`, `set`: `if (this.apiContext.permission !== 'admin') throw unauthorized()` |
| `vm.convertToTemplate` | refused: `administrate` on the **pool** | refused, the same | `api/vm.mjs`: `await this.checkPermissions([[vm.$pool, 'administrate']])` |
| `vm.snapshot` | allowed while the set has room; refused `not enough resources in resource set` when it has not | allowed (the VM had no disks; with disks it also needs `operate` on their storage) | `api/vm.mjs`: `resolve vm: ['id', 'VM', 'operate']`; a subject of the VM's set skips the storage check ("Workaround: allow Resource Set members to snapshot"); limits allocated |
| `vm.copyToTemplate` on a snapshot it has | **allowed**, and still allowed with the set's limits exhausted | **allowed**: a template named and tagged as the plain user chose, in no set | `api/vm.mjs`: `copyToTemplate.resolve = { vm: ['id', ['VM-snapshot'], 'administrate'] }`, no pool check, no storage check, no limit allocated, no ACL given on the copy |
| `vm.delete` on that template | refused, `administrate` | refused | the copy has no ACL for its maker |
| `vm.clone` of a template (an image, the built-in one) | refused, `administrate` on the template | refused | `api/vm.mjs`: `clone.resolve vm: [… 'administrate']` |
| `vm.clone` of a VM it holds | allowed within limits | **allowed**: a VM in no set (no disks; with disks, `operate` on their storage) | `api/vm.mjs`, `clone`: `checkPermissionOnSrs`, then an `admin` ACL on the clone |
| `vm.copy` | refused: `operate` on the storage | refused | `api/vm.mjs`: `copy.resolve sr: ['sr', 'SR', 'operate']` |
| `vm.create` with no resource set | refused: `administrate` on the pool | refused | `api/vm.mjs`, `create`: `if (resourceSet === undefined) await this.checkPermissions([[template.$pool, 'administrate']])` |
| `vm.create` in the set from a template not in it | refused: `not enough permissions` | refused (not a subject) | `xo-mixins/resource-sets.mjs`, `checkResourceSetConstraints`: every template, storage and network must be in the set |
| `vm.import` | refused: `administrate` on the storage | refused | `api/vm.mjs`: `import_.resolve sr: ['sr', 'SR', 'administrate']` |
| `network.create` | refused: `administrate` on the pool | refused | `api/network.mjs`: `create.resolve = { pool: ['pool', 'pool', 'administrate'] }` |
| `acl.add` | refused: `{"permission":"admin"}` | refused | `api/acl.mjs`: `add.permission = 'admin'` |
| `user.set { permission: 'admin' }` on itself | refused: `this property can only be changed by an administrator` | refused | `api/user.mjs`, `set`: `[...noEditFields, 'permission'].some(…)` for a caller who is not an admin |

What the code rests on, held to it:

- **Only an admin writes a resource set**, so the lists in `xo-made.js` are
  the admin's. Holds. Either list can be read by anybody signed in who has its
  id, which costs nothing: they hold ids, and every id is in
  `xo.getAllObjects` anyway.
- **A tag is anybody's who holds `administrate` on the object**, and that is
  the fleet's own user on every machine it makes, and anybody an admin gives
  one VM. Nobody below an admin can tag a template, network, storage or host
  directly. But a template with any name and any tags can be made by
  anybody holding a VM: snapshot it, tag the snapshot, `vm.copyToTemplate`.
  So nothing takes a tag alone: the policy job's kept disks, bases and
  images are found by the lists (`keptBaseOn`, `baseOf`, `isFleetImage`),
  the pool's own machine by the list (`isHolder`), and XCP-ng's built-in
  template by `isDefaultTemplate`, which reads `is_default_template` or
  `other_config.default_template`, neither of which any method below an
  admin writes. A planted "Other install media" and a planted
  `fleetwright-base` were both measured to be made, and neither is taken.
- **Made in no set means made by an admin** was too strong. A plain user given
  one VM in no set cloned it, and copied a snapshot of it to a template, both
  in no set. The fleet's own user cannot: its machines are in the set and it
  cannot take one out. Every reader of `outsideSets` already pairs it with a
  list, so this changed nothing but the comment.
- **The limited user sees what the fleet may use** was false: it sees every
  object on the Xen Orchestra. A box reported every template tagged
  `fleetwright-image`, every network, and every VM tagged as a session's
  machine and named like one; a plain user's VM so renamed and tagged
  appeared as a person's machine and was swept (Xen Orchestra refused the
  delete). The box now reports, sweeps and works only what is in the fleet's
  set, as the token reads it with `resourceSet.getAll`
  (`src/fleet/host/xo-pools.js`, `fleetSetOf`), which only an admin can
  change and only a subject of the set can make a VM in.
- **The quota bounds the token** holds for VMs and not for templates: the
  fleet's user can snapshot a machine it made and copy the snapshot to a
  template, a full copy on the same storage that no limit counts, and cannot
  then delete the copy. An admin removes those in Xen Orchestra.
- **Only an admin reads what is on the edge routers** was false, and it was
  where the pair's CARP password and the routers' key were kept: in each
  router's `xenStoreData`, which both the fleet's user and the plain user read
  back verbatim (dummy values). They are kept now in the preferences of a user
  made for them, `fleetwright-edge-keys`, which only an admin reads
  (`user.getAll`, above), and the routers carry a hash of the password and
  the certificate's pin. The next policy job clears the old fields and builds
  the routers again with new ones (`docs/security.md`, G14). The repo's own
  `keepFor`, `keptFor` and `clearExposed` were run against this Xen
  Orchestra: afterwards neither principal's `xo.getAllObjects` held any of
  seven secret values, only the two marks.
- **A machine's cloud-init drive** is readable by every box holding the
  fleet's token until Xen Orchestra destroys it after boot: each passes Xen
  Orchestra's check to export it, since the fleet's user is given `admin` on
  every machine any box makes in the set. So it no longer carries the Claude
  login, which the machine asks for once it has enrolled, and the ticket it
  does carry lives fifteen minutes and is refused, said and undone if it is
  spent twice (`docs/security.md`, G14). **The machine's own disk is under
  the same check**, for its whole life: `xo-acl-resolver` grants a VDI to
  anybody with the permission on a VM it is attached to, and `VDI-snapshot`
  follows the disk it is a snapshot of, so every such box passes Xen
  Orchestra's check to export the disk the hub keeps the login on (measured:
  `$getFrom` for the disk of a machine made with the token; the stand-in XAPI
  serves no export, so whether XAPI serves one of a running machine's disk is
  not). Every such box is one the pool's owner approved, and already holds
  a token that can delete the machine.
- **A user per box would keep each box to its own machines.** Measured with
  two users made as the fleet's is, both subjects of the one set: `vm.create`
  gave the `admin` ACL to its caller alone; the other was refused
  `disk.exportContent` on the machine's disk (`{"permission":"view"}`),
  `vm.export`, `vm.clone` and `vm.copy` (`administrate`), `vm.snapshot` and
  `vm.start` (`operate`), and `vm.set`, `tag.add` and `vm.delete`
  (`administrate`); the maker was given each. `vm.create` with `share: true`
  gives every subject the ACL, which is today's behaviour by another route.
  **Built, from the policy screen.** A choice that names the boxes approved
  for the pool (`boxes`; a machine says `box-users` in `can`) has the job
  mint `fleetwright-box-<host id>` for each, a subject of the fleet's set
  with permission `none`, and seal each box's token back on `boxHandoff`
  (`xo-box-users.js`). The phone files each as `hypervisor:<address>+<box>`,
  which the vault hands to that box alone (`minter/vault.js`,
  `hypervisorItemForGrant`: a full grant gets it only under that box's label,
  and a grant for the shared item gets its own box's too, which is how the
  pool's own machine gets its user). A box holding its own token makes
  machines with it, tags each `fleetwright-box:<box>`, and sweeps and works
  the machines tagged for it; the shared token sweeps and works the ones with
  no box, which are the ones it made (`xo-pools.js`, `operates`). Asked to
  stop or resize a machine another box made, a box says it is not here and
  the coordinator asks the next. A box left off the list has its session
  machines handed to the first named box, or removed where the sweep would
  have removed them (`machine-verdict.js`: stopped past its end, or running
  well past it; a machine just made, or stopped before its end, is not done
  and is handed on), and its user is deleted only after; a machine in the
  middle of a resize keeps that user, and the user stays. The next apply,
  once every named box has its token (the phone reads its own vault for
  this), sends `retireShared`: session machines still on the shared user are
  handed to the first named box, its access taken off each, and the phone
  forgets `hypervisor:<address>` from the vault, so the next vault pass stops
  handing that token to boxes. A resize on one of those machines holds the
  withdrawal for that job. The shared user and its tokens are not deleted:
  the phone still signs in as it to look at the pool, and after the
  hand-over that page lists the machines that user can still reach, which
  are the ones with no box tag; the others are on the fleet's own machine
  list, reported by the box whose user sees them. A phone that cannot read
  the vault or the host list names nobody, since cannot tell is not "no
  machines" (C-5), and the shared user is left as it is. A machine's own
  disk still passes Xen Orchestra's export check for the box that made it,
  which is the box that holds its login anyway (`docs/security.md`, G14).

## A lasting machine

A machine made on your own Proxmox VE cluster or Xen Orchestra pool **that
joins the fleet as an ordinary machine and stays until you remove it**, with
nested virtualization on, so it can run microVMs. Asked for so that a phone
can add a machine to the fleet without anybody at a console, on hardware the
person already has. Protocol 32, the verb `lasting`.

**From the phone.** Machines › Hypervisors › the cluster or pool: a section,
*Lasting machines*, lists the ones made there, each with its state and size,
where its network is, and whether it joined. *Make a lasting machine* is
drawn only when a machine managing the hypervisor speaks 32, reached it on
its last look, and has an image whose machines can nest; anywhere else one
line says why in its place (`lastingWhy`: `outdated`, `unreachable`,
`no_image`, `nested_off`, `nested_unknown`, `no_hvm`), with the one way
forward where there is one: on Proxmox VE, the commands that turn nested
virtualization on at a node, or Set it up again, which measures it again.
The page that makes one asks for a name (lowercase letters, digits and
dashes, up to 31, not starting `holder-`, `vm-` or `gha-`, the prefixes the
fleet names its own machines with), the image, 2 to 8 CPUs, 4 to 32 GB of
memory, a disk larger than the image's where the token may grow one, and a
network; it says the machine stays until it is removed and uses the
hypervisor's CPU, memory and disk the whole time.

**Signed, for one machine.** The request is signed on the phone for the one
machine the fleet named to make it (`lastingBy`: the hypervisor's own
machine first, then any other that holds its token, speaks 32 and reached
it), and is never carried by a delegation or offered to an MCP client
(`docs/signed-intents.md`, "Signed only: a lasting machine"). Only the
person whose hypervisor it is may ask: the box acts only with the token of
a cluster or pool the signer owns, and a fleet admin who removes a lasting
machine from Machines takes it out of the fleet and leaves its VM.

**What the coordinator checks**, before anything is sent: the image is one
the machine reported on that hypervisor and reported able to nest; the
network is one it reported; the disk is no smaller than the image's, and
larger only where the token may resize; and no machine in the fleet has, or
had, that name. Then it mints a **join token** for that name, one hour and
one use, marked with where the machine is being made (`madeOn`), and sends
it with the request as a parameter the fleet adds and the phone never signs
(`setBy: fleet`). A refusal from the box cancels the token.

**What the box makes.**

- **Proxmox VE**: a full clone (so the image can be built again while it
  lives) named `fw-pve-<name>`, in the `fleetwright` pool, tagged
  `fleetwright-lasting`, with the node's own CPU type (`cpu: host`), start at
  boot on, the cores and memory asked for, and the disk grown when asked
  (`VM.Config.Disk`). The join goes in `smbios1`'s serial, which the machine
  reads at first boot. Behind the edge router when the cluster has one,
  else behind the `fleetwright-fence` group with the cluster's firewall on,
  else on the network chosen; with the firewall off and nothing chosen,
  nothing is made. Its notes carry the mark with no `until`.
- **Xen Orchestra**: `vm.create` without booting it, then nested
  virtualization set (`nestedVirt`, or `expNestedHvm` on an older Xen
  Orchestra) and **read back**, then start on host boot and start. In the
  fleet's resource set where the pool has one, so the set counts it.
  Experimental on XCP-ng: nested virtualization may not work there, and it
  stops a machine moving live.
- **Half made is unmade**: a clone that cannot be set up or started is
  stopped and deleted with its disks, so no token is left on a VM nothing
  will sweep.

**How it joins.** The vendor snippet every image boots with sees
`"lasting":1` in its join file, takes the newest build of its suite from apt
unless the cluster said upgrades are not allowed, and asks the join script
whether it knows how (`fleetwright-vm-join --can lasting`). An image older
than this says so on its console (*this image's Fleetwright is too old to
join as a lasting machine; rebuild the image*) and never joins; it does not
power off. The join script wipes the cloud-init drive where it can be
written and says which it was ("How a clone joins"),
names the machine, loads KVM if `/dev/kvm` is missing, and runs **root's own
copy of the installer** (`/usr/local/lib/fleetwright-sidecar/current`, not
`/opt/fleetwright/current`, which the service user can rewrite) as
`fleetwright join --token` does: the wizard with nothing asked. That puts
podman and the sandbox image in place, turns the sandbox on, and adds the
service user to `kvm`. The token admits it under its name, and it appears
under Machines for its owner to approve like any machine that joined with a
token. No shutdown is scheduled.

**What its first boot says last** is one of three lines, by what the fleet
answered, and it says *joined* after nothing else: *joined … as* its name,
*a lasting machine*, once the coordinator has named it; *… has not answered,
so* it *has not joined yet*, when nothing did, and then it stays installed
and its sidecar keeps asking with the token for the hour the fleet takes it;
or *… refused the join token, so* it *did not join*, and the first boot ends
as failed.

**That first boot is run for real** on every change to it, with no
hypervisor (`scripts/lasting-smoke.mjs`, the `lasting` job in `worker.yml`;
`docs/ci.md`): the coordinator in workerd, a token minted by its own
`lasting` verb, and a Debian 13 under systemd made the way an image is, from
before lasting machines, which takes the newer build from apt, runs the real
join script and the real installer with nobody there, and is then asked what
its owner would ask of one on hardware. What a hypervisor is still needed
for is said there: the clone, the join reaching the guest, cloud-init, nested
virtualization passed through, and the fence.

**On Proxmox VE the token stays in `smbios1`** where the guest can read it,
so the box clears it on its first look after the hour the token lived.
Spent once it is gone; presented again while the spend is remembered, it is
refused and the host it admitted is taken out of the fleet
(`docs/security.md`, SEC-CRED-5).

**On Xen Orchestra it stays in cloud-init's own copy** of what the machine
booted from, under `/var/lib/cloud`, readable by root on the machine and by
whoever can read its disk, for as long as the machine lasts ("How a clone
joins"). Spent, and after the hour an unknown token like any other.

**Whether it joined** is the hypervisor row's `joined` for each machine:
`yes`, `no` (the phone says *Joining* within the hour, and *Didn't join*
after it), or `revoked` (*Not in the fleet*: it was removed from Machines
and its VM is still there).

**Deleting it.** The same section, or the machine's own page, offers
*Delete* where a machine can be asked: the box stops it, deletes it with
its disks, and only then does the coordinator take the host out of the
fleet and cancel any token left for it. Remove on the machine's page takes
it out of the fleet and leaves its VM, and says so.

**Whether it can run microVMs** is measured by every Linux machine from
inside, not taken from the hypervisor's word: `KVM_GET_API_VERSION` and
`KVM_CREATE_VM` on `/dev/kvm` as the service user, every ten minutes at most
(`src/core/kvm.js`), sent as `platform.kvm` and `kvmWhy` (`no_cpu`,
`no_module`, `no_access`, `no_vm`, `platform`). A machine's page shows
*MicroVMs: Can run them*, *Can't run them* with why, or *Not checked yet*.

**What it costs.** It never ends by itself, and a Proxmox VE pool has no
quota, which is why only the hypervisor's owner, signed on their own phone,
can make one. With `cpu: host` it moves live only to a node with the same
CPU, and with nested virtualization on Xen it does not move live at all; it
has to be shut down for maintenance on its node, and comes back at boot.

## What `provision` may express

```
provision { platform: "vm", template: <Xen Orchestra template id>, minutes?: 5..350, network?: <Xen Orchestra network id>, group?: <Xen Orchestra network id> }
provision { platform: "lab", template: <Xen Orchestra template id>, network: <a lab's network id>, minutes?: 5..350 }
vmctl     { name: vm-<12 hex>, action: reboot|extend|resize|stop, minutes?: 5..350, cpus?: 1..64, memory?: 1..512 GiB }
lasting   { op: make, name: <fleet name>, template: <image id>, cpus?: 1..16, memory?: 2..64 GiB, disk?: 16..2048 GiB, network?: <network id>, token: <set by the fleet> }
lasting   { op: remove, name: <fleet name> }
```

`lasting` is a verb of its own, `since: 32`, taken only signed and never
under a delegation ("A lasting machine", above). Its `token` is the fleet's
to add and is outside what the phone signs; the box checks the image, the
network and the size against its own report, as for `provision`.

`template` is new on an existing verb, so it is `since: 8`, `network`
and `vmctl` are `since: 9`, and `group` is `since: 10`, and only a box
that reports a pool (and so speaks 8) is ever asked; the coordinator refuses
rather than let it be dropped. **`lab` is a new value, not a new version**:
a box from before labs validates the enum and refuses it by name, the way
`xosetup`'s `policy` phase was added, and only a box that reported a lab is
asked. The lab rides in `network`, which the box checks is a lab it saw on
that pool and saw empty. **The id must be an image the box itself saw
on your pool**, tagged `fleetwright-image` and in the fleet's resource set:
the box checks its own report, not the coordinator's word, and so must a
network: one the box saw in the set on that pool, the networks the fleet may
use. Xen Orchestra checks both again when the VM is made.
No disk, address or cloud-init crosses the protocol. A compromised coordinator
can ask for one of your images for a few hours, attributed to you, on a
network the policy allows; it cannot ask for a VM on a network the policy
does not name, or one built from an image of its choosing. With `vmctl` it can
restart, resize within the resource set, extend to 350 minutes or end a
machine of yours, which is what you could do yourself; it cannot reach a
machine the box did not make for you. A task rides along the way it does
on a held runner start (protocol 7).

## How a clone joins

See "Machines from your pool", steps 4 to 7. What a leaked ticket costs is
more than a runner's, because there is no GitHub token beside it: somebody
holding it before the machine spends it could enrol a machine of their own as
your temporary host and be started the session you asked for with it. It is
single use, fifteen minutes at most (as long as the fleet waits for a machine
kept ready to join), travels on the machine's cloud-init drive, which the
machine wipes as its first act and Xen Orchestra destroys after boot, and the
machine spends it after that wipe, as it boots; what cloud-init keeps of it
is below. **Spent twice is said**:
the spending is remembered until the ticket would have expired, and the whole
ticket presented again is refused (`ticket_reused`), recorded as
`vm.ticket-reused` for you and the fleet's admins, and the host it let in is
taken out of the fleet with what it was running, because nothing can tell the
machine from a copy of its drive. The same machine presenting it again with
the same key, after an answer lost on the way back, is answered as before.
Your Claude login is never on the drive: it is asked for after enrolment.

**What the wipe is, and what it says.** The join script writes zeros over the
drive and says *wiped the cloud-init drive* only when that write took. Xen
Orchestra's drive is a disk, and it takes. A drive it cannot write is said as
that on the machine's console, with why (*is read-only, so it was not wiped*,
or *could not wipe … the write failed*) and with what a search of the drive
found, never what is supposed to be on it: *with the ticket still on it* (or
*the join token*, or *the pin*), *where root here and whoever can read this
machine's disks on the hypervisor can read it until the drive is taken off the
machine*; or *a search of it did not find the join this machine was given*.
It used to say *wiped* whatever the write answered. The machine joins either
way: what was ever relied on is that a ticket, a join token and a pin are
each single use and short lived, and that a second spend is refused, said and
undone. **On Proxmox VE the read-only line is the ordinary one.** The
cloud-init drive there is a CD-ROM. A session's machine and a lasting one are
handed their join in `smbios1`, so the search finds none; a cluster's own
machine is handed its pin in a snippet, which is on the drive until the
setup removes the snippet, two hours later, and the drive at the machine's
next restart (`docs/proxmox.md`). Run against loop devices, read-only and
not, and not yet on a cluster's own CD-ROM or a pool's own drive.

**cloud-init keeps its own copy, which no wipe reaches.** It stores the
user-data a machine booted from on the machine's own disk, under
`/var/lib/cloud/instances/<id>/` (`user-data.txt`, `user-data.txt.i`,
`cloud-config.txt`, and `obj.pkl`, its cache of where the data came from),
and writes what it made of it under `/run/cloud-init/`
(`combined-cloud-config.json`): all for root alone. That is read from
cloud-init's own source and its `var-lib-cloud.txt` (26.2), and not measured
on a machine. On Xen Orchestra the join file is written from that user-data,
so the ticket, a lasting machine's join token, or the pin and the secret of a
pool's own machine, stays in those files once spent, for as long as the
machine has its disk. Nothing removes it, and removing it is not a small
thing: `obj.pkl` is what cloud-init restores from at the next boot, by when
Xen Orchestra has destroyed the drive it would otherwise look for. Who can
read it is root on that machine and whoever can read its disk on the
hypervisor, which is the reach each always had. What it is worth to them is
the second spend above, for as long as the spending is remembered, which is
until the ticket or the token would have expired, and nothing after; a
pool's own machine's name is not waited on once it has joined. On Proxmox VE
the user-data is Proxmox's own (the account, your SSH keys) beside the
snippet every clone boots with, and holds no join; a cluster's own machine's
does.
A runner's ticket cannot be spent at `/api/enroll/vm`, and a VM's cannot be
spent at `/api/enroll/actions`.

## Ending

See "Machines from your pool", step 8. **The clock is on the VM**, in its
`fleetwright-until` tag, which any box holding the pool reads, so a box that
was down cannot leave a machine running past its end for long: the next one
to look sweeps it. The power-off the machine scheduled for itself is the
backstop when none does.

## Inside the VM

**The VM is the sandbox.** The session runs without a container: it gets the
VM's own kernel, interfaces and `/dev`, which is what packet capture, routing
and kernel work need. The machine exists for one job and is destroyed after
it. That makes the uplink the decision that matters most, which is the next
section.

## Labs

> VMs from your own hypervisor ... a private network per lab with an OPNsense
> VM in front of the session VM, so every packet crosses a router the session
> can inspect. The VM is the sandbox: no container, real kernel and
> interfaces.

That was the design, and it is not what was built. Asked instead: *"why
per-lab OPNsense when we can do one with proper routing and rules"*. The edge
router already exists, already stands between every machine and everything
private, and is already configured unattended from the source. A router per
lab would cost each lab a second VM (4 GiB, and minutes of FreeBSD booting
before the session's machine had a network at all), a template of its own,
and a bootstrap API key that some machine on the lab's network has to be
trusted with. One router with an interface per lab gives the same isolation
for nothing.

**A lab is a network of its own on the edge router, with one machine on it.**

- **The networks are the policy's.** Under Labs, a person asks for up to four,
  each **open** or **closed**. The policy job makes them with the admin
  sign-in (`fleetwright-lab-1` on, private networks with no interface off the
  pool, like group networks), tags each with its kind
  (`fleetwright-lab:open` or `:closed`) and puts them in the resource set. The
  fleet's limited user cannot make or tag a network, which is the reason the
  box does not make one per session. Four because Xen gives an HVM guest
  seven interfaces, and the edge has two of its own.
- **Each is an interface on the edge** (`xn2` for the first), with the edge at
  `10.250.<n>.1/24` and its DHCP handing out `.100` to `.250`. The rules are
  written into the edge's configuration with the uplink's, so nothing in the
  fleet can change them, and changing the labs rebuilds the edge the way
  blocking mode does: a new one built beside it while it runs, the old one
  stopped only then and removed once the new one has run for two minutes,
  and how it filters kept as it was. Machines behind it keep their way out
  while the new one is built, and have none while it starts; the phone says
  that before Apply. A rebuild for any other reason keeps the labs the edge
  has, read back from its tag and its interfaces, so a block toggle or a key
  rebuild takes no lab off it.
- **What every lab gets**, the same three rules as the uplink: names only
  from the edge, never another resolver, so the threat blocklists apply; and nothing
  private, so not the uplink and its machines, not your LAN, not the pool's
  API, not another lab. Suricata watches each lab's interface as it watches
  the uplink, and drops as it does when the edge blocks.
- **An open lab** then reaches the internet, out through the edge's NAT like
  any machine behind it.
- **A closed lab** reaches the fleet and Claude and nothing else: HTTPS to
  the coordinator's host and to the hosts Claude cannot work without
  (`api.anthropic.com`, `platform.claude.com`, `claude.ai`, `claude.com`, the
  sandbox egress allowlist's required list in `src/core/egress.js`, reused
  rather than written again). Without them the machine could not enrol, its
  sidecar could not stay connected and the session could not run. Everything
  else it sends is blocked and logged on the edge. The hosts are an OPNsense
  host alias, which the edge resolves with its own Unbound and keeps
  resolved.
- **A closed lab resolves only the fleet's own hosts**: the same list, and
  the names under each (`api.claude.ai` under `claude.ai`), and every other
  name, of any type, is refused. Before, the edge's Unbound answered a closed
  lab any name by asking for it anywhere on the internet, so a session could
  carry data out in the names it looked up. OPNsense 26.7's Unbound cannot
  answer one network differently from another from `config.xml` (its access
  lists allow or refuse all of a network's questions, and its blocklists match
  only addresses and never the whole tree, so a TXT question would still
  leave), so a closed lab's port 53 goes, by an `rdr pass` ahead of every
  rule, to the dnsmasq the edge already runs for DHCP. That dnsmasq has no
  resolver of its own (`no_resolv`) and one domain override per name, each
  asking the edge's Unbound, which still filters the answer. The uplink and
  open labs ask Unbound as before.

**A session in a lab.** New session › Where offers *In a lab* under a
machine image whose pool has labs: *Open: reaches the internet* or *Closed:
only the fleet and Claude*, each only while one of that kind is free. The
phone takes the first free one of that kind and sends `provision { platform:
"lab", template, network: <the lab's id> }`. The coordinator holds that lab
for this machine from the ask until the box sees the machine on it, so two
asks cannot land on one network, and asks only a box that saw the lab. The
box takes only a lab it saw empty, clones the image onto that network alone
(no uplink, so nothing reaches it but the edge; no fence, since nothing else
is on it; no group) and, because another box may have done the same in the
same moment, looks again and removes its machine if it was the second. The
machine joins, and the session starts on it, exactly as on the uplink.

**What a lab costs**: no machine of its own. The session's machine is
counted against the pool's resource set like any other. **How many labs one
person may hold at once is the admin's**, set in the policy as *Labs per
person*: no limit unless one is set, and then a whole number from 1 to the
labs the pool has. The policy job keeps it as a tag on each lab network
(`fleetwright-lab-each:2`), where the box reads it with the fleet's own token
and reports it; the coordinator refuses a lab past it, saying the number. A
pool whose policy predates the setting has no tag, which is no limit and
never 0. The coordinator counts a person's labs on that Xen Orchestra: their
machines seen in a lab there and the ones asked for and not yet seen. The
hold on a lab is taken before the coordinator waits on anything, a ticket or
a box, so two asks arriving together cannot both pass the limit, and is let
go on every refusal after it; it is named for the machine once there is a
ticket and kept until a box has seen the machine on the lab.

**A lab ends when its machine does**, the way every machine from the pool
ends: at the end in its tag, which *Give it longer* moves to the same 350
minutes from when it was made as any other, or when its owner taps *End it
now* (`vmctl`). The box's sweep removes it, and a lab is free the moment no
machine of the fleet's has an interface on it, so a machine swept, ended or
removed by hand frees it alike. Nothing ends a lab when its session ends: the
first version ended the machine five minutes after its session, which the
owner took out.

**What the phones show.** The policy screen asks how many of each, four in
all, starting from what the edge has, and says what a lab is and that it
costs no extra machine. Under them, *Labs per person* is a stepper whose
lowest step is *No limit*, offered only by a machine that keeps it (`labs-each`
in `can`) and starting from what the pool has; No limit is sent as null.
New session says what the chosen kind reaches. A machine's page names its lab
and what it reaches. A pool whose labs are all taken says so instead of
offering one, and that one is free again when its machine ends.

**Booted in QEMU**, from the pinned 26.7 image patched this way with four
labs, two of them closed, and blocking on: the whole configuration was read
(the file has a whole 32 KiB block, below), each lab's interface came up at
its address, dnsmasq had a range on each, Suricata's home network was the uplink
and the four labs, and `pfctl -sr` showed, per interface and in this order,
DNS to the edge, no other resolver, nothing private, the way out (the uplink
and the open labs, diverted to Suricata), the closed labs' HTTPS to the fleet
alias, also diverted, and the closed labs' logged block of everything else.
The fleet alias was there and empty, because this sandbox has no outbound DNS
to resolve it. **Not run here:** a machine on a lab network, a real pool, and
the alias resolving.

**A closed lab's names were not booted.** They came after, and the 3 GiB image
no longer fit on this sandbox's disk. What was run: dnsmasq's configuration
rendered from the edge's `config.xml` with OPNsense 26.7's own template and
its own config reader, then run in dnsmasq 2.91 on Linux in front of a
stand-in resolver. The coordinator's host, `api.anthropic.com`,
`platform.claude.com`, `api.claude.ai` and `claude.com` were asked of the
resolver and answered; a made-up exfiltration name (as A and as TXT),
`api.anthropic.com.attacker.example`, `evilclaude.ai` and `github.com` were
REFUSED and never reached it. **Not yet seen:** the `rdr` rule in `pfctl -sn`
on a booted edge, and OPNsense's own dnsmasq build answering.

**An edge built before this change keeps answering a closed lab any name**
until it is rebuilt, because nothing rebuilds an edge whose labs did not
change. Changing its labs, or how it filters, rebuilds it with the new
rules.

**It did not fit, so the file moved.** The file the build replaces is 5,234
bytes in two 4 KiB fragments, and the first way past that was to let it fill
the 8,192 bytes those fragments already own, changing nothing but its size.
Two routers' rules (below) needed more, and the fragments cannot grow where
they are: `makefs` packed their cylinder group full. So the build gives
`config.xml` a **whole 32 KiB block** of its own, the first wholly free one
on the disk (in cylinder group 4), and marks its old fragments free, with
every count that records either changed with it: the inode's size, sectors
and first block, both groups' bitmaps, free counts and run sums, group 4's
cluster map, the per-group summaries and the superblock's totals. That is
twelve small edits and the block itself, planned by the file system's own
rules (`src/fleet/host/ufs-room.js`, run against the pinned image by
`scripts/opnsense-room.mjs`) and pinned in the code as each byte and what
must be there before it. The build checks every one, and that the block is
zeros, before writing anything, as it checks the configuration.

**Checked as fsck checks it.** `fsck_ffs -n` on a copy patched this way and
never booted was clean, with the same free counts the plan says. The patched
image booted in QEMU and read the file back whole: inode 6523, 32,768 bytes,
the SHA-256 of what was written, and came up with 46 pf rules and its three
cron jobs. The file system keeps no check-hashes (its superblock's
`fs_metackhash` is 0), so there is nothing else to agree with. The bound
that was the coordinator's name is gone: four closed labs, blocking and two
routers fit with a name as long as DNS allows, and a configuration that did
not fit would be refused before anything is downloaded.

### Watching the edge routers

Asked for: "Why is there no live info of opnsense in the app to help trouble
shoot this?", during a failure where image builds behind two routers got no
answer for names from the address DHCP named, 10.254.0.1. Which router held
that address, whether either was answering names and what DHCP handed out
were in the routers and nowhere else: they had no login and no API, on
purpose.

**What a router built by a policy job now also has**
(`src/fleet/host/edge-credentials.js`):

- **A user, `fleetwright-watch`, with no password and one API key.** OPNsense
  keeps the key as `KEY|<SHA-512-crypt of the secret>` and checks it with
  `password_verify`. Its privileges are the four status pages troubleshooting
  needs: `page-status-carp`, `page-services-unbound`, `page-system-gateways`
  and `page-services-dnsforwarder`. **OPNsense has no read-only form of any of
  them**: each covers its whole page, service control included. So the user
  also has `user-config-readonly`, which refuses every change to the
  configuration. The log pages are not granted (each can also clear its
  log); logs come by syslog instead. What the key can do is in
  `security.md`.
- **A certificate made by the job**, ECDSA P-256 for 20 years, which the web
  interface and API serve. The box that reads the router pins its SHA-256 and
  sends the key only once the handshake matches. Checked against OpenSSL with
  OPNsense's own cipher string (TLS 1.2, ECDHE-ECDSA-AES256-GCM).
- **One rule on the WAN**: HTTPS to the router's WAN address from private
  addresses. Every inside network already blocks private destinations, the
  router's own addresses among them, so nothing behind it reaches the API.
- **Syslog**, from the kernel (CARP's changes of master), Unbound, dnsmasq,
  dpinger and Suricata, to UDP 5514 on the machine that ran the job and on the
  pool's own machine: what happened before anybody looked, which the router's
  memory-backed `/var` loses on a restart. The router keeps two destinations,
  and the machine that ran the job is always the first: its address is one the
  job knows, where a holder's is what its guest agent reports (`syslogTo`).

**Where the key is kept.** In Xen Orchestra, beside the pair's CARP password,
in the preferences of a user made for them, `fleetwright-edge-keys`, which
only Xen Orchestra's admins read ("What Xen Orchestra lets whom do"). Each
router carries only its certificate's pin, so the job can tell that the key
it kept is the one the router has. A rebuild finds it there and keeps it. A
router without the job's key (one from before this, or one whose key was
lost) is **rebuilt once** to get it, one at a time for a pair. It was kept on
the routers, in their `xenStoreData`, on the word that the fleet's token
could not see them; every signed-in user reads that field, so the next
policy job clears it and builds the routers again with a new key and a new
password (`docs/security.md`, G14). Each router now also
**keeps its WAN MAC across rebuilds** (the old router's own, or one made from
the pool and which router it is), so the DHCP server on the way out hands the
new router the address the old one had.

**How a box gets it.** When a policy job ends, the key goes to the phone that
ran it, sealed under `fleetwright-xosetup-watch/v1:<job>:<address>`. The phone
puts it in its record for the pool under `edge`, beside the token, and keeps
the record in the vault again. Every box the person approved for the pool then
holds it in memory with the token, and none other. Every policy job hands it
back, so a phone that missed it once has it from the next.

**What the box reads** (`src/fleet/host/edge-watch.js`), every 30 seconds,
for each router:

- its CARP role on the uplink's shared address (master, backup, starting, or
  none for one router alone);
- whether Unbound is running;
- whether its way out is up, and at what latency and loss (a gateway dpinger
  has no data on reads "Online" in OPNsense's own API; here it is cannot
  tell);
- how many DHCP leases it holds;
- how many names Unbound answered and how many the threat lists refused since
  it started counting, and the five it refused most
  (`unbound/diagnostics/stats`, which the key's `page-services-unbound`
  covers; a router that is not counting answers `failed`, which is cannot
  tell, not zero).

**Built measured.** The first router read by this was fine and said almost
nothing: "Internet: Unknown", "No leases", "No log lines received", twenty
minutes after a rebuild. Each traced to its configuration.
OPNsense 26.7 makes a DHCP WAN's gateway itself with monitoring off
(`Gateways.php`: "disable monitoring by default"), so dpinger never ran and
the way out was cannot tell for good; Unbound's statistics were off, so there
was nothing to count; and of the five programs syslog forwards, dpinger was
not running and Suricata's own syslog switch was off, so blocked traffic never
reached syslog, while dnsmasq had no leases and the kernel and Unbound speak
only at boot or on trouble. So every edge is now built measured
(`edge-router.js`, MEASURED): a gateway item for the WAN with monitoring on,
Unbound's `stats`, Suricata's `syslog`. It is tagged `fleetwright-edge-measured`,
and an edge without the tag is rebuilt once on the next Apply, like one from
before it updated itself. The box also reports whether it holds the syslog
port (`listening`), so "no log lines" can be told from "could not listen".

It listens for their syslog as it arrives and keeps forty lines a pool, DHCP's
chatter held to twelve of them. A line's source address is where that router
is read next, so a router Xen Orchestra had not seen yet is still found; the
pinned certificate is what stops a line from somewhere else sending the key
anywhere. Firewall log lines are not read.

**Where it looks for a router**, in this order: where its syslog last came
from; where Xen Orchestra says it is now, asked with the person's token on the
first read and every five minutes after (`XoPools.edgeAddresses`); and only
then where the policy job saw it. The job's address was the one Xen Orchestra
knew when the job ran, and a router's guest agent arrives with its first
daily update, after the job, so a router built that way used to stay "did not
know its address" until the next apply. A router Xen Orchestra still has no
address for is said as that, with when its guest agent comes; one it could not
be asked about is said as the job's answer.

**Which box reads them.** Only a box whose own look at the pool's Xen
Orchestra reached it (`XoPools.seen`). The routers answer on the way out, the
network Xen Orchestra is on and the pool's own machine is made on, so a box
that cannot reach Xen Orchestra is not there and never tries: no connection is
opened, Xen Orchestra is not asked where they are, and the phone is told "This
machine did not try" in the quiet tone rather than "did not answer" in the
attention tone. Asked for after a cloud runner holding the pool's token read
both routers every half minute, reached neither, and was the report the phone
showed. A box that reached Xen Orchestra once keeps reading through an outage
of it; a box that has not looked yet says so. The coordinator ranks a report
that saw a router, by its API or its syslog, over one that could not tell, so
the box on the network is the one shown as soon as it has read them.

**What the phone shows.** The pool's page gains an Edge routers card under its
status, refreshed every 30 seconds while it is open. The card says which
machine read them and when ("Via rpi-7550 · 2 minutes ago"), then one word per
router: "Unreachable", else "Internet down", else its part in the shared
address ("Primary", "Standby", "Starting"), else "Internet up"; a read that
could not tell is "Unknown". Under the word, its DNS: "DNS down", "DNS: 1,204
answered, 3 blocked" once it counts, or "DNS up" for a router that answers
names and has counted none (a router built before it counted, or one nothing
has asked yet, which the read cannot tell apart). The card opens the routers'
page, which has the rest, for each router in this order:

- its part in the shared address;
- whether it reaches the internet, with its latency and loss once it is
  monitored, no loss said as "no loss";
- how many names it answered and the lists blocked since it started
  counting, and the five blocked most;
- its leases, none out said as "No leases" and a count not read as "Leases:
  Unknown";
- its last log line, or "No log lines received", which is all the machine
  reading it knows; or, for one it could not reach, "Unreachable" (and
  "Unknown" for one nothing has asked yet) with the machine's words on why
  under a Details disclosure, the way every sentence the fleet sends sits
  behind the row's word on both phones (`docs/design-system.md`, "Words";
  `test/reasons-in-apps.test.js`);
- that the machine reading them cannot listen for their log lines, when
  another program has the port ("Router logs not received: another program
  has the port.");
- the last eight lines they logged, newest first.

Cannot tell is said as "Unknown", and what is wrong is the one line in the
attention tone. A pool nothing reads says so ("No router data yet. Use Change
what the fleet may use once to start it."), never as fine.

**What it needs:** a release with this in it on the boxes holding the pool,
then one policy apply from the phone. That apply rebuilds the routers once,
and once more for a router built before it was measured ("Built measured").
Syslog reaches only the pool's own machine and the machine that ran the job;
another box holding the pool on that network reads the API and sees no log
lines, and one that cannot reach the pool's Xen Orchestra reads nothing and
says so ("Which box reads them").

**Not yet run** on real OPNsense: the user, the key, the certificate and the
syslog destinations were written from OPNsense 26.7.6's own models and
controllers (`Auth/User.xml`, `ApiKeyField`, `Trust/Cert.xml`, `Syslog.xml`,
the ACL files), and the generated configuration fits the block with room to
spare, but no router has booted with it yet.

### Seeing what crossed a lab: not built

The edge's firewall log and Suricata's alerts for a lab's interface, handed
to its session, are still not built. The way in now exists (above), but a log
of what a session's machines tried to reach is that session's, and the key
the box reads the router with must never reach the session. What a session
can see of its lab is still what any machine's page shows: the hypervisor's
own count of what it sent and received ("What a machine did on the
network"), which nothing inside it can change.

**So a lab is, as built, a group network with rules and its own way out**,
on the router that was already there, rather than a parallel mechanism.

## The edge router

The uplink, the router on it, and what it filters: the boundary every
machine and every lab is behind.

### The uplink

**`fleetwright-uplink` must not be the management network**, the one Xen
Orchestra, the pool masters and everything else on your LAN sit on. Everything
a machine behind the edge does leaves through it, so it is the boundary.

**Which network the edge router's WAN goes on is the person's choice**, made
on the phone when they change the pool's policy (below, "The policy"), and
recorded in Xen Orchestra as the `fleetwright-egress` tag on that
network, so it can be seen and changed there too. It can be any network
the pool lists, and one the fleet's VMs may not use is the better choice:
the router is built with the admin sign-in, not as a fleet VM, and a lab
attached straight to the WAN network would leave without passing through
it. A machine that predates this (its `begin` does not say `egress-any`)
still takes only the fleet's networks, and the phone offers it no others.
The edge router is OPNsense, for the reasons in "Templates" below.

**The policy screen builds it, so nobody configures a switch.** Under Way
out, a machine that can build it offers *Build the edge router on it*
(or *Keep the edge router on it* when the pool has one). Apply then
(`src/fleet/host/edge-router.js`):

1. Makes `fleetwright-uplink`, a private network in the pool with no
   interface of its own, and adds it to what the fleet may use.
2. Builds `fleetwright-edge`, an OPNsense 26.7 VM: 2 vCPUs, 4 GiB and a
   3 GiB disk on the storage chosen, its WAN (`xn0`) on the way out and its
   LAN (`xn1`) on the uplink at 10.254.0.1/24. Its rules, in order:
   - labs may ask the edge for names (DNS);
   - no DNS or DNS over TLS to anywhere else, so the filtering below cannot
     be stepped around by naming another resolver;
   - nothing to 10/8, 172.16/12, 192.168/16, 100.64/10, 169.254/16 or 224/4,
     so no lab reaches your LAN, the pool's API or another lab;
   - anything else, out through automatic NAT.
   It also filters what the machines behind it do ("What the edge filters",
   below).
   It hands out 10.254.0.100–250 and answers DNS with Unbound. It has **no
   login** (root's password is `*`) and no anti-lockout rule: from inside,
   what reaches it is a lab or the uplink, and from the way out only the
   watch key's HTTPS ("Watching the edge routers"), which reads its status
   pages and cannot change its configuration (what it can do is in
   `security.md`). It is not tagged `fleetwright`, so the fleet's token
   cannot touch the fleet's own way out.
3. When it is already there, moves its WAN if the way out changed and starts
   it if it was stopped, and says the WAN address Xen Orchestra has for it,
   or that Xen Orchestra does not know it, which is not the same as it having
   none. Nothing is rebuilt, unless it is from before the edge updated
   itself (below) or has less memory than it needs.

**4 GiB, because 2 was not enough.** The edge was first built with 2 GiB,
and one in use crashed: *"fleetwright-edge needs at least 4GB of ram
otherwise it crashes"* (24 November 2026). What ran it out of memory was not
measured, so 4 GiB is the floor that was reported and not a figure worked out
from the rules it loads. An edge with less is **rebuilt once**, on the next
Apply, the way one from before it updated itself is: machines behind it keep
their way out while the new one is built, and have none while it starts. One
whose memory Xen Orchestra does not give is not known to be short and is
left as it is. A pool needs that much memory free on a host for the new one
to start beside the old; if it has not, the build says so and the old router
is left running. The phones' line for a pool with no edge says the same size
(`test/xo-saved-in-apps.test.js` holds it to `EDGE.memory`).

**The phone says so, and offers the fix.** Asked for: *"prompt users to one
click fix"*. A rebuild on the next Apply is no use to somebody who does not
know their router is short, or that an Apply would fix it.

- **The box says how much each router has.** The look that finds where a
  pool's routers are ("Watching the edge routers") also sees each one's
  memory: the VM's own on Xen Orchestra, `maxmem` on Proxmox VE. Each
  router's report carries it as `memory`, in bytes, beside `needs`, what the
  box would build it with. The coordinator passes both on as whole numbers or
  null. Null is not read, or a box from before this, and is never "none".
- **A router with less than it needs has a card of its own**, under the Edge
  routers card on a pool's page and a cluster's: one sentence naming it and
  both sizes, and the same sentence first under its name on the routers'
  page. A router whose memory was not read says nothing.
- **One button, only where it can work.** *Rebuild it with 4 GiB*, and under
  it what a rebuild costs.
  - On a Xen Orchestra pool it is for an admin on the phone that holds the
    pool's token. It sends the pool's policy as it stands, straight through
    as *Make it again* does: no form and no Apply to press. Signing in to
    Xen Orchestra is as it always is, so with a kept sign-in it is the
    phone's unlock and then it runs, and without one the password is typed.
  - On a Proxmox VE cluster it opens the setup with *Make the edge router
    again* already on. That setup asks for the node's root password and a
    tap on *Set it up*, as every run of it does: the phone keeps no root
    password, so this one is two steps and not one.
  - Anywhere else (a pool on a phone without its token, or somebody who is
    not an admin) the sentence stands alone.
- **What it does not do.** Nothing is sent to a phone that is not open on
  the page: no notification, and no mark on the list of hypervisors. And the
  button's job runs on whichever machine the policy job picks; one that is
  older than this change applies the policy and rebuilds nothing, and the
  card stays.

### It keeps itself up to date

> Why don't we install the guest agent and drivers everywhere?

The edge runs OPNsense's own **Automatic firmware update** once a day at
10:00 UTC (04:00 Mountain), with up to 25 minutes' random delay, and its
configuration names the **`os-xen`** plugin, OPNsense's package of the Xen
guest utilities. The two come together because nobody can log in to the edge
and the build writes only its configuration: a plugin named in
`system.firmware.plugins` is installed by that update when it is missing, and
OPNsense 26.7 has no other unattended way to install one (plugin install has
no cron action). That is how the agent reached an edge before the image
carried it; now the image is built with it (`edge-image.yml`), so a new edge
has the agent from its first boot, Xen Orchestra shows its addresses once it
reports, and the update keeps the plugin current.

**What it costs, chosen on purpose:** the update takes OPNsense's stable
updates within 26.7, and restarts the edge when the kernel or base system
changed. **Every machine behind it has no way out for those minutes.** It does
not move to a new major release on its own.

An edge built before this is **rebuilt once**, on the next Apply, because its
configuration is fixed when it is built; the phone says so before it starts.
Machines behind it keep their way out while the new one is built, and have
none while it starts. A new edge is tagged
`fleetwright-edge-updates`, which is how the next policy tells the two apart.
**Not yet run** on a real pool: that the agent the image carries reports to
Xen Orchestra under Xen (the image is built and checked under QEMU, where the
agent has no Xen to talk to), and that Xen Orchestra then reads the WAN
address as interface 0's.

### Two of them

> And enable HA which would drop the issue of it dying on reboot

The daily update restarts the edge, and with one router every machine behind
it has no way out for those minutes. With **Two edge routers** on, there are
two, `fleetwright-edge` and `fleetwright-edge-b`, and the uplink's gateway
address, 10.254.0.1, and each lab's `.1` are **CARP** addresses they share:
the one that is master answers them, and when it stops answering, the other
takes them within seconds. Each router has its own address beside it, `.2`
for the first and `.3` for the second.

- **The second updates an hour after the first**, at 11:00 UTC, so the two
  never restart together, and the first is master whenever it is up (its
  advertisement skew is 0, the second's 100).
- **Each hands out half of the DHCP range** (`.100` to `.174`, and `.175`
  to `.250`), naming the shared address as gateway and resolver, so a
  machine's lease outlives the router that gave it.
- **Names are asked of the router itself**, which in pf includes the CARP
  addresses, so a closed lab's rules hold on whichever one is master.
- **Their advertisements carry an HMAC** of a password made for the pair,
  so a machine on the uplink cannot claim the gateway. OPNsense passes CARP's
  own packets before any rule here ("CARP defaults"), so the private-ranges
  rule does not stop them. The password is kept in Xen Orchestra where only
  its admins read it, the preferences of the user `fleetwright-edge-keys`
  ("What Xen Orchestra lets whom do"), and each router carries only a hash of
  it, so the job knows which password the routers have; a rebuilt router is
  given the same one, so the old and the new agree. It was in the two VMs'
  `xenStoreData`, which every signed-in user reads (`docs/security.md`, G14).

**Changing anything rebuilds them one at a time.** The second is replaced
while the first carries the machines, then the first while the second does,
so the machines behind them keep their way out apart from a moment as each
hands over. Going **from one to two** makes the second without starting it
(the old router has the gateway address as its own), stops the old one,
starts the second, and rebuilds the first beside it: the machines have no
way out only while the second starts. If the first then fails to build, the
second carries the machines alone, and applying again finishes the pair by
building the first fresh beside the second, with the password the second
carries the mark of; the old single router, if it is still there, is removed
without being started, since started beside the second it would hold
10.254.0.1 as its own address and hand out the whole range. Going **back to
one** removes the second and rebuilds the first on its own while it still
carries the machines: they keep their way out while the new one is built,
and have none while it starts. Before Apply, the phone says what going to
two or back to one costs.

A phone that predates the switch sends nothing, and the edge is left as one
or two as it is. Each router is tagged `fleetwright-edge-node:0` or `:1`.

**Booted in QEMU**, the two from the pinned image patched this way, with
their uplinks joined by a socket: the first came up master holding
10.254.0.1, the second backup, and the second had counted 203 advertisements
and no bad authentication. With the first powered off, the second became
master and held 10.254.0.1. **Not yet run** on a real pool: CARP over Xen's
netfront driver, which needs the uplink to carry multicast between the two
VMs. `vm.set`'s `xenStoreData`, which carries the two marks, has run against
Xen Orchestra 5.211.0 with a stand-in XAPI, not a real pool.

### What the edge filters

> Network filtering/dns filtering to prevent malware and other security
> issues. Deep packet inspection.

Every machine behind the edge gets two filters, written into the edge's
configuration like its rules (`EDGE_FILTER` in `src/fleet/host/edge-router.js`),
so nothing in the fleet can switch them off.

- **Names.** Unbound answers 0.0.0.0 for any name on two of OPNsense's
  built-in blocklists: abuse.ch ThreatFox (malware and command-and-control
  indicators) and Hagezi's threat intelligence feeds (malware, phishing,
  scams). They are threat lists only, not ads or trackers, so ordinary work
  does not trip them. A machine cannot step around the filter by naming
  another resolver: DNS (53) and DNS over TLS (853) to anywhere but the edge
  are blocked. DNS over HTTPS to a resolver by its address is not.
- **Traffic.** Suricata watches the LAN side with four Emerging Threats Open
  rule files: malware traffic, known botnet controllers, known-compromised
  hosts and Cobalt Strike servers. By default it **detects and logs**, by
  each machine's own address on the uplink, and drops nothing. **It can
  drop instead**, chosen on the policy screen (below). Its alerts and drops
  go to syslog as well as its own log (`syslog` in the IDS settings, off in
  OPNsense's default), which is how they reach the boxes that watch the
  routers.
- **Kept fresh.** OPNsense fetches neither the lists nor the rules at boot,
  only when a person applies a change in its web interface, which nobody
  does here, or from cron. The edge keeps `/var` in memory, so both are gone
  after a restart. So the configuration carries two cron jobs, every half
  hour: the lists are cached for 20 hours, and rules are downloaded only when
  their version changes. After an edge restart, filtering is back within
  half an hour.

#### Dropping what the rules match

> Blocking mode for the edge's intrusion detection.

The policy screen has a switch under the edge router, **Drop what the threat
rules match**, offered only by a machine whose `can` says `edge-block`. On,
Suricata runs **inline**: the rule that lets machines out hands their traffic
to Suricata's divert socket before it leaves, and one Suricata policy turns
every alert in the four rule files into a drop. The DNS rule and the
private-ranges rule are not diverted, because they decide before Suricata
would see the packet.

- **Divert, not netmap.** OPNsense 26.7 has two inline modes. Netmap sits on
  the network driver, and whether it works on Xen's netfront (`xn`) is the
  thing nobody could promise. Divert hands packets over through pf and needs
  nothing of the driver, which is the reason blocking was deferred until now.
- **It fails closed.** A divert socket nobody is reading passes nothing, so an
  edge that blocks and whose Suricata has stopped lets nothing out, rather
  than everything. That is the trade the switch asks for, and the screen says
  so: *"while it cannot inspect, nothing leaves."*
- **Changing it rebuilds the edge.** The edge has no login, so its
  configuration cannot be changed in place. An edge built the other way is
  replaced: a new one is built beside it while it runs, which is the slow
  part (a download of up to 490 MB, then a disk of up to 3 GiB through Xen
  Orchestra); then the old one is stopped, the new one started and watched in
  Xen Orchestra for two minutes (`EDGE_SETTLE`), and only then is the old one
  removed. A build that fails leaves the old one untouched; a new one that
  stops again while it is watched, or is cancelled, is removed and the old
  one started again, so the pool is never left with neither. Machines behind
  it keep their way out while the new one is built, and have none while it
  starts, and the screen says that before Apply. What the watch cannot tell
  is whether the new router answers: it has no guest agent until its first
  daily update, so running for the whole watch is said as not knowing, and
  an address, when the agent is there, as the agent answering and no more.
  The edge is tagged `fleetwright-edge-blocks` when it drops, which is how the
  next policy knows which kind it has.
- **A phone that predates the switch sends nothing**, and its edge is left as
  it is, whichever kind it is.

**What dropping can and cannot hit**, checked on 1 November 2026 against the
four files as published and OPNsense 26.7's own IDS template, before the
switch was turned on for a real pool. The question was whether dropping
could take everything down, or something a session cannot work without.

- **Everything: only when Suricata is not running.** The divert rule hands
  packets to a socket, and a socket nobody reads passes nothing, so an edge
  that drops and whose Suricata has stopped lets nothing out ("It fails
  closed" above). Suricata reloads its rules in place every half hour without
  stopping; it stops for the daily firmware update, which already takes the
  way out down for its restart, and for nothing else by design. Names
  (port 53 to the edge) and DHCP are decided before the divert rule and are
  not diverted, so a machine behind a stopped Suricata still resolves and
  still gets a lease; it cannot leave.
- **Required traffic.** Three of the four files are address lists: 5
  botnet-controller addresses, 540 compromised hosts, and threatview's
  Cobalt Strike list (empty on the day). None of those addresses was in
  Cloudflare's published ranges, which is where the coordinator and claude.ai
  answer, and none was an address `api.anthropic.com`, `claude.ai`,
  `claude.com`, `platform.claude.com`, `fleet.thetech.network`,
  `github.com`, `deb.debian.org`, `pypi.org` or `registry.npmjs.org`
  resolved to. The lists change twice an hour, so this is a snapshot, not a
  guarantee: a shared address that lands on one would drop every name on it.
- **The malware file**, 19,378 enabled rules: 6,824 match DNS questions,
  which never reach Suricata here because a machine's questions go to the
  edge's own Unbound and are not diverted; 4,578 match a TLS server name,
  593 an HTTP host, 3,660 an HTTP path, each naming a specific malicious
  host or family. 255 mention a tool's user agent (curl, Wget, Python, Go),
  every one tied to a named family's path or host, not the tool alone. 84
  set a flowbit without alerting and would drop as well; each is a named
  family's handshake.
- **Not run:** a packet dropped on a real pool, and a session doing ordinary
  work behind a dropping edge for a day. Suricata's drops now reach syslog,
  so the pool's page will show what it dropped, by the machine's address;
  that is where a false drop would be seen first.

**Booted in QEMU** with the blocking configuration: Suricata ran with
`-d 8000` on the divert socket, `pfctl -sr` showed the rule that lets machines
out ending `divert-to 8000`, the policy was in Suricata's own
`rule-policies.config` as enabled, alert to drop, over the four files, and a
sample ET-style rule put where a download lands was installed by OPNsense's own
`installRules.py` as `drop`. The first boot found the policy written but
**disabled**, though OPNsense's model gives it a default of enabled; why is
not known, so it now says `enabled` in so many words, and a test holds it to
that. **Not run here:** a packet actually dropped, since QEMU's network here has
no machine on the LAN side, and the netfront driver on a real pool, which divert
does not depend on.

It all but filled the 5,234 bytes the configuration has to fit in, so what
OPNsense does anyway was cut to make room: the web interface's theme, pf's
default optimization, sticky load balancing (which needs source tracking,
which is off), and the policy's priority and description. The daily update
then needed more than was left, so the aliases lost their descriptions
(OPNsense does not require them and nobody can log in to read them) and the
private rule's label got shorter. The file now has a whole block ("It did
not fit, so the file moved"), and the cuts stay because they cost nothing.
The comment on `edgeConfig` lists each one and why it changes nothing.

**Booted in QEMU** from the pinned 26.7 image patched this way. The two cron
jobs were in the crontab, Unbound was listening with its blocklist module
loaded, and Suricata was running on the LAN interface with the four rule
files and the uplink as its home network. `pfctl` showed the DNS rule before
the private-ranges one, and a reload of every template was clean. The first
version of this booted with Unbound's templates failing and no cron jobs,
because a hand-written section stamped at the model's current version is
never saved with its defaults (the comment on `edgeConfig` says how that was
fixed). **Not run here:** the downloads themselves. This sandbox intercepts
TLS and has no outbound DNS, so the first edge on a real pool is the first
place the lists and rules arrive.

**Its disk goes where the person says.** With the switch on, the phone asks
*Its disk goes on*: any storage in the way out's pool with room for the
3 GiB raw disk, the fleet's own first. It need not be storage the fleet may
use, for the same reason as the WAN: the router is not one of the fleet's
VMs. A machine that predates the question (no `edge-disk` in `can`) is not
asked, and puts it on the fleet's storage there with the most room. Every
line while it builds names the storage, the summary does, and a router that
is there says on the phone which storage its disk is on.

**The bar is the build's own.** The build is three parts: the download,
writing the disk, and making and starting the VM. The machine reports how
far through the whole build it is in thousandths, weighted by the bytes the
first two move (the last is the final fiftieth). On the screen, on the Lock
Screen and in Android's notification the bar is that, with the part and the
percentage under it; before, it was the step, which sat at four fifths for
the minutes the build takes. Events go when the part changes or the bar
moves a twentieth, so a Lock Screen is not pushed to for every 16 MB.

**It says what is being built.** Asked for, about a Lock Screen that sat at
5% while the app called a machine image's disk the edge router: *"Why no
actual updates in the live activity?"* Two things were wrong. The words were
one sentence for every build, written when the router was the only thing
built in parts; the host now says which build it is (`edge`, `image` or
`holder`) beside the part, and both phones name it from that key, on the
screen and on the Lock Screen or the ongoing notification alike: "building
the machine image, part 2 of 4". And the activity stopped moving because
every update went at APNs priority 10, which Apple budgets and then quietly
throttles. Now news (a new step, part, build or state, and the end) goes at
once at 10, and the bar moving goes at 5, no more than every thirty seconds,
which is what priority 5 is for.

**It says what the bytes are doing.** Asked for, with the app's screen and the
Lock Screen side by side: the screen said "Reading the blocks the
configuration goes in from OPNsense 26.7: 192 of 2238 MB" and the Lock Screen
only "part 2 of 3". That sentence is the host's and names the release and the
storage, so it is never pushed. Beside a part whose bytes are moving the host
now reports a key from `XOBUILD_DOING` (`download`, `read`, `keep` or
`write`) and the megabytes done and in all (`doing`, `done`, `total`), and
the phones word the key themselves: "Configuring: 192 of 2238 MB". A part that moves no bytes, such as the install on
the image, carries none, and a key a phone has never met still gets its
megabytes said.

**Cancel stops it where it is.** The download, the unpack and the upload are
torn down, and what was made is removed: the VM with its disk, the disk on
its own, or a partial disk an upload left (attached to nothing, named for
the router, on the storage it was going to; nothing else of that name is
touched). The policy itself was already applied by then, and the job says
so rather than that nothing changed. One cancel is one signal for the whole
job, handed to every build and every wait, so a cancel that lands between
two images, or during a build that was ignoring it, does not let the next
build start on a fresh signal and the job end `done` with "Stopping" the
last thing on the screen. A cancelled policy job ends `cancelled`: during a
build, with what that build undid; between two, naming what was built before
it and that nothing more was started; as its last thing finished, saying so.
The build's own last sentences still reach the screen after the cancel; its
bar does not.

A failure part-way deletes what it made. A pool with more than one host keeps
labs on the edge's host, because a network with no interface is host-local
without Xen Orchestra's SDN controller. A pool that already has a suitable
VLAN can be pointed at it instead; nothing requires the uplink.

## Templates, built by the policy job

Nobody builds them by hand. Both are built by the policy job, which holds the
admin sign-in for as long as it runs:

- **Linux, built** (`src/fleet/host/vm-image.js`). Debian 13's official cloud
  image, the `genericcloud` build of 1 October 2026 as its qcow2, pinned by
  the SHA-512 Debian publishes for it, is downloaded once (a third of a
  gigabyte) and checked every time it is used. Its raw disk is read out of it
  straight into Xen Orchestra's disk import, the same bytes as the `.raw`
  Debian publishes beside it, grown to 20 GiB, and booted on
  the uplink with cloud-init that installs Fleetwright from this fleet's own
  `/install` with no pin, leaves its services off, and wipes what would make
  two clones one machine (the machine id, SSH host keys, any host key) before
  `cloud-init clean`. **It powers off when everything worked and reboots when
  anything did not**: cloud-init does not run its script twice, so a reboot is
  a VM that stays up, and its start time moving is read as the failure at
  once. The steps run in a subshell of their own, so the first one that fails
  stops the rest; they used to run where bash ignores `set -e`, and a broken
  install could power off and become the template. **And stopped is not
  done**: a build VM given a report token has to say `done` before it halts,
  and the box waits two minutes past the halt for a late one, since the
  report comes by way of the coordinator and a forward can take longer than
  the half minute this used to wait. A VM that stops without it, by a host
  rebooted for maintenance, a stop from Xen Orchestra or an install cut off
  mid-step, is kept, stopped, as `fleetwright-image-build (stopped before
  done)` and never made the template, and the failure says what it last
  reported and how long before the halt, that the image that was there is
  still the template and machines keep being made from it (or that the pool
  still has none), and where the VM is; any halt used to be taken for success
  and cloned from. The VM says `done` for up to five minutes, every ten
  seconds, until one gets through, since it is the one report that decides
  the build, and it writes what each report was answered (`report done: 200`,
  `report done: 429`, `report done: no answer`) to its log and to its
  console, which Xen Orchestra shows for the kept VM and which is the one
  place to read why a report did not get through. Without a token the power
  state is still all there is, as before reports existed.

  **It carries the guest agent.** XCP-ng's `xen-guest-agent` 0.4.0,
  upstream's own release build, pinned by size and SHA-256 like the images:
  the box downloads it once into its state directory, writes it into the
  cloud-init drive with upstream's systemd unit, and the build VM starts it
  before anything else, so Xen Orchestra shows the build VM's address even
  when its network is what is wrong. It stays in the image, so every machine
  made from it has it too. Debian has no package for any Xen guest agent, so
  before this a Debian machine never showed an address. A download that fails
  or does not match is not written: the build goes on without it, says so,
  and installs the distribution's agent where there is one (Ubuntu). It is
  AGPL-3.0, unmodified, and fetched by your box onto your VM; this repository
  carries only its address and digest.

  **Renovate keeps it current, in two halves.** It proposes the next
  upstream release by moving the version in `GUEST_AGENT`, and nothing more:
  the file's address is a CI job number rather than the version, and
  upstream publishes no digest, so no datasource can say what the new file
  is. `node scripts/pin-guest-agent.mjs`, run on that pull request's branch
  by the Renovate pin workflow (`.github/workflows/renovate-pin.yml`), writes
  the other half from the release's own asset link, after checking the build
  is an x86-64 executable needing no newer glibc than the oldest image's
  (Ubuntu 24.04, 2.39) and that upstream's systemd unit has not changed.
  Until its commit is there, the pull request is red and says why, and a box
  given the mismatch builds without the agent rather than trust the old
  digest.

  **It says where it has got to.** The box running the job asks the
  coordinator for a report token for it, and the script posts each step to
  `/api/xosetup/report` with it: started, dns (its network answering a name,
  below), packages, installer (Fleetwright), cleaning, done. The coordinator
  passes each step to the box, and the phone shows it in place of a guess
  against time. **And it says its step again every minute**, so that silence
  means something: a box that has heard nothing for three minutes says what
  the VM last said and how long ago ("its VM last said that installing
  Fleetwright, 4 min ago, and nothing since"), where it used to repeat the
  step as if it were news, and a phone showed "started, 12 min so far" with
  no warning. **No container goes on the image.** The VM is the sandbox ("Inside the
  VM"): `FLEETWRIGHT_SANDBOX` is off by default and nothing on a clone turns
  it on, yet every image used to install podman, a Recommends of the
  package, and pull the 293 MB session image, most of a build, for nothing.
  The package is installed without its Recommends and the installer is told
  `FLEETWRIGHT_NO_SANDBOX=1` and `FLEETWRIGHT_BUILD_IMAGE=0`, which
  `install.sh` honours by installing no podman and building no sandbox
  image. The `image` step, which counted that pull in bytes from beside
  `apt-get` ("fetching the session image: 131 of 262 MB"), stays in the
  script and reports only if a pull appears, so a build now goes from
  installer to cleaning without it. A rebuild that starts from a kept disk
  spends seconds on the disk, so it gives the disk 5% of the bar and the
  install the rest. A VM that has said nothing after three minutes is named
  as the likely problem: no network behind the edge router, or a start-up
  script that did not run. Its screen shows its address, its route and a
  name looked up first, and the looking is a step of its own, `dns`: fifteen
  looks at most, each given two seconds for one answer (`RES_OPTIONS`), the
  whole wait held to a minute, where the first run's fifteen unbounded
  `getent` calls against a server that dropped queries took many minutes and
  showed on the phone as a build frozen at "started"; a VM that gets no name
  in that minute stops there and prints the servers DHCP told it to ask. Its reports still reach the
  coordinator then: the box writes the coordinator's addresses into the
  script, and a report that cannot go by name is sent to those under the
  same name, so TLS still checks the coordinator's certificate. A failure sends the end of the install log with it, which is the
  only way to read it, because the VM has no password. A failed build's VM is
  kept, stopped, as `fleetwright-image-build (install failed)`, one that
  runs past 25 minutes as `fleetwright-image-build (install timed out)`, and
  one that halted without saying done as `(stopped before done)`; applying
  again removes it. An Apply that stops partway says what it had done before
  it stopped, in the words each part ended with, after why: a router built
  and a resource set changed minutes before the image build failed used to
  go unmentioned, and the person had no idea what state the pool was in. A
  good one is named Fleetwright Debian 13,
  tagged `fleetwright-image`, converted to a template and put in the resource
  set.
- **OPNsense, built and proved for the edge router.** Not from a second disk:
  OPNsense's configuration importer waits for a key press at the console, so
  attached media is not read unattended. What first boot does read is
  `/usr/local/etc/config.xml`: with no `/conf/config.xml` yet, the importer
  times out and copies that file into place. In the nano image it is
  5,234 contiguous bytes at a fixed offset of a plain UFS2 file system. The
  image is this repository's own: OPNsense's nano image booted once in CI,
  updated to its release's current patch level, given the Xen guest agent
  and published as a GitHub release with those offsets measured and written
  in a manifest beside it (`edge-image.yml`,
  [`scripts/edge-image/README.md`](../scripts/edge-image/README.md)). So the
  machine downloads that image once, checks it against the SHA-256 pinned
  with the release, unpacks it as it reads it (zstd, which Node has of its
  own) and streams it to Xen Orchestra's disk import with exactly those
  bytes replaced by the edge's configuration, padded to the same length
  (inode, size and blocks untouched). The bytes it
  replaces are checked first against their own pinned SHA-256, so a wrong
  offset fails rather than corrupting the disk. **Booted in QEMU** from the
  published image patched this way: no key press, the console banner showed
  `fleetwright-edge.internal` with the LAN at 10.254.0.1/24 and the WAN on
  DHCP, and `pfctl` showed the LAN rules above in order, with automatic
  NAT. Labs are interfaces on this same router, written into the same
  configuration, which with them outgrows the file and is grown into its
  own blocks ("Labs").

Rebuilding is the same script with the newest image, so a template is
replaced rather than patched, and the old one is deleted once nothing was
cloned from it.

**The disk as published is kept on the pool, so a rebuild sends nothing.**
Asked for: "Rebuilding machines why don't we have cached copies?" The
download was already kept, but only on the box that ran the policy job. What
every build did again was write the whole disk, 3 to 3.5 GiB, from that box
through Xen Orchestra to the pool's storage. On NFS that is the same amount
across the network once more.

- **The first build keeps the disk.** It goes on the pool as a template that
  never boots, `Fleetwright base: Debian 13 (<build>)`, tagged
  `fleetwright-base` and `fleetwright-base:<image>:<build>`.
- **Every build after that copies it.** The build VM is made from that
  template, which on storage XCP-ng keeps as VHD files (NFS, ext, LVM) is a
  copy-on-write clone that takes seconds, the same way a session's machine is
  made from the image. The build skips the download and the upload, and says
  so.
- **The job keeps its own list of what it made.** A resource set named
  `fleetwright-made`, with no subjects, holds the id of every kept disk and
  image the job builds. Creating and changing a resource set takes an
  administrator, and one with no subjects is invisible to the fleet's limited
  user, so a template somebody else tagged `fleetwright-base` or
  `fleetwright-image` is never taken for the fleet's: the build downloads and
  checks the disk as if nothing were kept, and the inventory does not show it
  (seventh audit, `xo-made.js`). Kept disks from before the list existed are
  passed over once and stay for a person to delete. The machine a build starts
  from is XCP-ng's own blank template, the one marked as a default with no
  disks, and the copy it makes must have exactly one disk.
- **One is kept per image, build and storage.** A clone is fast only on the
  storage the template's disk is on, so a build put on other storage keeps
  its own copy there. A newer pinned build replaces the older one's copy.
  Removing the image removes its copies too. A machine image or session
  machine made from a copy keeps working, because XCP-ng keeps a clone's
  parent disk while anything still reads from it.
- **The fleet can't use them.** No box offers them for sessions, because
  they don't carry the `fleetwright-image` tag, and they stay out of the
  resource set, so the fleet's token can't clone them.

**The edge router does the same, and writes only its configuration.** Its
configuration is written into its disk (above, "OPNsense"), so a copy needs
its configuration's blocks written into it as well: five of the image's 2 MiB
blocks, the four the file system records the move in and the one the
configuration moves to. The box reads those five out of the download it
already keeps, unpacking it only as far as the last of them, makes the change
in them, and checks every byte it replaces against the plan as the full build
always has, all before anything on the pool is made. Then the router's VM is
made from the kept disk, which copies it in seconds, and the five blocks are
written into the copy with Xen Orchestra's `disk.importContent`, as a VHD that
holds them and nothing else. XAPI writes what such a VHD holds and leaves the
rest of the disk as it was, which is how an incremental backup is restored
onto a copy of its base. About 10 MiB goes through Xen Orchestra where the
whole disk is 3 GiB, and the build says so: "Copying the disk kept on … and
writing the configuration: 10 MB."

- **The disk as published is kept only where it can be used.** It is a
  template that never boots, `Fleetwright base: OPNsense <release>`, tagged
  `fleetwright-base` and `fleetwright-base:opnsense:<release>`, one per
  release and storage, and out of the resource set like Debian's. Before the
  first build on a storage keeps it, it asks Xen Orchestra to write one block
  into a 2 MiB disk made for the question and removed after. Keeping the disk
  costs the 3 GiB a build sends today, and a disk kept where nothing can write
  into its copies would then cost another 3 GiB for nothing.
- **A Xen Orchestra without the fix gets the whole disk, as before.** As Xen
  Orchestra ships it, `disk.importContent` never passes on the `format` it
  advertises, and the XAPI import underneath refuses an import without one.
  The Xen Orchestra that Fleetwright deploys ("A pool without Xen
  Orchestra") carries the fix: the pinned installer applies it to the source
  each time it installs or updates Xen Orchestra, and builds without it once
  upstream has the same change. One installed any other way answers the
  question with an error, so nothing is kept, the router's whole disk is sent,
  and the build says why and that updating Xen Orchestra with the fleet's
  installer makes a rebuild a copy and a few MB. The next build asks again.
  Storage XAPI has to zero before it writes into a disk (thick LVM) answers
  the same way.
- **A copy that cannot be written into is removed** before anything else is
  made, and the whole disk sent. That happens only when a Xen Orchestra lost
  the fix after the disk was kept, and the kept disk stays for the one that
  is updated.
- **A newer pinned release replaces the older one's**, on every storage,
  once its own is made. Nothing else removes them, since nothing removes the
  edge router itself. A router made from an older one keeps working, because
  XCP-ng keeps a clone's parent disk while anything still reads from it.
- **Not yet run against a real pool.** The calls are Xen Orchestra's own,
  read in its source; the VHD is read back by qemu-img as the disk it holds,
  and what XAPI does with it is read from `vhd-tool`'s source.

**Keep, rebuild or remove.** Each image a pool has is a choice on the policy
screen, Keep unless the person says otherwise (`rebuild` and `remove` in the
policy, offered by a machine that says `image-manage`). Apply removes first,
then builds what is new, then rebuilds. A rebuild makes the new image beside
the old one and retires the old one only once the new one is a template, so
a rebuild that fails or is cancelled leaves the pool with the image it had.
An image a machine was made from (each clone is tagged
`fleetwright-from:<template>`) is never deleted from under it: a rebuild keeps
it untagged, so nothing offers it, and named `(replaced)`; a remove leaves it
and says how many machines to remove first. The Debian image stays while the
pool's own machine is asked for, since that machine is cloned from it. Asked
for after the first three images were built with the install script that did
not stop at a failed step: any of them may be one to replace.

## The interface: Proxmox is the second driver

**Built for the host; see [`proxmox.md`](./proxmox.md).** `src/fleet/host/pools.js`
puts this file's `XoPools` and Proxmox's `PvePools` behind the one face the
sidecar calls (`adopt`, `report`, `refresh`, `make`, `handLogin`, `control`),
so the coordinator and the protocol did not change: a Proxmox template is
named by a UUID the box derives (`pveIdOf`), and a record that carries
`kind: "proxmox"` is passed over here. What Proxmox does differently, and why,
is `proxmox.md`, "What XCP-ng taught".

A third driver sits behind the same face: `OwnPools`
(`src/fleet/host/own-pools.js`), for a machine that is a container on the
box itself and not on a hypervisor of yours. It holds no record at all,
asks the box's hub to run the container, and its entries say
`kind: "sandbox"` with `own: true`. It has no networks, groups or labs. It
is asked first for a machine by name, since the hub answers at once whether
a machine is its own. See [`api-engines.md`](./api-engines.md), "A machine
on a box of your own", which also says what a machine there does not have
and a VM does.

## Order of work

Following `CONTRIBUTING.md`, coordinator first. **Done:** protocol 8
(`template` on `provision`), the VM ticket and `/api/enroll/vm`, placement
onto a box that holds the pool, the vault's `hypervisor:` kind; on the host,
the pool holder, the clone, the sweep, the join and the machine image; both
phones; these docs; the pool's own machine ("A machine of its own"); group
networks ("Machines that work together"); machines kept booted and waiting
("Machines kept ready"); DNS filtering and intrusion detection on the edge
router ("What the edge filters"); what each machine did on the network; labs
("Labs"), and the edge routers watched from the phone. **Next:** seeing what
crossed a lab, which is designed and not built; a pool's first machine image
through the phone ("Next: a pool's first machine image"); and Proxmox's phone screens (`proxmox.md`).

## Onboarding: nothing made by hand

**What a person supplies is an address and a credential, once.** Everything
in the sections above is created by a script from those, and the credential
is used for that run and thrown away.

### From the app

Machines → Hypervisors → Add a hypervisor → Xen Orchestra: the pool's address, and one of

- a **Xen Orchestra admin** sign-in, when the pool has Xen Orchestra;
- the pool master's **root password**, when it does not. The script then
  deploys Xen Orchestra too, in a VM of its own: built from source, so it
  needs no account anywhere.

The credential is **sealed on the phone to the host that will run the
script**, the same way a GitHub code is sealed to the box that exchanges it,
so the coordinator relays ciphertext it cannot read. The host that runs it is
one already in the fleet that can reach the pool's address; the app asks them
all (`xoprobe`) and offers the ones that reached it, and says what to check
if none did. When none did, the phone itself may reach it, and carries the
connection for one machine (Through the phone).

**The app can close.** The machine runs the setup; progress reaches the phone
as a Live Activity on the Lock Screen and in the Dynamic Island on iOS, and as
one ongoing notification on Android.

### One page

Asked for: *"unify the two hypervisor pages"*. Machines used to have three
rows for one thing: Add a hypervisor, Add Proxmox VE, and a list of the Xen
Orchestra pools this phone holds. No row anywhere showed a Proxmox VE cluster,
because its token lives in the vault and on the boxes alone. The first real
cluster was invisible for hours that way, while no box could use its line.

Now Machines has one row, **Hypervisors**, for a known admin. It opens a page
that lists every hypervisor of yours, of either kind:

- **Each row** gives the address, the kind, and one status from a fixed set:
  *Ready*, *Can't reach*, *Waiting for a machine*, *Needs Proxmox VE 9*,
  *Checking*, and *Unknown* for a pool on this phone when the fleet did not
  answer. Counts, machine names and error text are on its page, not in the
  row (the copy review of 2026-11-06, finding 59).
- **A pool held on this phone** also says when this phone last read it
  (*Updated 2 hours ago*, or *Never opened*), and opens its own page
  (`manage.md`), read phone-direct with the token kept here.
- **Anything else** opens a page that leads with one sentence, the answer:
  *Ready. rpi-7550 makes machines on it.*, *Can't reach it. No machine got
  through.*, *Waiting for a machine to pick it up.* Under it, **Machines**:
  each machine with *Reached*, *Can't reach* or *Not checked*, and its own
  error text, selectable. Then **Details**: version, pool, the datacenter
  firewall, images and machines, each a short line. A Proxmox VE cluster
  offers **Set it up again**, and **Turn on the datacenter firewall** where
  it is off. No footer explains the mechanism; this page is the one place
  that does.
- **The attention ring** marks a row no machine can use, or a cluster older
  than Proxmox VE 9. *Checking* is not trouble.
- **One Add a hypervisor** at the foot takes the address and finds the kind,
  and does not ask. Asked for: *"Instead of ask which kind detect don't ask
  question you can find the answer to"*. The fleet's machines look (`xoprobe`
  also reports `pve`: true when Proxmox VE's port, 8006, takes a connection,
  null when nothing answered). This phone looks the same way, because a node
  is often on a network only the phone reaches. Both looks are a TCP
  connection that sends nothing and is closed as soon as it opens, so no
  certificate check is skipped to find out. Both kinds are rows under the
  field the whole time, each with one line on what it is. The kind that
  answered is marked *Found at this address* and its setup opens with the
  address filled in. When nothing answers as either, the line above the rows
  says *Couldn't tell what's at 10.69.10.10. Pick one.*, and, when a machine
  was too old to check for Proxmox VE, one quiet note under it: *rpi-7550
  needs an update to check for Proxmox VE.*

The list is the coordinator's `hypervisors` field of `/api/hosts`. It has one
row per address and kind, each listing every box holding it with `reachable`,
which is true, false, or null for "not checked". A Proxmox VE row also
carries the box's `problem` when it could not reach the cluster. Proxmox API
errors name a path and a status, never the token. Xen Orchestra's problem
stays on the box, as before, because its page asks the pool itself. Only the
person's own hypervisors are listed, as placement believes it (`xoFor`). An
older coordinator omits the field, and a failed ask is said as the fleet not
answering, never as "none": an empty page is titled *Couldn't load
hypervisors* rather than *No hypervisors yet*, and a list that still has this
phone's pools says *Your fleet didn't answer. Only pools on this phone are
shown.* `test/hypervisors-in-apps.test.js` holds the two
phones' words equal.

### What ships first

For a pool that already has Xen Orchestra, which is the common case and the
owner's: `xoprobe`, then `xosetup` on the machine the person picks.

1. **The probe** reports whether the machine reached the address over TLS,
   whether it looks like Xen Orchestra (it reads `/signin`, because `/` is a
   redirect with no page), and the certificate: its SHA-256, who it was
   issued to and by, its dates and names, and everything wrong with it —
   self-signed, signed by an authority the machine does not trust, expired,
   not yet valid, for a different name. The certificate is the **pin** every
   later connection is held to.
   **Without TLS**, which is what the installer gives until `xo-install.cfg`
   names a certificate (its default is `PORT="80"`), the probe says it reached
   Xen Orchestra over plain HTTP, on 80 or the address's own port. The phone
   then says what that means, in those words: the admin password and the token
   the fleet keeps would cross the network unencrypted. It says how to give
   Xen Orchestra HTTPS instead (`PORT="443"`, `PATH_TO_HTTPS_CERT`,
   `PATH_TO_HTTPS_KEY`, `AUTOCERT="true"`, run the installer again), and Begin
   waits for the person to say send it anyway. Only then does `begin` carry
   `plain: accepted` and no pin; the machine signs the job's key over an empty
   pin, runs every step over HTTP, and the kept record says `plain`. Run
   against a real Xen Orchestra on HTTP, all steps.
2. **The person accepts a certificate that does not check out, having seen
   it.** One that checks out is a line and no question. One that does not —
   which is every Xen Orchestra built from sources, since the installer makes
   its own — is shown in full on the phone, each problem in a sentence, and
   Begin waits for the person to say they checked it and trust it. Only then
   does `begin` carry `trust: accepted`, and the machine refuses to connect to
   such a certificate without it, before a byte is sent. The pin is what keeps
   a password from the wrong server; this is what keeps a pool from being set
   up through a certificate nobody looked at.
3. **`begin`**: the machine makes a key for this job and signs it with its
   enrolment key, over the job, the address, the pin and the key. The phone
   checks the signature against the fingerprint it approved for the vault,
   or asks the person to compare it with `fleetwright-sidecar identity`.
4. **`run`**: the admin sign-in, sealed to that key under
   `fleetwright-xosetup/v1:<job>:<address>`. The machine then runs, reporting
   each as it goes (`XOSETUP_STEPS`):
   connect (pinned) → sign in (must be an admin) → inventory (stops, changing
   nothing, if Xen Orchestra lacks a method setup uses) → the `fleetwright`
   user (a password nobody sees) → its resource set (half of the pool's
   vCPUs, memory and default storage) → a token, minted signed in as that
   user for 180 days (under the half a year Xen Orchestra allows out of the
   box; a server capped lower gives its own default), **and the user's
   earlier tokens removed**: `token.deleteAll`, asked as that user for all
   but the one just made, so a setup run again for a lost phone closes the
   token that phone held, which used to stay good for its 180 days. A Xen
   Orchestra that does not list the method, or refuses it, still gets its
   token, and the summary says the earlier ones stayed and why, never that
   they went → updates, the one step that cannot stop the job: a failure
   there is a warning the summary carries, with the token made all the same,
   and whether Xen Orchestra updates itself is left to its own plugin page
   to say → hand-off, sealing the token back to the phone and keeping
   nothing.
5. **Updates** come from [XenOrchestraInstallerUpdater](https://github.com/00o-sh/XenOrchestraInstallerUpdater)'s
   own `installer-updates` plugin when the pool has it: loaded, kept loaded,
   and set to update itself daily unless a person had switched that off, in
   which case it is left off and the summary says so. Xen Orchestra stays
   current without the fleet holding an admin credential to do it.

**Run against a real Xen Orchestra**, built from sources with the installer's
update plugin added, every step ran: the pin, the WebSocket, sign-in, the
method list, the user and resource set (made, then found again on a second
run), a token the limited user signs in with and admin calls refuse, and the
plugin turned on, then left alone the second time. That run found two faults
the suite's stand-in had hidden — `/` has no title, and a year-long token is
over the server's cap — and both are fixed. What has not run is a real XCP-ng
pool behind it: that Xen Orchestra had none, so the pool, host and storage
fields the limits are worked out from are checked against Xen Orchestra's
source, not a live answer. The inventory step still asks for the method list
first and stops, changing nothing, if one is missing.

**The coordinator keeps each job in storage**, not memory: on Cloudflare it
is a Durable Object evicted between messages as a matter of course, and a
person reading a fingerprint and typing a password is a gap it is evicted
across.

**Where the token lives is the phone that asked for it**, not the machine
that ran the setup. That machine is only the one that could reach Xen
Orchestra when somebody wanted to add it, and the pool must not stop being
manageable because it was retired, rebuilt or switched off. The first
version wrote the token to a file on it, which made it the one thing holding
the pool's key.

- **The phone makes a key** for the token to come back to and puts it inside
  the sealed sign-in, beside the password, so the coordinator relaying it
  cannot swap in a key of its own.
- **The machine seals the token record to it** at hand-off (the address, the
  pin or plain HTTP, the limited user, its resource set and the token) under
  `fleetwright-xosetup-handoff/v1:<job>:<address>`, its own binding, so a
  sealed token and a sealed sign-in can never be taken for each other. It
  writes nothing to disk, and removes the file the first version kept for
  that pool if there is one.
- **`status` carries the sealed copy** to whoever began the job, once it is
  done, until the machine forgets the job six hours later. Progress events,
  which reach a Lock Screen, never carry it.
- **The phone keeps it** in the iOS Keychain (this device only) or encrypted
  under the Android Keystore key the fleet credential uses, and says so on
  the setup screen only once it has. A phone that was closed at the end
  collects it at its next launch; the private half of its key waits in the
  same store until then.

An app older than this sends no key, and the machine refuses its sign-in
before anything is made in Xen Orchestra, saying to update the app. The other
way round is refused too: a machine older than the hand-off would keep the
token itself, so the phone sends a setup only to a machine whose `begin` lists
what it `can` do (the field came in the release after the hand-off), and
otherwise cancels the job and names the machine to update. Seen: a box with
the new release on disk and a sidecar still running the old one, which
`/update --restart` now fixes ([`packaging.md`](./packaging.md)). Losing
the phone loses the token, not the pool: running the setup again finds the
user and its resource set, makes a new token and removes the old ones
(above). This is the phone-direct model [`manage.md`](./manage.md) sets out
for managing the pool. **The phone also keeps the record in your vault**, as
`hypervisor:<address>`, the moment it has collected a token
(`XOSetupHandoff.collectAndKeep` on iOS, `XoHandoff.collectAndKeep` on
Android), so the boxes you approved can make machines on the pool
("Machines from your pool"); a phone not signed in to GitHub is told to sign
in first, since the vault is kept under that account, and says when the
fleet refused. That is the default, not a choice: the switch a pool set up
before it offers (Machines › the pool › Let my machines use this pool) is for
catching up, and nothing on either phone keeps a token out of the vault
except not being signed in. The record also carries the pool master's
addresses as setup saw them (`masters`, the management one first), shown on
the pool's page as one line so that a master which stops answering on one
address has its others to hand; offering a second server from them is
designed and not built.

Run against a real Xen Orchestra over HTTPS and plain HTTP: the phone's key
opened the token, the token signed in as the limited user and an admin call
was refused, and the machine's state directory was empty afterwards.

### A pool without Xen Orchestra

> Deploying Xen Orchestra with the installer's `xo-remote-deploy.sh`.

**Built, and not yet run on a real pool.** When every machine that answered
the probe found no Xen Orchestra at the address, Add a hypervisor offers *Install
Xen Orchestra*. A machine of the fleet then installs Xen
Orchestra on the pool with XenOrchestraInstallerUpdater's own script and adds
the pool to the fleet through it, in one job, so the phone can close at the
first step and collects the token at the end as from any setup.

What the person gives: the pool master's address, its root password, and a
new password for Xen Orchestra's admin. In order:

1. **The probe looks over SSH too.** Beside its HTTPS look, every permanent
   machine runs `ssh-keyscan` at the address on port 22, and where no Xen
   Orchestra answered it says which host keys did (each as OpenSSH prints its
   fingerprint, and as the hex of the same digest) and whether it has what
   installing needs (`bash`, `ssh`, `ssh-keyscan`, `python3`, GNU `getopt`,
   `sed`, `mktemp`). So the probe Add a hypervisor already ran is what the
   install starts from. The phone offers only a machine that reached the SSH
   server and can install. One too old to look is named as that, and one with
   no `ssh-keyscan` as cannot tell; neither is said to have found nothing.
2. **The host key, compared.** Nobody vouches for an SSH host key, so the
   phone always asks: it shows the key and the command that prints the pool
   master's own (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`, from Local
   Command Shell on its console), and Install waits until the person says they
   match.
3. **`xosetup deploy`**, a `begin` whose `pin` is the hex of the host key's
   SHA-256. The machine makes the job's key and signs it with its enrolment
   key under its own context, `xodeploy-key`, over the address, the job, the
   key and that pin. The phone checks that before anything is sealed, as for
   a setup, so a setup's signature or one over another pool master's key does
   not pass. A new phase rather than a new parameter, the way `policy` came,
   so it needs no protocol version: a machine older than it refuses the
   value, and the coordinator says it is too old to install.
4. **`run`**: both passwords and the key the token comes back to, sealed to the
   job's key under `fleetwright-xodeploy/v1:<job>:<address>`, a binding of its
   own, so a sealed root password is never opened as a setup's sign-in. The
   admin password must be 12 to 256 characters, on the phone and on the
   machine.
5. **Reaching the pool master** (`reach`). The machine scans the host key again
   and writes only a key with the accepted fingerprint to a `known_hosts` file
   of the job's own, with `StrictHostKeyChecking=yes`; a server answering with
   any other key is refused before the password is offered. A scan that gets
   no key is made again, up to three times two seconds apart and inside a
   dozen seconds in all, because a pool master that answered the probe a
   moment before and turns one connection away (an sshd restarting, or one
   limiting how often an address may knock) is not a reason to throw the
   typed password away; and what stops the job then says what ssh-keyscan
   heard, in its words: "SSH at 192.168.1.128 would not talk to this machine,
   3 times over 5 seconds: ssh-keyscan said “connect to host 192.168.1.128
   port 22: Connection refused”" is a master that is up and said no, where
   "nothing answered SSH at 192.168.1.128 from here: ssh-keyscan heard
   nothing in 5 seconds, twice" is one that is off or out of reach. The first
   had been said as the second, under a sheet whose row for the master still
   said "Ready", and read as a contradiction. It opens one
   OpenSSH master connection as root, answering the password prompt through
   `SSH_ASKPASS` from a unix socket in the job's 0700 directory, and wipes the
   password as soon as the master is up. The password is never in an argument,
   an environment or a file. The askpass program itself is written into that
   directory for the job, not found beside the code: a release is one bundled
   file with no code beside it, and a program reached by `import.meta.url`
   existed only in a checkout, so on every packaged box ssh was given no
   password and the job said the pool master had refused it (asked for:
   "Using the valid password just tested it", from holder-9fd878). A refusal
   is said by what reached the socket: the pool master refused the root
   password, when it asked for one and was given it; it asked with a prompt
   that is not for a password, quoted, which the box does not answer; or it
   did not ask before turning the box away, with ssh's own last line, which
   is a master that offers no way to send a password or a box that could not
   run its own helper. It then reads the pool: that this is its master,
   its default storage, the network of the master's management interface, and
   whether an earlier install's VM (`fleetwright-xo`) is already there, which
   stops the job with what to do.
6. **The installer** (`installer`), pinned to one commit of
   [00o-sh/XenOrchestraInstallerUpdater](https://github.com/00o-sh/XenOrchestraInstallerUpdater),
   the fork the update plugin above comes from (ronivay's upstream does not
   have the script). The commit lives in `INSTALLER` in
   `src/fleet/host/xo-deploy.js` and nowhere else, so it is not repeated
   here; `xo-remote-deploy.sh`, `xo-install.sh` and the update plugin's files
   are downloaded from that commit and each is checked against the SHA-256
   pinned beside it before anything runs. **Renovate moves the pin**: it
   follows the fork's `master` by commit, and the pin workflow runs
   `scripts/pin-xo-installer.mjs` on its pull request, which refuses a commit
   younger than three days and writes the files' hashes for the one it
   accepts (`renovate.json`, `test/pin-xo-installer.test.js`). The pull
   request links what changed upstream, which is what to read before merging
   it: the script runs as root in a VM made with the pool's admin sign-in.
7. **The installer's six stages** (`network` to `build`), as the script prints
   them: the network, Debian 13's cloud image (checked by the script against
   the SHA512SUMS Debian publishes and cached on the storage), the VM, its
   boot and cloud-init, packages, and building Xen Orchestra. The machine runs
   the script with an `SSH_OPTS` whose `ControlPath`, `ControlMaster=no` and
   `BatchMode=yes` come first, and OpenSSH takes the first value it is given
   for each option, so every `ssh` the script makes rides the master and none
   can ask for a password. The download's percentage is the bar. The VM is
   `fleetwright-xo`, on the pool's default storage, on the management network
   with an address from DHCP: the network the machine reached the pool master
   on. Its size is the script's own default, since Fleetwright passes none
   (2 vCPUs, 4 GiB and 20 GiB at the commit pinned as this is written, and
   the script prints what it made as it goes).
8. **The default admin password replaced** (`admin`). The installer leaves
   `admin@admin.net` / `admin`, and anybody on that network can sign in with it
   until it changes. The moment the script says Xen Orchestra is up, the
   machine signs in with the default and sets the person's password. If Xen
   Orchestra refuses the default (invalid credentials, and only that),
   somebody signed in first, and the job stops saying so rather than going
   on; a sign-in that times out or drops says the machine could not sign in
   and why, and that the default stands unless somebody changed it. The
   admin stays `admin@admin.net`.
9. **Onboarding's own steps**, against the new Xen Orchestra, signing in with
   the new password, which is the proof it took. The hand-off record names the
   Xen Orchestra's address, with `poolMaster` beside it; the phone opens it
   under the pool master it began with and keeps it under the Xen
   Orchestra's address, like any other pool.

**Xen Orchestra's certificate is one the machine made**, a self-signed P-256
certificate written before the VM existed, so the pin is known in advance and
nobody is asked to trust a certificate minted a minute ago inside a VM they
cannot see. The script copies everything under its `plugins/` directory into
the VM through cloud-init, so the certificate and key go there, and the
configuration the machine writes points `PATH_TO_HTTPS_CERT` and
`PATH_TO_HTTPS_KEY` at them with `AUTOCERT="false"` and HTTPS on 443
(`xo-install.sh` checks the pair matches). cloud-init writes those files 0644,
so the key is readable by every account in that VM; it has none but root and
`xo`, which has sudo. The record says `certificate.made`, and a later policy
change still asks about the certificate, since it is self-signed.

**The VM has no login anybody holds.** The script puts a public key on the VM's
`xo` account; the machine gives it one whose private half is never kept, so the
password stays locked. Xen Orchestra is how the VM is managed.

**Cancel** stops the script where it is. Before the installer ran, nothing was
made. While it ran, the script removes what it made if it is stopped before its
VM starts and keeps the VM after, and the job says what to look for on the pool
rather than claiming either. Once the installer has finished, every cancel,
wherever it lands, says where Xen Orchestra is and which password it has:
replaced with the one chosen, asked to be and not answered (the one case the
job cannot settle, said as that), or still the default, with anybody on the
network able to sign in until it is changed. A failed install keeps its VM, as
the script does, and the job names it.

**What it needs.** The machine needs the tools above, so a Mac needs GNU
`getopt` (`brew install gnu-getopt`, first on PATH). The pool master downloads
Debian's image and the VM downloads Xen Orchestra's sources and node.js, so both
need the internet. Xen Orchestra is built from `vatesfr/xen-orchestra`'s
`master`, as the installer does by default, and keeps itself current through the
update plugin; it is not pinned.

**What has run, and what has not.** Run here: the pinned script itself, through
all six of its stages, against a stand-in `ssh` that runs its remote half
locally with stand-in `xe`, `xenstore-read` and `curl`, with the password
answered through the askpass socket, every client riding the master, and the
cloud-init seed read back to check it carried the certificate, the key and the
configuration. The suite (`test/xo-deploy.test.js`) drives a stand-in script
with the same command line and output, because the installer is GPL and is not
vendored, and then the whole job through onboarding against the suite's stand-in
Xen Orchestra serving the machine's certificate. **Not run:** a real XCP-ng pool
master, a real SSH server, Debian's download, `xo-install.sh` building Xen
Orchestra, and the apps on a device. Whether XCP-ng's own page at the pool
master's address reads as "not Xen Orchestra" to the probe, which is what
offers the install, has not been seen on a real host.

### The policy: what the fleet may use

Setup finishes in one go, with defaults: the resource set it makes holds
each pool's default storage repository and no network, with half the pool's
vCPUs and memory and half the default storage's free space. **It applies
those only when it makes the set.** A set that is already there was made by
an earlier run, or changed since, and running setup again for a new token
leaves it as it is.

Changing it is its own flow, from the app: Machines → Hypervisors → the pool
→ Change what the fleet may use, a row on the pool's page (`manage.md`). The pools this phone keeps a token for are on the
Hypervisors page with every other hypervisor of yours ("One page", below),
written when it collects one, so a pool set up before the list existed
appears there once it is set up again. It is a job like setup, begun on a machine that
reaches the pool, with the admin sign-in sealed to that job's key, and it
needs that admin sign-in each time, because the limited token cannot widen
its own resource set and must not be able to.

1. **The sealed sign-in says `purpose: policy`**, inside the seal, so a
   coordinator cannot turn a policy change into a setup or the other way
   round. The phone sends it only to a machine whose `begin` said it can
   (`can: ["policy"]`); an older machine would take it for a whole setup.
2. **The machine signs in, reads the pool, and hands the phone its
   inventory**: the storage repositories a disk can go on (not an ISO
   library or a removable drive), with size, free space and whether they are
   shared; the networks, with their VLAN and which one is the way out now;
   the hosts' vCPUs and memory; and what the fleet may use today. Sealed to
   the phone's key under `fleetwright-xosetup-inventory/v1:<job>:<address>`,
   because a network map is not the coordinator's to read. The password is
   gone from the machine's memory as soon as it has signed in; the job holds
   the signed-in session, for at most ten minutes.
3. **The person chooses**: which storage and which networks, which of the
   pool's networks is the way out, and the limits. Sealed to the job's key under
   `fleetwright-xosetup-policy/v1:<job>:<address>`, phase `policy`.
4. **The machine checks the choice against what it showed**, because the
   phone's screen is not the bound: every id must be one the inventory
   listed, at least one storage repository, the way out a network it
   listed (one of the chosen networks, on a machine that predates
   `egress-any`), at least one vCPU, a GiB of memory and ten of disk, and at most
   what the hosts have and the chosen storage holds. A choice that fails is
   refused and the job goes on waiting. One that passes becomes the resource
   set (`resourceSet.set`, its storage, networks and limits), and the egress
   tag moves to the chosen network. Everything else the fleet put in the set
   stays: its machine images, its own machines, and its uplink, group and lab
   networks; and every image tagged as the fleet's goes back in if it is not
   there, because a phone keeping an image sends nothing about it. `resourceSet.set` replaces the list, and it used to be written
   with storage and networks alone, so a change that asked only for an Ubuntu
   image took the Debian one out, and the next machine from it was refused
   with "not enough permissions".

The key the inventory comes back to lives in the screen's memory and
nowhere else, so a screen that is rebuilt while the machine waits (an
Android phone turned, an app closed) can no longer open it, says so, and
offers Cancel. Cancelled, or left for ten minutes, it changes nothing.

**A policy job reports from Apply on.** Until then it is driven from a
screen that is open and waiting on the person, and it sends nothing. From
the apply step it may be building the edge router, minutes of download, so
it sends its progress as onboarding does, with `purpose: policy` beside it.
The coordinator holds those steps to `XOPOLICY_STEPS` and titles them as a
change to what the fleet may use ("What the fleet may use is changed"), not
a hypervisor added. The iPhone starts a Live Activity when the choice is
sent, marked as a policy change so it ends in those words; Android's ongoing
notification draws the same. A coordinator that predates `purpose` refuses
the policy steps and draws nothing, which is how it was.

Run against a real Xen Orchestra: the inventory opened with the phone's
key, the choice became the resource set's limits, and a setup run again
afterwards left them as they were. That Xen Orchestra has no pool behind it,
so the storage was a stand-in and no network was tagged; `tag.add` and
`tag.remove` are checked against the methods it lists, not a live network.

### The path it used last

A change of policy used to start from nothing every time: "Asking your
machines…", then the machine, then the certificate question, then the
sign-in. The phone now remembers where it worked.

- **The machine that got through**, by address, once a job on it has passed
  `sign-in`. The policy screen opens on that machine and asks nobody else.
  It takes that path only when the certificate needs no one's word (it
  checked out when the pool was set up) or has the person's kept word, below.
  Otherwise every machine is asked as before, and the remembered one is
  chosen from the answers when it is among them. If it refuses `begin`
  (switched off, gone from the fleet), every machine is asked at once and
  the reason stays on screen. If it fails at `connect`, Try again asks
  every machine and shows the certificate in full. The machine still holds
  the sign-in to the pinned certificate, so a server that changed fails
  with nothing sent to it.
- **The sign-in and the person's word for the certificate**, only when they
  turn on *Keep on this phone*:
  - **iOS:** a Keychain item per address that opens to Face ID or Touch ID
    and nothing else (`.biometryCurrentSet`, `WhenPasscodeSetThisDeviceOnly`,
    `XOSaved.swift`).
  - **Android:** encrypted under a Keystore key of its own that needs a
    strong fingerprint or face check for every use and is retired by a new
    enrolment (`XoSaved.kt`). It is not the fleet credential's key, which
    opens on a locked phone so a notification can be answered.
  - It is written only once the machine has signed in with it, so a mistyped
    password is never the one kept. A kept password that then fails at
    `sign-in` is forgotten, and the screen says so.
  - The acceptance is kept as the fingerprint that was accepted, or as
    "plain HTTP", so it stands for that certificate and no other. A server
    that answers with a different one is asked about in full.
  - Turning the switch off forgets it then.

**Face ID is the tap.** Once Face ID or a fingerprint has opened a kept
sign-in, the phone begins by itself as soon as a machine is chosen: at once
for the one that got through last time, or when the person taps one of
several. Asked for: *"After FaceID it should auto connect."* Begin still
sends only what was accepted, so a certificate that needs somebody's word
stops there and asks; a sign-in that was typed never starts anything by
itself.

The fleet never sees any of it. What leaves the phone is what always did:
the sign-in sealed to one job's key on one machine.

**The way out is where the edge router goes.** The policy's way out is the
network the edge OPNsense VM puts its WAN on, recorded as the
`fleetwright-egress` tag on that network. With *Build the edge router on it*
on, Apply builds the router there (["The uplink"](#the-uplink)); the phone
shows the machine's progress under "Applying what you chose", from the
download to the disk. The machine running the job needs nothing installed
for it: the image is unpacked with Node's own zstd.

### Through the phone

**No machine in the fleet can reach the pool: the phone's own network
carries the first minute.** A homelab's Xen Orchestra is often on a Wi-Fi or
a VPN the phone is on and no fleet machine is. When the probe reaches
nothing, the coordinator names a machine that can work through a phone (a
permanent one that speaks protocol 12), and only then does Add a hypervisor
offer **Try through this phone**.

```
machine ──relay frames──▶ coordinator ──WebSocket──▶ phone ──TCP──▶ Xen Orchestra
        └──────────────── TLS, opened by the machine, pinned ──────────────┘
```

1. **The phone looks first.** It reads the certificate at the address
   itself, over its own network, and stops if nothing answers over TLS. It
   says it cannot tell, rather than take a machine's word for a certificate.
2. **It opens a relay** (`GET /api/xosetup/relay`, a WebSocket). The relay is
   for one address, the one the person typed, and one machine. No frame
   names an address: for each connection the machine asks for, the phone
   opens plain TCP to that one address and pumps bytes both ways.
3. **The machine probes through it** (`xoprobe` with `relay`): one TLS
   handshake and one GET of `/signin`, over the relay, HTTPS only, and no
   `ssh-keyscan` beside it. The probe's look over SSH (["A pool without Xen
   Orchestra"](#a-pool-without-xen-orchestra)) would be the machine's own
   network answering, and that is the network that cannot reach the pool.
   The phone offers the machine only when it saw the certificate the phone
   saw. Over a relay the coordinator is on the probe's path, and could
   otherwise answer the handshake with a certificate of its own for the
   person to accept.
4. **The setup runs through it** (`xosetup begin` with `relay`). Every
   connection the job makes goes through the relay. The machine opens TLS
   over it and holds it to the pin (`src/fleet/host/xo-relay.js`, `connectXo`
   with `via`). The phone and the coordinator carry TLS records, with the
   sign-in and the token inside them. Neither can read them. Everything
   after that is the setup as it always was: the key check, the sealed
   sign-in, the steps, the token sealed back to the phone.

**The screen has to stay open.** A relay is the phone's socket. iOS suspends
an app's sockets in the background, and Android's screen closes the relay
when it goes, a rotation included. The screen says so while the setup runs.

**What bounds a relay** (`src/fleet/coordinator/relays.js`):

- **One person and one phone.** Only an admin's own device credential can
  open one. Only that device may name
  the relay in an intent.
- **One machine, chosen when it is opened.** Frames from any other machine
  are refused.
- **One probe, then one job.** The machine may open connections only while
  its probe is in flight or its job is bound to the relay, eight at most.
- **Fifteen minutes and 64 MiB**, then it is closed. It is also closed when
  the job ends (progress, a `status` that says so, or the machine's own
  `done`), when the phone or the machine leaves, and on any frame that is
  not the relay's.
- **HTTPS only.** Plain HTTP is refused through a phone by the coordinator
  and the machine. Over plain HTTP the phone and the coordinator could read
  the sign-in.
- **No install.** Installing Xen Orchestra (`deploy`) is SSH to the pool
  master and the installer's own downloads, which a relay does not carry.
  The machine refuses a `deploy` that names a relay before it makes
  anything, in words: installing Xen Orchestra needs a machine that reaches
  the pool. Neither phone offers it after an answer through the phone.
- **No gigabytes.** Building the edge router or a machine image uploads its
  disk to Xen Orchestra over HTTP connections a relay does not carry, and
  labs are interfaces on the edge router, which is built again with them.
  So a policy job through a phone refuses all three and goes on waiting for
  a choice without them. A policy job that makes the pool its own machine (A
  machine of its own) fits, where the pool already has a machine image. That
  machine then reaches Xen Orchestra itself, and holds the pool with the app
  closed.

**What has run, and what has not.** `test/relay-end-to-end.test.js` runs the
Node coordinator, a real sidecar and the suite's stand-in Xen Orchestra over
TLS with a pinned self-signed certificate, at a `.invalid` name only the
phone (played by the test) can resolve:

- the machine's own probe finds nothing;
- the probe through the phone sees the certificate the phone sees;
- the setup finishes and the token comes back sealed;
- the stand-in received the admin password, and every connection began with
  a TLS record;
- none of the password, the admin email, `session.signIn` or the token
  appears in the bytes the phone carried;
- an install through the phone is refused, the phone is asked to connect
  nowhere, and the relay closes.

`test/xo-deploy.test.js` holds the probe through a phone to one connection
and no `ssh-keyscan`, against the fake pool master's.

The Android relay compiles and its unit tests run. **Not run:** the Worker's
relay socket in workerd, the iPhone's relay (Swift compiles only in CI), and
either phone against a real Xen Orchestra.

### When a pool goes missing

Asked for: *"When Xen shows no pool, reconnecting all hosts usually fixes it.
Why don't we do it instead of me logging in?"* Xen Orchestra keeps one
connection to each pool master, and when a master restarts, moves or changes
its certificate that connection can stay disconnected, or stuck connecting,
while Xen Orchestra goes on answering and shows no pool. Nothing the fleet
makes or reaches on that pool works until somebody signs in as admin and
reconnects its servers. The fleet now notices, says so once, and the phone
does the signing in, with one tap and Face ID or a fingerprint.

**What a box notices.** Each box holding a pool's token already looks at Xen
Orchestra with it (["Machines from your pool"](#machines-from-your-pool)). It
now remembers, per token and in memory only, which pools those looks have
shown (`src/fleet/host/xo-pools.js`). A look that reaches Xen Orchestra and no
longer lists one of them starts a clock on it, and the health frame names it
in `missing` and carries `missingFor`: how long the longest has been gone, as
a duration, so the coordinator's clock need not agree with the box's. A look
that does not reach Xen Orchestra stops those clocks rather than count the
box's own outage as time a pool was gone. A pool not seen for a day is
forgotten, so one removed on purpose stops being news, and a box that
restarts forgets them all and learns the pools again from its next looks.

**What the coordinator calls lost.** It reads those frames only from a box
that may act for the pool's owner (`xoFor`, as for everything else in a
frame's `xo[]`), so a box another member enrolled cannot put a pool, and a
Reconnect button, on this person's phone. And only from a look that got an
answer: `reachable: false` is the box's network, and null is cannot tell;
neither says anything about the pool (C-5). A pool is lost when an answer
has had it missing for five minutes, or when Xen Orchestra has answered with
no pools at all for five minutes. A box that sees no pools and remembers none
sends no duration, so for that one the coordinator counts from the first
frame it saw it in. Five minutes because a master restarting for an update
is gone for a minute or two and back by itself, and saying so every time
would teach people to ignore the time it matters. An unreachable Xen
Orchestra is never this, and the words never say Xen Orchestra is down,
because it answered.

**Who is told, and how often.** The pool's owner and the fleet's admins, on
their phones, and in the event log the owner alone: `xo.pool-lost` is
recorded with the owner as its actor, so other members do not see it. Once
per person and address per hour, however many of their boxes hold the pool,
and no more than eight addresses per person in that hour, because the
addresses are a box's word and every push reaches the admins' phones as
well. The title is "xo.lan shows no pools", or "xo.lan no longer shows Home"
when one named pool is gone, and the body names the machine that saw it:
"Xen Orchestra at xo.lan answers `<machine>` but shows none of its pools.
Reconnecting its servers usually brings them back."

When a box that may act for the owner later sees pools there with nothing
missing, `xo.pool-back` is recorded and pushed once, titled "Pools back",
under the same name as the loss (`pool-lost-<address>`). Android draws both
itself under one id, so the recovery replaces the loss. On an iPhone it
replaces it where the push travels unsealed, whose `apns-collapse-id` is that
name; a sealed push carries no collapse id, so there "Pools back" arrives
beside it. As soon as a reconnect ends, however it ended, the box looks again
with the fleet's own token and sends a health frame, so the pools coming back
is reported by the eyes that reported them gone and not by what an admin
session happened to see.

**One tap.** On an admin's phone the loss carries the category
`fleet.pool.reconnect`, with one action, **Reconnect**, whoever's pool it is.
A member's phone gets the same words without it, their own pool included:
only an admin may run `xosetup`, so the button goes where it can be pressed,
and a member's lost pool reaches the admins who can bring it back. Reconnect opens the
app (iOS: `.foreground` and `.authenticationRequired`, so a locked phone is
unlocked first; Android: an activity PendingIntent, because the biometric
prompt needs a screen) into the reconnect for that address, starting from the
machine the push named, the one that saw the pools go. When the admin sign-in
was kept on the phone (["The path it used last"](#the-path-it-used-last)),
Face ID or a fingerprint opens it and the phone begins by itself, so the tap
and the face are the whole of it; otherwise it is typed. A tap on the body
opens the pool's page where this phone holds the pool, and Machines where it
does not.

The same reconnect is a row on the pool's page, **Reconnect its servers**,
for an admin, offered only once the page has loaded (directly or through one
of your machines) and shows no pool, or lacks a pool name the phone kept from
setup. A page that has not loaded has said nothing either way, so it offers
nothing (`manage.md`).

**What the machine does.** It is a job inside `xosetup`, begun as a policy
change is, whose sealed sign-in says `purpose: reconnect` beside a key the
phone made for the answer. Its steps are `XORECONNECT_STEPS`:

1. **Connect and sign in**, as setup does. The password is gone from the
   machine's memory once it has signed in, and an account that is not a Xen
   Orchestra admin is refused: "reconnecting its servers needs one".
2. **Servers.** `system.getMethodsInfo` must list `server.getAll`,
   `server.enable`, `server.disable` and `xo.getAllObjects`, or the job stops
   with nothing changed. Then `server.getAll`. A Xen Orchestra with no servers
   at all stops here too, also with nothing changed.
3. **Reconnect**, one server at a time, by what Xen Orchestra says of it. The
   reading of each call is xo-server's own `xo-mixins/xen-servers.mjs`, not a
   guess:

   | The server | What the job does | Said as |
   |---|---|---|
   | connected, with no error recorded | nothing | `left` |
   | turned off (`enabled` anything but true) | nothing: only a person turns a server off, and it is named on the phone as the reason | `skipped-disabled` |
   | disconnected | `server.enable`, asked again every two seconds for up to half a minute while Xen Orchestra answers `incorrect state` because an attempt of its own is still running | `enabled` |
   | connecting, connected with an error, or any status that is neither connected nor disconnected | `server.disable`, up to half a minute for it to reach disconnected, then `server.enable` whether it did or not, so a server this job turned off is not left off by it | `cycled` |
   | the pool master refuses the user name and password Xen Orchestra keeps for it (`SESSION_AUTHENTICATION_FAILED`), or the pool is already connected through another server (`PoolAlreadyConnected`) | said in words and not tried again, because Xen Orchestra does not retry those either | `failed` |

   Any other refusal is `failed` with Xen Orchestra's own words, and whether
   the server is now turned off is read back and said, with where to turn it
   on.
4. **Wait**, every five seconds for up to three minutes, until every server
   it touched is connected and Xen Orchestra lists a pool object for each
   connected server that names one.

**The bounds.** Ten minutes signed in as admin, then the session is closed
under whatever call is waiting. No server is begun with less than a minute
left, because a cycle turns the server off first and that minute is the room
to turn it on again, and a cycle is never cut short, by Cancel or by the
clock. Cancel is honoured between servers and while waiting. A server a
person turned off stays off. When every server was already connected with no
error, nothing is asked of Xen Orchestra, and the job says so and ends done.
The session, never the password, is all it holds, and it keeps nothing
afterwards.

**What comes back.** Each server's name and address, its status before and
at the last look, what was done to it and why it failed, and the pools the
admin session sees at the end, sealed to the phone's key under
`fleetwright-xosetup-reconnect/v1:<job>:<address>`: once, whichever way the
job ended after it read the servers, because a reconnect that failed is when
the person most needs to see which server and why. The key lives in the
screen's memory alone, so nothing comes back to a reconnect whose screen is
gone, and a screen whose answer does not open with its key says so. Both
phones draw the list however the job ended.

The coordinator relays counts and the address and nothing else: "Reconnecting
server 2 of 3.", "Waiting for the pools: 1 of 2 servers connected.", and at
the end "2 of 3 servers are connected again; Xen Orchestra at xo.lan shows 2
pools.", with a sentence for servers left turned off and one for servers that
could not be reconnected ("which and why are on your phone"). A job that
touched servers and did not see the pools come back within the three minutes
ends failed, in those words. The job reports from `servers` on with
`purpose: reconnect`; the coordinator holds it to `XORECONNECT_STEPS` and
titles it "Reconnecting Xen Orchestra’s servers", then "Pools back", "The
pools did not come back" or "Reconnecting cancelled". The iPhone starts a
Live Activity when the sign-in is sent, and Android draws the same in its
ongoing notification. An iPhone told the job is done while the pools it sees
are none says "Done, and Xen Orchestra still shows no pools" rather than
"Pools back".

**Setup and a policy change reconnect by themselves.** Asked for, over a
policy change that stopped at "this Xen Orchestra has no pool connected to it
yet": *"Run a reconnect if something fails."* Both are already signed in as
the admin a reconnect needs, so when their `inventory` step finds Xen
Orchestra answering with no pool, they do what the reconnect job does
(steps 3 and 4 above, with the same bounds), read the pool again, and go on
from there: the person's choice is offered, or the token is made, against
the pools that came back. The job's text says so while it runs ("Xen
Orchestra shows no pool, so its servers are being reconnected."), and its
summary begins "Xen Orchestra showed no pool, so 2 servers were reconnected
and it shows 2 pools." When the pools do not come back the job stops at
`inventory` saying what it found: servers already connected with nothing
behind them, servers left turned off, servers that could not be reconnected,
and any it may have left turned off and where to turn them on. These are
counts, as the coordinator carries them: a setup has no sealed answer for
server names, so which server and why is what **Reconnect its servers** on
the pool's page is for. A Xen Orchestra with no servers at all still says to
add a pool, and one without the server methods says it could not reconnect
from here, both with nothing changed. A cancel while reconnecting says how
many servers had been asked to reconnect, because that stands.

**An older machine is sent nothing it could open.** The phone seals a
reconnect only to a machine whose `begin` lists `reconnect-signin` in `can`,
checked when `begin` answers and again where the seal is made, and seals it
under a binding of its own (`xosetupReconnectSigninAad`) rather than the
setup's. An older machine ignores a purpose it does not know and would run
the sign-in as a whole setup, making a limited user, a resource set and a
token nobody asked for; `can` is not signed, so a coordinator could add the
word to an older machine's list, and the binding is what makes that useless:
the older machine cannot open the seal at all. A machine that lists
`reconnect` but not `reconnect-signin` is refused with a sentence saying to
update it. When the machine a push named is too old, the iPhone asks your
other machines instead; Android says so and asks for another machine that
reaches the pool. A machine that does open it runs it only as a reconnect,
and refuses a purpose it does not know before anything reaches Xen
Orchestra.

**A policy change's sign-in is bound the same way** since the seventh audit:
sealed under `xosetupPolicySigninAad`, only to a machine whose `can` lists
`policy-signin`, and opened there only as a policy change. A machine that
lists `policy` alone is told it is too old and sent nothing, so a phone with
this release changes no policy until the machine it asks has updated.

**Every server Xen Orchestra lists.** `server.getAll` is every pool master
Xen Orchestra is registered with, not only the pool the fleet uses, so the
job reconnects whichever of them is not connected, including pools outside
the fleet's resource set, as a person signing in to do it by hand would. It
turns on nothing a person turned off, and calls nothing but `server.enable`
and `server.disable`.

**What has run, and what has not.** `test/xo-setup.test.js` runs the job
against the suite's stand-in Xen Orchestra, which now answers
`server.getAll`, `server.enable` and `server.disable` the way xo-server's
source does: a server left, one enabled, one cycled and one turned off left
off; the two failures said and not retried; the three-minute wait; nothing
changed when everything was connected; a cancel while waiting; a job that
would outrun ten minutes stopping before a server it could not finish; and
the admin session closed at ten minutes. `test/xo-pools.test.js` holds the
box's `missing` and `missingFor`, and `test/pool-lost-coordinator.test.js`
the coordinator's five minutes, its once an hour, its eight per person and
the recovery, and `test/sidecar.test.js` the box looking again once a
reconnect ends. **Not run:** a real Xen Orchestra or pool, and either phone on
a device.

### When Xen Orchestra loses a pool

Asked for, about the push above: *"Has to be a better way, is this a known
issue? Can we patch Xen to auto reconnect?"* It is known, and Xen
Orchestra already retries: since July 2026 xo-server reconnects a server that
drops, waiting longer each time up to a minute
(`_xenServerAutoReconnect.mjs`). Reading that code rather than assuming it
left two gaps, and the push above is mostly the first:

- **A server stuck connecting.** When fetching a pool's events keeps failing,
  xo-server waits, forgets the pool and marks its server `connecting`. Its
  own retry only ever acts on `disconnected`, so nothing tries that server
  again and the pool stays gone until somebody presses Reconnect.
- **A Xen Orchestra older than that retry**, which leaves a dropped server
  `disconnected` for good.

So the fix runs inside Xen Orchestra, where it holds no token and no
password: **Fleetwright's reconnect watchdog**, an xo-server plugin in
`xo-plugin/xo-server-fleetwright-reconnect`. Once a minute it reads every
server Xen Orchestra is registered with, and:

- one `connecting` for ten minutes is disconnected and connected again, the
  same thing Reconnect does, and turned back on whatever happens, so it never
  leaves off a server a person had on. Ten minutes because a large pool's
  first fetch takes a minute or two;
- one `disconnected` for three minutes, past Xen Orchestra's own first quick
  retries, is connected. On a Xen Orchestra that has the retry, that one
  usually got there first;
- each try on a server doubles the wait before the next, up to half an hour,
  so a pool master that is really down is not asked every minute for a day.
  A server that comes back starts again from the short wait.

It leaves alone what Xen Orchestra and Reconnect leave alone: a server a
person turned off stays off, and a server whose master refuses the password
Xen Orchestra keeps for it is named once in xo-server's log and left for a
person, because trying again cannot help and hammers the host with a wrong
password. A server Xen Orchestra turned away because another server already
holds its pool is different, and was asked for by someone whose pool master
answers on two addresses by turns, so they listed it twice: Xen Orchestra
never retries that server (the refusal ends its loop), so when the host
moved and the first server dropped, nothing tried the second and the pool
stayed gone until Reconnect. The watchdog now lets such a server stand by
while the one holding its pool is connected, said once in the log, and
connects it after the usual grace once that one is not. Which server holds
the pool is read from the refusal itself, which names it; a refusal that
names nothing is left alone as before, since guessing would set two servers
against each other. The push above still comes when a pool stays gone for five
minutes; with the watchdog that mostly means one of those, or a master that
is down.

**The push says which case it is, and where the answer came from.** The
box that sees a pool go holds the fleet's limited token and cannot list
plugins, but setup, signed in as admin for a minute, learns whether the
watchdog is on that Xen Orchestra and the Add-watchdog job knows it put it
on the disk, so each says so in its status (`watchdog`: `loaded`, `absent`
or `added`) and the coordinator keeps the answer by owner and address, in
storage of its own because it outlives both the setup and the hour. Where
setup loaded it or the job added it, the push adds that the watchdog should
bring the pool back by itself within a few minutes and what it is when that
does not happen; where setup found none, that nothing will try on its own
and that Reconnect and Add the reconnect watchdog are both on the pool's
page; and where no job has looked, the sentence it always had, with
"should" for `added` as for `loaded` because the job never saw the plugin
load and setup saw it the day it ran.

**Built into every Xen Orchestra Fleetwright installs.** The deploy puts the
plugin beside the installer's own update plugin and names both in
`BUNDLED_PLUGINS` (`installerConfig` in `src/fleet/host/xo-deploy.js`), so
each build, and each update the update plugin makes, carries it. The
configuration ends in `return 0`: the deploy script appends a
`BUNDLED_PLUGINS` naming only its update plugin, the file is read with
`source`, and without the `return` that line would replace ours. The plugin
has no settings, so xo-server loads it the first time it sees it, and setup's
last step loads it and keeps it loading as well, saying whether it is there:
"It reconnects a pool it loses by itself", or that it is not on this Xen
Orchestra, so a pool it loses waits for Reconnect.

**On a Xen Orchestra installed without it**, one installed by a Fleetwright
from before it or from source some other way, there are two ways in.

*From the app, through the pool master.* Asked for, about one with no shell
on it: *"There has to be a way to install the watchdog via the app."* Xen
Orchestra's API can load a plugin and cannot install one, and one Fleetwright
installed has no login (the `xo` account's key is one nobody holds). What
does reach inside it is the pool master that runs its VM, with the root
password the phone already seals for an install. So `xosetup` has a phase
`watchdog` (XOWATCHDOG_STEPS, `src/fleet/host/xo-watchdog.js`), begun and
pinned as an install is: the pool master's SSH host key compared, the job's
key signed under its own context (`xowatchdog-key`), and the root password
and Xen Orchestra's address sealed under their own name
(`xowatchdogAad`), so a root password sealed for this can never be opened
as an install's, which would also make a VM. Then:

1. **reach** the pool master, held to that key, the password used once; the
   scan for the key is made again as an install's is (step 5 above), and a
   master that turned the connection away is said in ssh-keyscan's words;
2. **find** Xen Orchestra's VM by the address it answers on, as its guest
   agent reports it, or by the name an install gives it when it is stopped
   and exactly one VM has it; its system disk; and that the pool master can
   open that disk at all (not on storage local to another host). Two VMs
   that could be it are refused;
3. **stop** it with a clean shutdown, never a forced one. A VM protected
   from shutdown has that lifted first (below);
4. **add**: the disk plugged into the pool master's own domain, its
   partitions waited for (the kernel and udev make them a moment after the
   disk, and a search that began at once found the disk alone and said no
   filesystem held Xen Orchestra), the
   filesystem holding `/opt/xo` found by mounting each read-only first, then
   mounted for writing, and `add-reconnect-watchdog.sh --no-restart` run
   inside it with `chroot`, with `/dev` and `/proc` bound in. The same script
   a person runs from a shell, so it writes what that would and nothing
   else. Unmounted, unplugged and the VBD destroyed by a trap, however it
   went. When none holds it, what each one was is said: no filesystem, its
   type (an `LVM2_member` is a disk of LVM, whose volumes this does not open),
   one that would not open with mount's words, or one with no `/opt/xo`.
   Xen Orchestra is known by the link `/opt/xo/xo-server`, by
   `/opt/xo/xo-builds`, or by `/opt/xo-installer`, where Fleetwright's install
   and the fork's `xo-remote-deploy.sh` both put the installer. The link is
   absolute, so it is tested as a link and never followed: followed on the
   pool master it points at nothing, and the prebuilt image `xo-vm-import.sh`
   brings, whose installer is in `/opt/XenOrchestraInstallerUpdater`, was
   said to hold no Xen Orchestra;
5. **start** it again if it was running, and wait up to five minutes for Xen
   Orchestra to answer. One that was off is left off, with the watchdog on
   its disk. When the add script found an installer that does not build
   plugins in, as that image's does not, the last sentence says Xen
   Orchestra's next update drops the watchdog and that it is added again
   after updating.

On Android it is **Add the reconnect watchdog**, an admin's row on the pool's
page (`XoWatchdogSheet.kt`): the pool master's address, filled in from the
record an install kept, else from the addresses setup read off the pool for
its master (`masters`, which the pool's page shows), and typed only when the
record has neither; a machine that reaches it over
SSH, its host key compared as an install's is, a sentence saying Xen
Orchestra goes away for a minute or two, and the root password. The address
the phone keeps the pool under is sealed beside it, and is how the machine
finds the VM. The steps follow on the screen and in the ongoing
notification, and the end is the machine's own sentence.

A VM this job stopped is started again on every way out, cancel included,
before the connection that can start it closes, and the job's last words say
whether it was. Xen Orchestra is unavailable for the minute or two this
takes. The pool master's kernel is old (4.19 on XCP-ng 8.3); the filesystem
of Debian 13's cloud image, which an install uses, has no feature it refuses
to write (its superblock was read for this), and one that has is refused
before anything is written, with the VM started again.

*A VM protected from shutdown.* Xen Orchestra's "Protect from accidental
shutdown", on the VM's Advanced tab, sets its `blocked_operations`, and XAPI
then refuses a clean shutdown (OPERATION_BLOCKED). Seen from a phone, with
the job going on to start a VM that had never stopped and calling it "shut
down and did not start again". Asked, when it was: lift it for the add and
put it back. **find** reads the blocks on the three operations the job runs
(`clean_shutdown`, `shutdown` and `start`, `LIFTED_OPS`) and changes nothing;
**stop** keeps them, then removes those keys and no others; and **start**,
and every other way out of the job, sets each back with the value it had.
The last sentence says it is on again, or, if putting it back failed, says
so and where to turn it on. A machine that does this answers `begin` with
`watchdog-unprotect` in `can`, and both phones say it while the key is
compared, before the root password is sent: *"If its VM is protected from
shutdown, that is turned off for this and turned back on after."* An older
machine stops at the shutdown.

A shutdown that is refused, for that or any reason, leaves the VM running,
and the job no longer starts it: the start asks its power state first, and
the words say it is running, as it was.

On the iPhone it is **Add the reconnect watchdog**, an admin's row on the
pool's page (`AddWatchdogView.swift`): the pool master's address, filled in
as on Android;
a machine that reaches it over SSH, found with the same probe an install
uses; its host key compared; the root password; and what will happen said
before the button. The phone checks the job's key under `xowatchdog-key`
before it seals anything, and Xen Orchestra's address in the seal is the one
the phone has saved for the pool. The steps then show on the screen and the
Lock Screen as a watchdog's, and the machine's last sentence is the result.

**Why a machine could not reach it, beside its name.** Asked for, after
"Couldn't reach 192.168.1.128 over SSH" from machines that reached the same
address over HTTPS: *"Not all machines reach it but one has to."* The box
knew whether the pool master's SSH server turned it away or never answered,
and sent only no. It now sends ssh-keyscan's own words beside a no
("connect to host 192.168.1.128 port 22: Connection refused"), or how long it
listened ("nothing answered in 5 seconds"), the coordinator passes them on
as one line of at most 160 characters (`narrowSsh`), and both phones list
every machine that could not reach it, not tappable, with "Unreachable:" and
those words. Refused is a server that is up and will not talk to that
machine; silence is one that is off, or a network in between that drops
port 22. A machine that could not check, or is too old to say, is named in
the sentence above the list, as before. The same rows are on Install Xen
Orchestra and on Proxmox VE through a machine, which ask the same question.
The probe's own sentence, which the fleet's tools print, now says the SSH
half after the HTTPS one.

**Why the pool master's address and not Xen Orchestra's.** Asked for it, the
obvious address to type is Xen Orchestra's, and a machine that finds Xen
Orchestra at an address does not look for SSH there. Every machine then came
back with nothing to say about SSH, and both phones read that as machines
needing an update. They now say that the address is Xen Orchestra itself and
ask for the XCP-ng host its VM runs on. The field used to be empty for every
Xen Orchestra Fleetwright did not install, which is the case this is for,
because only an install's record names the address it began with; it is now
filled from what setup read off the pool for its master when the record has
that.

*From a shell on that machine*, as root, from a copy of `xo-plugin`:

```sh
scp -r xo-plugin root@<xen orchestra>:/root/
ssh root@<xen orchestra> bash /root/xo-plugin/add-reconnect-watchdog.sh
```

It copies the plugin into the running build; where the installer builds
bundled plugins in, it puts it beside the installer too and adds it to what
`xo-install.cfg` already names, so updates keep it; and it restarts
xo-server, which connects every enabled server as it starts, so a pool lost
right now comes back with it. Where the installer has no bundled plugins it
says that the next update leaves the watchdog out.

**What has run, and what has not.** `test/xo-reconnect-plugin.test.js` drives
the plugin against a stand-in that keeps xo-server's rules (connect refuses
anything not `disconnected`, disconnect turns `enabled` off): a stuck server
cycled and left on even when the cycle fails, a disconnected one connected
after the grace, a disabled one untouched, a refused password said once, the
waits growing to half an hour and starting again after a recovery. It also
runs the script on a stand-in machine, as root only: an older install given
it now and for later builds, once; a current one left as it was; a wrong
directory refused with nothing changed. `test/xo-deploy.test.js` checks the
plugin reaches the installer and that the configuration still names it once
the deploy script's own line is appended, and `test/xo-setup.test.js` that
setup loads it. `test/xo-watchdog.test.js` runs the way in through the pool
master against a stand-in for its own domain that keeps XAPI's rules (a disk
opened there only while its VM is off, a VM started only once its disk is
given back): the VM found by address and by name and refused when it is not
certain, the files the script is handed, the disk given back when the
filesystem will not open for writing or the script refuses, the VM started
again and said to be, one that will not start named, one that was off left
off, and an install's sealed password not opened as this.
`test/xosetup-coordinator.test.js` holds the phase's placement and its
progress. **Run on a real one** on 23 Oct 2026, from a shell: the script on
a Xen Orchestra a Fleetwright install made before the watchdog (Debian 13,
built 21 Oct), which added it to the build and to `xo-install.cfg`, and
xo-server registering it the first time it started. **Not run:** a real pool
master opening a VM's disk, or a real pool being lost and found.

### When a host or its storage drops

Asked for: *"Just like we have the reconnect watchdog for pools have
watchdog for hosts followed by sr[s]"*, and, given the choice, a stuck host
enabled again (one a person put in maintenance mode left alone), *"reconnect
a host in a pool plus reconnect a storage repo"*, and for storage *"Both,
and a button too"*: it reconnects by itself, a push says so when that does
not work, and the storage's page has a button. Three parts, the same three
as for a pool.

**The watchdog, inside Xen Orchestra.** Version 1.2.0 of the same plugin
(`xo-plugin/xo-server-fleetwright-reconnect`), after the servers on the same
one-minute look, with the same backoff (each try doubles the wait, to half
an hour, and a recovery starts it again):

- *A host that came back disabled* is enabled (`host.enable`) once it has
  been running and disabled for ten minutes, and only when the plugin saw it
  enabled before it went away (not running) or restarted (its toolstack's
  start time grew). Xen Orchestra's maintenance mode writes no flag of its
  own (it is a disable and an evacuation), so history is the only way to
  tell a stuck host from one in maintenance: a host that was disabled before
  it went away is a person's choice and is left alone, through a reboot too.
  An xo-server that has just started has no history, and touches no host.
  XAPI enables a host disabled for maintenance by itself when it restarts;
  this is for one that comes back and stays disabled.
- *A storage connection that is down on a live host* (a PBD not attached,
  its host running) is plugged in (`PBD.plug`) once it has stayed so for
  three minutes, a host still booting being given the time to plug its own.
  Left alone, each said once in xo-server's log: storage in Xen Orchestra's
  maintenance mode; a storage or host tagged `fleetwright-no-reconnect`,
  which is the way to say "I meant it"; and a connection the plugin saw go
  from plugged to unplugged while its host stayed up and did not restart,
  which a person or XAPI did on purpose. It never unplugs anything.

Of a PBD it reads `id`, `attached`, `host` and `SR` and nothing else: Xen
Orchestra hands a PBD's `device_config` to anybody who can see it, and an
iSCSI CHAP secret there is not masked. Nothing in this feature, on any
layer, reads, keeps, logs, sends, seals or shows it, and the tests read
every path with a secret planted there.

**Getting it onto a Xen Orchestra that has the watchdog already.** A Xen
Orchestra Fleetwright installs builds the plugin from the installer's copy,
which is the version it was installed with. Run **Add the reconnect
watchdog** again: the job replaces the plugin in the running build and the
installer's copy alike, so every later update keeps 1.2.0. Until then that
Xen Orchestra reconnects its servers and not its hosts or storage.

**The push.** A box holding a pool's token now reads storage too: each
storage it can see and that storage's connections, which the fleet's limited
user can see for storage in its resource set (and not the hosts). Storage
with a connection not attached is reported in the health frame
(`storage: [{ id, name, out, of }]`, `storageFor`), counted from the first
look that found it so; storage whose connections the token cannot all see,
or in maintenance mode, is cannot tell and not reported. The coordinator
reads it as it reads a missing pool (only from a box that may act for the
owner, only from a look that got an answer), and after **fifteen minutes**,
longer than the watchdog's three and its first tries, records
`xo.storage-lost` and pushes it to the owner and the admins: "nfs-iso is
disconnected", "Xen Orchestra at xo.lan has not had nfs-iso connected on 1
of its 3 hosts for 15 minutes, as `<machine>` sees it. Reconnect plugs it in
again." Once per person, address and storage an hour, at most eight an hour
for a person, with Reconnect (`fleet.pool.reconnect`) on an admin's phone.
"Storage back" follows once, from a box that saw it out and in a look where
every pool shows, under the same name, so Android replaces the loss. The
push never says the watchdog will fix it, because a Xen Orchestra with an
older watchdog will not.

**Reconnect, now servers and then storage.** The Reconnect job
(`XORECONNECT_STEPS`) gains a last step, `storage`: with the admin session,
once the pools are back, each connection not attached on a running host of
storage not in maintenance mode is plugged in, one at a time, with
`pbd.connect`. It never enables or disables a host (a person may be in the
middle of maintenance) and never unplugs. What it did with each is sealed to
the phone beside the servers (`storage: [{ sr, host, action, error }]`,
`plugged`, `failed`, `left-host-down`, `left-maintenance`), and the
coordinator relays counts: "1 storage connection was plugged in again." A
machine that can lists `reconnect-storage` in what `begin` says it can.

**On the phones.** A storage's row and page say "not connected on 1 of 3
hosts" in the attention colour when its connections are listed and some are
not attached, and nothing new when they are all attached or not all listed.
For an admin, that storage's page offers **Reconnect its storage**, which
opens the Reconnect flow for the pool; so does the push's Reconnect. Opened
for storage, a machine that does not list `reconnect-storage` is told so
before anything is sealed ("`<machine>` can reconnect servers but not
storage yet. Update it, or choose another."). The result lists each
connection under Storage: plugged in again, could not be plugged in and
why, or left because its host is down or the storage is in maintenance mode.

**What has run, and what has not.** `test/xo-reconnect-plugin.test.js` runs
the plugin against a stand-in with xo-server's rules for hosts, storage and
connections: the ten minutes, maintenance kept through a reboot, the three
minutes, the tag, a deliberate unplug, the backoff, and no `device_config`
read. `test/xo-pools.test.js` holds the box's report, `test/xo-setup.test.js`
the job's step, `test/pool-lost-coordinator.test.js` the push, its fifteen
minutes, its hour and its recovery, and the apps' tests the rows, the
button, the refusal and the words. **Not run:** a real Xen Orchestra, host
or storage, and either phone on a device.

### Next: a pool's first machine image

What is left here, with everything above it built:

- **One image cache.** "A pool without Xen Orchestra" caches the cloud image
  on the storage repository; the templates and the pool's own machine still
  download their own. The same cache could serve all three.
- **A pool's first machine image through the phone.** A pool that has none
  cannot be given its own machine through a relay, because the image is a
  disk of gigabytes. Xen Orchestra fetching the cloud image itself, or the
  pool master doing it over SSH as `xo-remote-deploy.sh` does, would let
  that first minute make the pool's own machine there too.

### Without any host yet

One line on the pool master's console, which shows a pin minted in the app
for it:

```sh
curl -fsSL https://<coordinator>/xcp-ng | bash -s -- <pin>
```

It runs there with `xe`, which needs no credential at all. It is the path for
a fleet whose first machine is the pool.

### What the script does, in order

Each step finds its object by the `fleetwright` tag before making one, so the
script can be run again after a failure, or to repair, and does only what is
missing:

1. **Xen Orchestra**, if there is none: deploy it (built, "A pool without Xen
   Orchestra").
2. **The `fleetwright` user**, a password nobody sees, its **resource set**
   (the templates, networks and storage it may use, and quotas sized from
   what the pool has free), its ACL, and a token for it.
3. **`fleetwright-uplink`**, and the **edge router** in front of it.
4. **The templates**, as above.
5. **The hypervisor host VM**, cloned from the Debian template with
   cloud-init carrying a single-use enrolment pin for a **permanent** host.
   It joins the fleet by itself.
6. **The token goes to that host only**, as a vault item granted to it, so
   it is never on a disk outside that VM and never in cloud-init.
7. **The admin credential is dropped.** From here the fleet holds only the
   limited user's token, on one VM.

Xen Orchestra itself, when the script deployed it, is a separate VM from the
hypervisor host on purpose: its admin account must not sit beside the token
whose whole point is being less than admin.

The app shows each step as it runs and what failed if one did, with "Try
again" re-running the script from where it stopped.

### Removing it

Machines → the pool → Remove: every VM, network and template tagged
`fleetwright`, the user, its resource set and its token, the hypervisor host
retired. It needs the admin credential again, for the same reason onboarding
did, and keeps nothing it did not make.

## What this does not do

- **A machine from your pool is not a long-lived session host.** It is a
  temporary host with a clock, like a runner. The long-lived one is a
  lasting machine ("A lasting machine"), which joins as a permanent box and
  is made and deleted only by its hypervisor's owner, signed.
- **It does not trust the guest.** A session is root in its VM and can do
  anything the VM's networks allow; the bound is the uplink and the resource
  set, not anything inside the guest.
- **It does not inspect traffic for you.** It gives a session a router to
  inspect traffic with. What it looks for is the task. A machine's page shows
  how much it sent and received, as the hypervisor counted it, and not what
  or where.
