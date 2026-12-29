# Changelog

**Written for the people who install this, not generated from commit
subjects.** A tester reads "What to Test" on a phone; a `feat(mcp): add profile
param` list tells them nothing they can act on. The commit bodies in `git log`
are where the reasoning lives and they are far too long for a release note —
these are the two or three sentences somebody needs before opening the app.

The top section is the version the apps are built at, and
`test/version.test.js` refuses a release where those disagree.
`scripts/release-notes.mjs` reads this file, so what is written here is what
reaches TestFlight, Play, the App Store and the GitHub release. The App Store
gets the first 4,000 characters of the top section, and App Review rejects
those for naming Android, so `test/store-listing.test.js` refuses Android in
them, and in the first 4,000 of Next.

## Next

Not in a release yet. This section moves under the next version's heading
when that version is cut.

- **You can send a running session a message.** Its page has a message field
  now, where there was only Remote Control: what you write is typed into the
  session as its next instructions. If it is working, the message waits and
  is typed when it is back at its prompt, and you can choose to interrupt it
  first. Nothing is ever typed into a question it is asking. The field shows
  only on sessions that are yours; an admin can read and stop somebody
  else's session and cannot type into it. A message that waits longer than a
  day, or whose session stops, is dropped, and you are told. Agents get the
  same as `fleet_send`, and on a machine that takes only what you signed, an
  MCP client needs its own switch first: You, Delegations, "Send messages to
  my sessions". Machines need updating to take one, and say so until then.

- **An agent is told when what it asked the fleet for is done.** An MCP
  client that takes MCP tasks, such as Claude Code in a terminal, gets a
  handle back when a message to a session has to wait, when a session it
  started goes to work, or when it hands work on, and when that ends the
  client starts a turn of its own with the result: the message was typed or
  dropped, the session is back at its prompt, is asking something, ended or
  failed. Nobody has to ask, and `fleet_await` still works for every other
  client. Only you can follow your own MCP tasks, and a message's never
  carries its words. The fleet's MCP servers speak MCP's newest revision
  now, beside the older one, which is answered exactly as before. Machines
  need updating before a waiting message can be followed.

- **Checkpoint commits: a session's work pushed to a branch while it runs.**
  New session has a *Checkpoints* section: choose how often (5, 15, 30
  minutes or an hour) and name a branch, and the machine commits whatever
  changed in the session's git checkout and pushes it to that branch of the
  same repository, on that interval and once more when the session is
  stopped. It is for work on a machine that ends: a temporary machine takes
  everything on it when it goes, and this is what is left. It never pushes to
  main, master, gh-pages or the repository's default branch, never
  overwrites commits that are not the session's, and leaves files that look
  like credentials (`.env`, `*.pem`, `id_rsa` and the like) out, saying
  which. A public repository is refused unless you turn on *Allow a public
  repository* for that start, because anyone can read what is pushed there.
  The session's page says when the last one was pushed and to where, or why
  it was not, and you are told once when they stop getting through. Over
  MCP, `fleet_start` takes `checkpoint: { every: "15m", branch:
  "cloud-work" }`. Needs the machine, the fleet and the app at protocol 35,
  and git on the machine; it is not offered toward a Windows machine.
- **A machine's sessions no longer reach its own network unless whoever
  runs it says so.** Behind the egress limit, a site whose name leads to the
  machine's LAN, its Tailscale or carrier-grade NAT addresses, or IPv6 local
  addresses is now refused, even a site allowed by name: a session could ask
  its person to allow a name that pointed at their router. **This can break
  a box that reached a registry or a service on its LAN through a listed
  name.** The refusal says "on this machine's own network", and so do the
  notification and the site's row under *Sites reached*, rather than the
  list; the hub's log says it once. To let sessions reach it again, whoever
  runs the machine turns on *Sessions may reach this network* on its page in
  the app, which asks first and is signed on their phone. Needs the machine,
  the fleet and the app at protocol 33; a machine before it changes nothing.
- **A machine that stays, made from the phone on your own hypervisor.** A
  Proxmox VE cluster's or Xen Orchestra pool's page now has *Lasting
  machines*: *Make a lasting machine* makes a VM with nested virtualization
  on, which joins your fleet like a machine you set up yourself, with the
  sandbox, and stays until you delete it there. It is offered only where it
  can work, and otherwise the page says why, with the commands to turn
  nested virtualization on at a Proxmox VE node. Each machine's page now says
  whether it can run microVMs, measured on the machine itself, and the
  installer gives its service user `/dev/kvm` where there is one. Signed on
  your phone, for your own hypervisor only. Experimental on XCP-ng.

- **`fleetwright <command> --help` says what the command does, and does
  nothing else.** `fleetwright update ?` and `fleetwright update --help` were
  read as `fleetwright update`, and on a box with a release waiting they
  installed it. Now `--help`, `-h` or `?` after any command prints what it
  takes, and a flag or a word the command does not take is refused with the
  same, with nothing changed. A label taken off a machine from the app now
  comes off: its `-gpu` was read as a flag, and the app was shown the list.
- **`fleetwright update --restart` after an update says what it does with the
  release already there.** It reads "main-1517 is already on disk, so nothing
  was downloaded again; this restarts onto it from main-1507". A hub from before
  #2127 downloaded and installed the same release a second time and said
  "Installed" again.
- **The installer no longer says to start the sidecar a moment before it
  starts it.** Joining with the line printed "The sidecar is not running" and
  the command to start it, then "fleetwright-sidecar running". On the run that
  starts the services it says nothing there; a run that starts nothing still
  names the command.
- **A Mac whose only node is its own account's is offered Node from
  nodejs.org, for root to run.** The line installed Homebrew's node as the
  administrator, then warned that root was running a node that account could
  replace, and the root half of every update from the app refused to run. Run
  from a Terminal, it now asks "Install Node 26.15.0 from nodejs.org for root
  to run?", and on yes installs Node's own package after checking its SHA-256
  against this release and its Developer ID signature. A Mac installed with
  the warning heals by running the line again with `-s -- --repair` after
  `/bin/sh`, which the warning now says.
- **`fleetwright doctor` on a machine the fleet's vaults serve fails only when
  no session can run there.** Its line for a Claude account says how many
  people's vaults give the machine a login and whose, and before anybody has,
  it names the steps in the app and who has approved the machine so far. It no
  longer asks for `FLEETWRIGHT_OPERATOR` there: that variable is only for
  sessions started from the machine's own command line, and is now a note under
  the line once such a session could run.
- **An answer button answers only a notification your phone can check as your
  fleet's.** Anything holding our push credentials, the push relay first among
  them, could send a phone a notification with answer buttons on it, and a
  press answered with whatever prompt id and digits that notification named. A
  phone that has no push key was sent those in the clear, so they could be read
  on the way. Now a press answers only a notification that opened under the
  phone's own key, in the words that key opened, with everything the answer
  sends taken from inside it, on both phones. Any other press sends nothing,
  says *"This notification could not be checked as your fleet's, so nothing
  was answered. Open the app to answer."*, and opens the app. Both phones now
  ask for an unlock before either button; the iPhone already did. An iPhone
  still shows the buttons of a forged notification; pressing one is refused.
  (`docs/security.md` G15.)
- **A phone with no push key has no answer buttons.** That is a phone whose
  system is too old to make a push key, an iPhone whose keychain would not
  keep a key, and an app from before encryption. It still gets the question,
  and a tap opens the app to answer
  it there. This is on purpose: the prompt id and the digits are what a
  forged notification needed, and they no longer travel unsealed.
- **A machine can join with nobody there.** Machines › Add a machine › Set
  up a machine later makes a join token for one new machine, by the name you
  give it, for an hour, a day or a week, with the install command and its
  cloud-init beside it to copy. The machine joins once, by itself, from the
  command, cloud-init at first boot or a deb preseed, and keeps asking until
  your fleet answers. A token used a second time takes the first machine back
  out and says so. To test: make one for a new VM, put the cloud-init in its
  user data, boot it, and watch it appear under Machines.
- **`fleetwright doctor` on a box with no Claude login names the step in
  the app.** Its line "a Claude account to run sessions as" led with
  `FLEETWRIGHT_OPERATOR`, and a box's owner took that as the fix. It now
  says what `fleetwright-sidecar doctor` says: keep your Claude login under
  You › Credentials, then approve this machine under Machines, with its Key
  to compare when doctor can read it. What the box's own command line runs
  as comes after, as a note about that command line only.
- **`fleetwright update` names the command that applies it.** An update
  that did not restart ended *restart to apply it*, and named no service and
  no command. It now says which release the box runs until
  `fleetwright update --restart` (`/update --restart` in chat), which runs
  the release's installer for what root owns and restarts the services,
  with sessions left running. Running `fleetwright update` again no longer
  downloads and installs the same release a second time. Run as root,
  `fleetwright doctor` asks about the release the hub has rather than root's
  own copy, names `fleetwright update --restart` to take one, and shows the
  service's working directory rather than root's.
- **`fleetwright update --restart` on a box already up to date brings the
  sidecar level too.** It restarted the services and said the sidecar
  followed, but on Linux the sidecar runs root's own copy of a release, and
  a restart left that copy where it was: one box's sidecar stayed on v0.4.16
  under a hub on main-1507. The restart now runs the release's installer
  first, as an update does, which is what moves root's copy. A box without
  the update helper still restarts, and says that its sidecar stays on the
  copy it has.
- **Behind an egress allowlist, plain HTTP is refused unless you list the
  site for it.** The proxy is now Fleetwright's own, in place of tinyproxy,
  which forwarded a plain `http://` request to any site on the list. List
  the sites sessions may still reach over plain HTTP in
  `FLEETWRIGHT_SANDBOX_EGRESS_ALLOW_HTTP`; a session image that installs
  Debian's packages needs `deb.debian.org` there. The proxy now holds no
  capability, never connects a listed name to loopback, link-local or any
  person's own network, and prints a line for every request it refuses
  (`podman logs agent-egress-proxy-<tag>`). Each person's proxy is replaced
  at their next launch, at the same address, so their running sessions'
  open connections drop once. A machine that cannot build the new proxy
  image refuses launches behind the allowlist until it can.
- **Invitations now come from invites@fltwrt.com.** They came from
  invites@fleet.thetech.network. A mail filter or contact that matched the
  old sender needs the new one; an invitation already sent still works.
- **A machine can watch where its sessions go before it limits them.**
  `FLEETWRIGHT_SANDBOX_EGRESS=observe` puts sessions through the same
  proxy as the allowlist, with the same lists, and lets through what a
  list would refuse, writing down why. Behind either, a machine's page
  now has *Sites reached*: which sites each person's sessions asked for,
  which were blocked or would be, and why, with the line to add on the
  machine to allow one. You see your own sessions' sites; whoever runs
  the machine sees everybody's. A session's page says how many it
  reached. The record is kept on the machine for 30 days and never stored
  by the fleet (`docs/egress.md`, "What is recorded"; `docs/security.md`
  G20). A changed list is now read by the running proxy, so adding an
  engine no longer drops a person's open connections. A machine that
  cannot build the new proxy image refuses launches under `observe`, and
  under the allowlist limits as before and records nothing, which its page
  says. Needs the phones and the machine at protocol 30.
- **A blocked site can be allowed from the phone.** A site's page, under
  *Sites reached*, now has *Allow for my sessions*, and for whoever runs the
  machine *Allow for everyone on* it. Each asks once more, saying what it
  opens, and goes signed by your phone for that one request: never under a
  delegation, never unsigned, whatever the machine takes otherwise. Sessions
  already running reach the site within a few seconds and keep every
  connection they hold; *Stop allowing* takes it off and closes its
  connections. The Sites page lists everything allowed from a phone on that
  machine. A session refused a site tells its person once an hour, with the
  site only in a notification sealed to their phone; the feed says only
  that it happened (`docs/egress.md`, "Allowing a site from the phone";
  `docs/security.md` G21). A machine from before says how to allow the site
  on the machine instead. Needs the phones and the machine at protocol 31.
- **A session stopped at Claude Code's new "Trust this folder?" question is
  noticed.** Claude Code reworded it, so on a machine that had updated, such a
  session waited and nobody was told.

## 0.4.17 — 2026-12-14

**Proxmox VE can be set up and used from the phone, every screen is on one
design, everyone can run Codex and OpenCode, and a fleet can have an
organization of people and agents with tasks of their own. The install line
now puts Node on a box itself, and gives a box with only root an account to
run as.**

- **The install line sets up Node itself, and a box with only root gets an
  account to run as.** On Debian 13 the line used to install the
  distribution's node 20, refuse it as too old and send you to a second
  command. It now installs the distribution's `nodejs` only when that is 24
  or newer, and otherwise Node's own build, checked against nodejs.org, into
  `/usr/local`, where only root can change it. Run from root's own shell on
  Linux, as in a fresh LXC container, it prints *made the account
  fleetwright to run this box as* and runs the box as `fleetwright`, where
  every session used to run as root; a box already installed as root keeps
  root. A box the old `/prereq` set up with nvm gets this Node on its next
  update, and that update's repair no longer stops. And a box installing
  from a second fleet is sent to that fleet's own line, not the first one's.

- **Both phones and the console are on one design, and only what is asking
  you is a card.** A session with a question up, a machine that needs a look
  or has stopped reporting, an approval waiting on you: those are cards.
  Every calm session and machine is a row with its name and its state in
  words. Every other screen is built from the same rows, headings and
  buttons, and the console now lists what needs you first and an asking
  session once. Where something is wrong, its row says so in a word, with
  the fleet's own sentence under Details.
- **Stop and Resume are on the session's page now, not in the list.** The
  list's only buttons are the answers to a question, so stopping a session
  is two taps where it was one. On its page the session's screen fills the
  page, and the bottom edge holds the way to reply: the answers when it is
  asking, Remote Control while it runs, Resume once it has stopped.
- **You › GitHub says whether this phone's key is listed.** Your machines
  check what a phone signs against the keys listed for you. A phone used to
  list its own only on its way to sending a machine a command, and said
  nothing when that failed, so turning operator access on could be refused
  with a step that did not work. A phone now lists its key when you sign in
  to GitHub and before it turns operator access on, and You › GitHub says in
  one line whether it is listed. While it is not, the line gives the vault's
  reason and *List this phone's key* asks again. Every sentence that sent
  you to Runners for this now sends you to You › GitHub, where the sign-in
  is.
- **Proxmox VE from the phone, still in alpha.** Add a hypervisor recognises
  a Proxmox VE node by itself, and one Hypervisors page holds both kinds.
  Set a node up from the phone, which signs in to it as root over SSH with
  the password going to the node and nowhere else; through one of your
  machines, when the phone cannot reach the node; or by running the command
  shown on the node and pasting the line it prints. Setup lets you choose
  the storage, the bridge, the systems to build images of and the numbers
  its machines take. A cluster then has what a Xen Orchestra pool has: labs
  and groups, one or two edge routers, a machine of its own with Make it
  again, machines that may update and reboot from the app, and their
  consoles in the app. A machine that never joins keeps what its screen
  showed, under Logs, Machines it made. It has been run on a real node as
  far as building the image; no machine has yet been made on a real cluster.

- **A terminal, a console and a web page, through your own machines.** A
  running machine whose address is known has Open a terminal: a terminal in
  the app, signed in as `fleetwright` with a key this phone makes, at home
  or, through one of your machines, away. Add the key from the terminal or
  under You › SSH keys › This phone; machines made after that take it. A
  machine's console opens away from its pool's network too, through one of
  your machines. A running session's page has Open a port, for a page the
  session serves, and a machine's admins have Browse on its page, for the
  addresses its operator lists and, where they turn it on, the public web.
- **Everyone can run Codex and OpenCode, on their own sign-in or key.**
  Under You › Credentials › Engines, sign Codex or GitHub Copilot in on a
  machine, or keep an OpenRouter or Vercel AI Gateway API key. New session
  has an Engine row under Yourself. What you sign in or keep runs your own
  sessions and nobody else's, and a start on your own key is not sent for
  approval. No admin has to turn an engine on, and you no longer need a
  member record. Machines need the new release.

- **On Android, Sign in with Google lets you choose the account.** It
  offered one account without asking which, and left out an account that
  needed signing in again. It now shows Google's own chooser, where you can
  also add an account, and after you sign out it asks again.
- **If your fleet is one we host, you decide whether we can look in.**
  Under You › Operator access an admin turns it on for an hour, a day or a
  week, to look or to look and fix, signed on your phone; it is off until
  you do, it ends on time, and Turn off now ends it sooner. At either level
  the coordinator does not show us what a session says or holds, or
  anybody's sign-ins.
  What we did is listed under You › What the operator did. If we schedule
  your fleet for deletion, every admin is told each day for seven days and
  any of you can cancel it from You, where it is shown first; you can also
  ask us for one there. Your admins add the GitHub organizations your
  runners work in, under You › GitHub organizations, by signing in to
  GitHub as an owner of each; that sign-in is sealed to the minter, which
  checks it, and our coordinator only carries it. A
  machine whose fleet was deleted stops calling more than once a day and
  `fleetwright-sidecar status` says how to join another. What we can and
  cannot do, and why that is our code's promise and not cryptography's, is
  `docs/tenancy.md`, "The operator". **Running your own coordinator?**
  Nothing changes, and none of these sections appears.
- **Your fleet can move to an address of its own, and everything follows
  it there.** Nothing happens until we set the day: then
  `fleet.thetech.network` becomes another way into the same fleet at
  `bbb.fltwrt.com`, and stops answering ninety days later. The phone
  follows by itself the next time it opens, once it has checked the move
  was signed by your fleet's minter, and tells you once; if it cannot check,
  it stays where it is and says so under You. An admin sees under You ›
  Fleet address what still uses the old address, and moves each machine
  that is up to date with **Move**; an older one gets the line to paste on
  it. A machine goes back by itself if it cannot connect at the new address
  within ten minutes, or at once if that address says it does not know it,
  and `fleetwright-sidecar relocate --back` undoes a move by hand until an
  upgrade writes it into the machine's settings. A machine behind a
  firewall that lists the old address needs the new one allowed first. MCP clients are told to add the new address. What happens
  when is `docs/tenancy.md`, "Moving to fltwrt.com". **Running your own
  coordinator?** Nothing changes.
- **The coordinator we run can hold more than one fleet, and yours is the
  first.** Each fleet keeps its own machines, sessions, people and settings
  in a store of its own, picked by the address it is reached at, and no
  fleet can see another. Nothing changes on a phone, a machine or an MCP
  client: `fleet.thetech.network` is the same fleet it was. Who may sign in
  is now changed under People in the app, by an admin, where it used to be
  a setting on the server. Nobody else's fleet is on it yet. What keeps
  fleets apart, and where that stops, is `docs/tenancy.md`. **Running your
  own coordinator?** Nothing changes: it holds one fleet unless you set
  `FLEETWRIGHT_TENANT_DOMAIN`, and you should not.
- **A request you sign names your fleet as well as the machine.** Once a
  machine and your phone are both updated, a signature made for a machine
  called `pi` in one fleet does not run on a machine called `pi` in
  another. The phone does this only where every machine it reaches has the
  update, and signs as before otherwise, so nothing is refused while some
  are behind. A machine keeps the first fleet it is told, in `fleet-id`
  beside its key, and refuses a different one, saying `fleet_changed`; it
  never writes to `/etc`. To move a machine to another fleet, join the new
  one, set `FLEETWRIGHT_FLEET_ID` to that fleet's id in
  `/etc/fleetwright-sidecar.env`, and restart it. A machine in a fleet
  does not take a delegation to every machine unless it was made for its
  fleet, so while any machine is behind, or the app has not heard from your
  machines in the last ten minutes, both apps make such a delegation twice,
  once for the fleet and once as before. The two count as one of the eight
  delegations you may keep, show as one row under You › Delegations, and
  Revoke takes back both. Once your phones are updated and a
  machine's health shows `signatures.v1` staying at 0,
  `FLEETWRIGHT_FLEET_SIGNATURES=required` in the same file makes it take only
  what names its fleet.
- **A fleet's admins can read who may sign in to it.** `GET /api/settings`
  answers the allowlist and the fleet's name, and says they come from the
  coordinator's configuration. Nothing changes for a coordinator that holds
  one fleet, which is every self-hosted one: `FLEETWRIGHT_AUTH_ALLOW` and
  `FLEETWRIGHT_NAME` are read as before, and changed where they are set.
- **An admin can take a copy of their whole fleet, from either phone.** You
  › This fleet › Export a copy of this fleet, there only for an admin, asks
  for every row the coordinator keeps for the fleet as JSON: people,
  machines, invitations and settings. It leaves out every credential, the
  hashes they are checked against and any pin still waiting to be typed, and
  lists each row it left out with the reason. The phone says how many rows
  it copied, saves the reply unchanged as
  `fleetwright-<your fleet>-<date>.json` and opens the share sheet, so you
  can put it in Files or Drive. Take it before the release that moves your
  fleet to tenant mode, and keep it somewhere other than Cloudflare. The
  route is `GET /api/tenant/export`, with an admin's credential.
- **Signing in is the only way into a fleet, and its first admin is the
  person named for it.** The admin token is gone, and the first person to
  sign in is no longer the admin unless they are the one named. Nothing
  changes on a phone that is already signed in, or for a machine or an MCP
  client. **Running your own coordinator?** From this release the
  coordinator ignores `FLEETWRIGHT_API_TOKEN`. Before you update: make sure
  an admin can sign in on a phone, and that `FLEETWRIGHT_AUTH_ISSUERS` and
  `FLEETWRIGHT_AUTH_AUDIENCES` are set, or the coordinator will answer 503
  to everything. After you update: `npx wrangler secret delete
  FLEETWRIGHT_API_TOKEN`. To recover an admin later, set
  `FLEETWRIGHT_FIRST_ADMIN` to their address and deploy; their next sign-in
  is made admin once. A new deploy asks for `FLEETWRIGHT_FIRST_ADMIN` and
  `FLEETWRIGHT_AUTH_ALLOW`, and the address named first may sign in by
  being named. A sign-in token that would still be good in a day is refused,
  because a used one is remembered for a day; Apple's and Google's last an
  hour at most, so this touches only an issuer you added yourself.
- **Notifications come through a relay of their own.** push-apn-relay, at
  push.consultinc.group, now holds the keys Apple and Google deliver with,
  and the fleet sends it each notification already written and, where your
  phone has a key, already sealed, so nothing changes on a phone and the
  relay still cannot read what it forwards. **Running your own
  coordinator?** Registered with the relay before: nothing changes until
  your registration is carried over, and the old address keeps delivering
  until then; after it, add
  `FLEETWRIGHT_PUSH_RELAY_URL=https://push.consultinc.group` and keep the
  rest. **New, or moving off the old registration:** the relay takes a
  coordinator only with an invite from its owner, for a key the coordinator
  makes itself. Deploy with `FLEETWRIGHT_PUSH=1`, send your host and the key
  shown at `https://<your host>/.well-known/push-apn-relay` to the relay's
  owner, and set `FLEETWRIGHT_PUSH_RELAY_INVITE` to the line that comes
  back; the coordinator registers by itself and signs every request after
  that. The run that mints the invite is public and shows your host. A
  coordinator registered the old way keeps sending until 10 March 2027 and
  moves over by itself once its invite is set. What the relay keeps, and
  what changed on 10 December 2026, is written down in
  `docs/relay-terms.md`.

- **A machine runs the engines its session image carries.** The machine's
  page has Session image with four choices, No browser, Browser, Engines,
  and Browser and engines, and an Engines section that says what runs
  there. Its admins can turn an engine or an API provider off there.
  `FLEETWRIGHT_ENGINES` and `FLEETWRIGHT_API_PROVIDERS` now narrow a
  published image instead of turning things on, and still name the engines
  of an image you built yourself.
- **A box already on the `:engines` image with neither
  `FLEETWRIGHT_ENGINES` nor `FLEETWRIGHT_API_PROVIDERS` set now offers both
  engines and both API providers.** Before, it ran only what `FLEETWRIGHT_ENGINES` named, and
  offered a provider only once `FLEETWRIGHT_API_PROVIDERS` named it. A box
  that has `FLEETWRIGHT_ENGINES` set, as one set up for engines before
  this release does, still offers no provider until
  `FLEETWRIGHT_API_PROVIDERS` names one. A member's start on an API key
  still waits for a manager's approval. To keep a box with neither
  variable as it was, turn the rows off on its page.
- **Behind an egress allowlist, an engine's hosts are added for you.** Each
  person now has a proxy of their own on a box, and the hosts Codex,
  Copilot, OpenRouter or Vercel AI Gateway need are added to the proxy of
  whoever runs them there and nobody else's. Nothing has to go in
  `FLEETWRIGHT_SANDBOX_EGRESS_ALLOW` for them any more. The box does not
  remove the old shared proxy; once no session uses it, `podman rm -f
  agent-egress-proxy` clears it.
- **The first time you sign in Codex or OpenCode, or keep an API key for it,
  on a phone, the phone first says what happens to it:** where it is kept, who
  it is used for, who could read it, and how to take it back. Once on each
  phone for each engine. Nothing changes on the fleet or the machines.
- **A session can start sessions of its own, if you let it.** Turn on Let it
  start sessions in New session, on a machine that runs sessions in a
  container, and that session can start, read and stop sessions of its own,
  three deep at most and up to the number a day you pick, for a day or a week.
  They run as it does, and on the engines an admin sets under You ›
  Organization › Sessions started by sessions, or that a machine's admins
  set on its page, which wins on that machine. The leave you give carries
  the engines an admin had set when you gave it, and a later change can
  only narrow it. You › Delegations lists each grant with Revoke. The
  fleet and the machines need the new release; a machine that has not
  updated says so and is not offered.
- **Each machine says whether its sessions can reach the whole internet.** A
  machine's page shows Internet for sessions: limited to a list, open, or no
  sandbox. A session's page says which it started with, and a machine that
  has not updated says Unknown. On the machine, `fleetwright doctor
  --egress` checks the limit with real containers and prints what it found.
  A `FLEETWRIGHT_SANDBOX_ARGS` that would give sessions a way around a limit
  now stops the machine starting, as one that removes the sandbox does.

- **Signing OpenCode in on a machine now completes.** It gave up four
  seconds after showing the code, every time. Machines running Codex or
  OpenCode need the new session image.
- **Signing Codex in a second time works.** A machine that already held a
  Codex sign-in printed a broken page address, so the code never reached
  the phone.
- **A machine behind an egress allowlist needs `chatgpt.com` to sign Codex
  in**, as well as `auth.openai.com`. Without it the sign-in now says so
  and keeps nothing. Before, it said "failed" and kept a sign-in the app
  did not show. The hosts each engine needs are measured in
  `docs/engines.md`.
- **Sessions behind an egress allowlist are no longer started with no way
  out.** A person's proxy that stops right after it starts now refuses the
  session, in the proxy's own words; before, the session started and could
  reach nothing. On Ubuntu 26.04 the proxy stopped at every start, because
  the system's AppArmor profile for tinyproxy confined it; it now runs from
  a path that profile does not cover, and a machine builds its proxy image
  again when the image's Containerfile changes and replaces a proxy still
  running the old one. A rebuild that fails keeps the old image and is tried
  again an hour later, not before every start. The proxy itself now runs as
  `nobody`, with no capability but the two it needs to become `nobody`, a
  read-only filesystem and no way to gain privileges; before, under rootless
  podman, it ran as the service account. `fleetwright doctor --egress` tries
  a route out over IPv6 as well as IPv4, and warns when a session has a
  link-local IPv6 address, since reaching the other end of its network over
  it is not tried.
- **A Codex sign-in that has ended sends you to sign in again**, and the
  member's next engine takes over. Two of the ways it ends read as a plain
  error and did neither.
- **A member's pasted sign-in is used when the one on the machine has
  ended.** Until now a dead sign-in on the machine was tried for ever.
- **A metered API key is no longer left on the machine after a session.**
  A session that finds one from before removes it.

- **The fleet has an organization.** Under You, Organization lists the
  fleet's members as a tree: people and AI agents, each with a role and who
  they report to. An admin adds and edits members, and a team lead edits
  their own team.
- **An agent member has its own sign-ins.** Its custodians sign it in to
  Claude, GitHub and Cloudflare from its Credentials, approve the machines
  that may hold them, and are told when Claude ends its sign-in.
- **Start a session as a member.** New session has an "As" choice for the
  members you may start as. The session runs on that member's sign-ins,
  opens with its instructions, and goes where that member runs. Machines
  need updating first: one from before this is refused, not run on your own
  sign-ins.
- **Whoever adds you manages your credentials; your other managers only if
  you let them.** An admin or manager who adds a person to the organization
  manages that person's credentials from their first sign-in, and You,
  Credentials says who that is before you keep anything. That holds only for
  somebody new: a record made for a person who already keeps their own
  sign-ins gives nobody anything. For every other manager there is a switch,
  off until you turn it on. Either way there is a list of what they changed.
- **Removing a member tells the vault too.** Remove member says what goes
  before you confirm: an agent's kept sign-ins and approved machines are
  forgotten and cannot be brought back, and a person keeps their own. The
  vault is asked first, and if it refuses nothing is removed. A phone not
  signed in to GitHub removes nothing and says to sign in under You ›
  GitHub.
- **Tasks.** A task is a piece of work with a short brief and one member it
  belongs to. Start it and that member's session opens on the brief, on a
  branch named for the task; when the session stops, what it wrote in
  RESULT.md comes back as the task's result, marked DONE, BLOCKED or FAILED
  in its own words. Accept it, or reopen it with a note for the next
  session. Only one session works on a task at a time. Machines need
  updating first.
- **An agent can hand work to another member.** `fleet_delegate` makes a
  task, starts the other member on it and waits for the result. The other
  member gets the brief and nothing else.
- **A member can have more than one engine.** A member's page has Engines:
  Claude Code, Codex and OpenCode, in the order to try them. When a session
  stops at its account's limit, the machine writes HANDOFF.md in the
  workspace and carries on with the member's next engine in the same
  session, and the session and its task say which engine it moved to and
  why. Off until a machine's sessions run in an image that carries the
  other engines; until then every member runs on Claude Code as before.
- **Codex and Copilot sign-ins for a member.** A member's Credentials keeps
  a Codex sign-in and a GitHub Copilot token. A Codex sign-in is handed to
  one machine, and its row says which.
- **Sign Codex or Copilot in on a machine, with a code.** On a member's
  Credentials, Sign in on a machine shows a short code and opens the
  sign-in page at OpenAI or GitHub; enter the code there and the machine is
  signed in, with nothing to paste. It then says which machine is signed in,
  as which account when the engine names one, and has Sign out. The machine
  has to run that engine, be updated, and be approved for the member's
  credentials; where none is, the page says which of those is missing.
  Pasting is still there, behind "Paste a sign-in instead", and the Copilot
  field now says which token works.
- **Signing in on a machine shows only what the machine signed.** A
  refusal is now the app's own sentence and says what to do next, so
  nothing a fleet could have written sits beside a code. A code is shown
  only with OpenAI's or GitHub's own sign-in page. One refused check no
  longer takes the code off the screen, Sign out's answer is no longer
  lost behind a check, and VoiceOver and TalkBack say the code when it
  arrives. On Android, approving a machine from a member's Credentials
  now brings Sign in on a machine without closing the page.
- **Removing a member checks with the fleet's list first.** A member
  something reports to is refused before the vault forgets anything, with
  who to move. If the fleet still says no afterwards, the page says what
  the vault has already forgotten and how to put the member back.
- **A session says why its turn ended.** A limit, a sign-in that ended, the
  wrong model or an error is named on the session, with when the limit lifts
  if the engine said.
- **The fleet can choose who a task goes to.** Organization has Routing: off,
  ask me, or choose for me, and rules that send a kind of work to a member.
  A new task can be left for the fleet to place. It goes by the rule for its
  kind of work, or to the only member who takes it; when several could, you
  are asked on your phone, or the fleet's model picks if your operator has
  turned that on. The task says how it was decided. Off until an admin
  turns it on.
- **A member can run on a paid API key.** A member's OpenCode engine can
  name a model on OpenRouter or Vercel AI Gateway, and its Credentials keeps
  the key. A key bills by the token and no budget here counts it, so a
  session started as that member waits for a manager's approval first; an
  admin can turn that off under Approvals. A machine offers both providers
  wherever it runs OpenCode, unless its admins turn one off, or its
  operator set `FLEETWRIGHT_ENGINES` and named no provider.
- **If you kept an E2B key on a beta, forget it and revoke it.** Machines
  rented from E2B are not in this release. A key you kept is handed to no
  machine and no new one can be kept, but it stays in your vault until you
  forget it under You › Credentials, and it is your whole E2B account until
  you revoke it at E2B. A sandbox already running there ends on E2B's own
  timer: the fleet can no longer end one, so end it at E2B if it should not
  run that long.
- **Machines on a machine you already have, with nobody else involved.** A
  machine's operator can have it make machines out of its own containers:
  no hypervisor and no key. It shows under Machines as one of
  your machines, and its image appears among the ones you can make a machine
  from. Such a machine ends on a timer, can be given more time or ended, and
  runs on your own sign-in. A network, a lab, a restart, a resize and a
  console still need a hypervisor. Off until the operator turns it on; the
  first time, that machine spends a few minutes building the image.
- **A member's page shows what it has spent this month** against its budget,
  in dollars at API prices as each session counted its own cost. Sessions
  that reported no cost are said, not counted as free.
- **Approvals.** An admin can have the fleet ask first before a session is
  started as a member that is past its budget, before one that skips
  permission prompts, or before work of a kind they name. Whoever manages
  that member gets the question on their phone, with the numbers; once they
  approve, the same start goes through. Off until an admin turns it on.

- **A Mac can be a permanent machine in your fleet.** After Homebrew and
  the Command Line Tools, run the command Add a machine shows from an
  administrator account, not a root shell. It runs sessions without a
  sandbox, so only its admins start them there, and the app never restarts
  or upgrades it, though updates from the app work and one that cannot
  start is put back on its own. Machines need the new release to say any
  of this.
- **Add a machine can name the account the machine runs as.** "Account on
  the machine" is optional, and blank is whoever runs the command, as
  before. Name an account that already exists there and its sessions run as
  it instead of as you: the command carries it after `sudo`, and the
  installer refuses root, an account the machine does not have, and a
  command whose account differs from the one an installed machine already
  runs as. Uninstalling finds the account by itself. The fleet and the
  install both need the new release; a fleet that has not updated says so
  and shows the code without the command.
- **A Mac with no Homebrew can have it installed by the command.** Run from
  an administrator's Terminal, it asks first, then runs Homebrew's own
  installer as that administrator, never as root. That installer is fetched
  from one fixed version and checked before it runs; brew itself then comes
  from Homebrew, as it does from brew.sh. Install the Command Line Tools
  first.
- **A setting added to the end of `/etc/fleetwright.env` takes effect.**
  Whenever the installer added a setting to the file, on Linux and macOS
  alike, it left the last line without a newline, so the next line added
  with `>>` or `tee -a` was joined onto it. That setting was never read,
  and the one it joined was spoiled: in the case found, the recorded path
  to Claude, so the machine looked for Claude where there is nothing. A
  machine joining from a VM image adds to its sidecar's file the same way.
  A box installed or repaired before this keeps the unterminated file
  until the installer next runs on it, as `--repair` does. A line already
  joined stays joined, so split it in two by hand.
- **A machine takes as many sessions as its memory and load allow, not a
  fixed five.** A machine with memory to spare and little load takes more,
  and a small one takes what fits. `FLEETWRIGHT_MAX_SESSIONS` is now only a
  ceiling, 16 when unset, so a machine that sets it to 5 still stops at 5.
- **A session's archive keeps more, and keeps it while the session works.**
  Where you have linked an archive repository, a session is saved each time
  it comes back to its prompt, at most once a minute, with its transcript, a
  sandboxed session's included, the commit it started from, and a line in an
  `INDEX.md` once it ends. A long transcript or a large patch is saved in
  pieces, up to 64 MB and 50 MB, where anything over 6 MB used to be left
  out. Linking a repository offers Create one from the starter, which opens
  GitHub's new-repository page already filled in.
- **A session's port opened from a phone no longer runs anything inside the
  session.** The machine reaches it from a container of its own, made from the
  session image and joined only to the session's network, instead of running a
  program in the session's container. Nothing changes on a phone.

- **End your own runner before its minutes run out.** A GitHub runner's
  page has End it now, on both phones, for the person who started it. It
  asks GitHub to cancel the runner's run with your own GitHub sign-in, and
  the machine leaves Machines within about a minute; anything on it you have
  not collected is lost. An agent does the same with `fleet_endrunner`.
  Without a GitHub sign-in on the phone, a machine holding your GitHub
  connection asks instead, and that machine needs updating first.
- **A Mac runner with nothing running takes sessions.** Its free memory was
  counted and its file cache was not, and macOS keeps almost nothing free,
  so a fresh Mac offered no session at all. The file cache now counts as
  memory a session can have, as it already did on Linux.

- **When an update's repair on a machine stops, the machine's page says
  why.** Under Software it used to say only that sudo exited 1, and the
  reason was on the box. It now gives the reason the box's installer gave,
  for example that the only Node 24 there is one the fleetwright account can
  replace, and names the command to run only for what it will do then. You
  can select the sentence and copy it on both phones.
- **The installer says when an unprivileged container has too few user IDs
  for the sandbox.** It names the range the sandbox needs and the IDs the
  container has, and gives the fix for the container's host, where the
  session image's pull used to fail with nothing but newuidmap's error.
- **Updates say what apt keeps back, and can upgrade it on your yes.** Apply
  system upgrade leaves a package whose new version adds or removes other
  packages. After Check, a machine's page names any it kept back, and where
  the machine allows upgrades, Upgrade held packages… shows what would be
  upgraded, installed and removed. Nothing runs until you confirm, and only
  if the plan on the machine is still the one you saw. Machines need
  updating first: an older one is refused by name.
- **Apply system upgrade works on a machine a pool made with updates
  turned on.** Turning updates on as it joined left out the parts the
  upgrade runs, so it answered "Unit fleetwright-upgrade.service not
  found", and updating Fleetwright from the app failed the same way. A
  pool's own machine has no login, so make it again from its pool's page
  once this is released. A box you can log in to is put right by
  `sudo bash /opt/fleetwright/current/install/install.sh --repair`, or by
  its next package update.
- **Check for updates works on a pool's own machine.** It answered that the
  machine runs no sessions, which is true and was not the question.
- **Reboot from the phone is accepted under the name the phone shows.** A
  machine whose hostname differs from its fleet name refused with "This box
  is …, not …". Machines need updating first.

- **A Proxmox VE image build that fails says what it stopped at, and keeps
  what it printed.** The reason names the step and the line of output that
  says why, where it used to show only *Failed to start cloud-final.service*.
  The node keeps the console in `/var/log/fleetwright-pve-build.log`, and a
  machine that ran the setup keeps its last 100 lines under Logs, Machines it
  made, as *Build stopped*. A failed setup no longer says *Takes a few
  minutes. You can close this screen.* above its reason, and a node that is
  not x86-64 is refused before anything is made.
- **Proxmox VE setup remembers what you chose.** Opening it from a cluster's
  page, to turn on the firewall or make the edge router or the pool's own
  machine again, put storage, the bridge and every other option back to
  defaults. It now keeps your last choices and the node's address. The root
  password is never kept. A node that lists no storage or bridges says why,
  in its own words.
- **A machine that could not reach a pool master over SSH says why.** On
  Add the reconnect watchdog, Install Xen Orchestra and Proxmox VE through a
  machine, its line reads "Unreachable:" and then ssh's own words, or that
  nothing answered in 5 seconds. Machines need updating first; an older one
  reads "Unreachable".
- **Each machine signs in to a Xen Orchestra pool as a user of its own.**
  Every machine approved for a pool used to share one, which could reach the
  machines any of the others made. Apply on the pool's policy now gives each
  machine its own, and withdraws the shared one once every machine has its
  token. Machines need updating first.
- **The edge router is built with 4 GiB, and a pool's page says when one
  has less.** A router with less crashes. A pool's or cluster's page names a
  short router, and where a rebuild can work from that phone it has one
  button, Rebuild it with 4 GiB. On Proxmox VE the button opens setup with
  that already chosen, and still asks for the node's root password. Every
  existing router with less is rebuilt once on its next Apply or Proxmox
  setup. The new one is built beside the old, so the host needs 4 GiB free
  then, and machines behind it have no internet while it starts.
- **The reconnect watchdog looks after hosts and storage as well as
  servers.** Inside Xen Orchestra, a host it saw enabled that comes back
  disabled after going away or restarting is enabled again after ten
  minutes; one a person disabled or put in maintenance is left alone. A
  storage connection down on a running host is plugged in again after three
  minutes. A Xen Orchestra that already has the watchdog keeps the old one
  until you run Add the reconnect watchdog again.
- **Storage that stays disconnected is said, with a button.** A storage's
  row says "not connected on 1 of 3 hosts", and after fifteen minutes the
  owner and the admins get a push, then "Storage back" when it returns. For
  an admin, Reconnect its storage on that storage's page, or the push's
  Reconnect, plugs its connections in again and lists what happened to each.
  Machines need updating first; an older one says it can reconnect servers
  but not storage yet.
- **Adding the watchdog works on a Xen Orchestra VM protected from
  shutdown.** The protection is lifted for the add and put back with the
  values it had, and the last sentence says so. A shutdown Xen Orchestra
  refuses now leaves the VM running and says that, where it used to report
  the VM shut down and not started again.
- **Adding the watchdog asks less and says more.** The pool master's
  address is filled in from the pool, and typing Xen Orchestra's own address
  says to enter the master's instead of asking you to update machines. A Xen
  Orchestra imported as the prebuilt image, or laid out behind its
  installer's link, is found on its disk. When no partition holds it, each
  one is named with the reason, and when Xen Orchestra's next update will
  drop the watchdog, the job says so.
- **A pool's own machine says which hypervisor it holds**, on its row as
  well as its page: "Holds Xen Orchestra at …" or "Holds Proxmox VE at …".
  On the hypervisor its VM is named `fw-xo-holder-<id>` or
  `fw-pve-holder-<id>`, with the same six characters as its fleet name
  `holder-<id>`. One with the old name is renamed in place the next time an
  updated machine runs its pool's setup; the fleet still knows it as
  `holder-<id>`.

- **`fleet_status` lists the VM images an agent can make a machine from**,
  with the template id `fleet_provision` takes. An agent asked for a
  Proxmox VE or Xen Orchestra machine had no way to learn it.

- **Sessions on the browser image have reverse API tools.** Every session
  on `:web` gets a `reverse-api` MCP server and a skill: a headless browser
  works through a task on a website while its traffic is recorded, and
  Claude writes a client for the API the site uses. A capture spends from
  the session's own account. Sites behind a captcha or 2FA cannot be
  captured.
- **`chromium` started by name runs on the browser image.** It never got
  `--no-sandbox`, and a session is root, so it refused to start; only tools
  that passed the flag themselves worked. Machines on the browser image need
  the new session image for both.
- **The engines image takes about 270 MB less space on a machine.** It no
  longer carries OpenCode's binaries for other platforms or Codex's voice
  files. Nothing changes in what it runs.

## 0.4.16 — 2026-11-04

**Sign in with Apple no longer looks ready before it is, the App Store page
describes the iOS app, and everything since 0.4.15 comes with it.**

- **Sign in with Apple appears once there is a fleet to sign in to.** With
  the address field empty the button was disabled but still looked live,
  so a tap on it seemed to do nothing. Until an address is typed, the
  sentence saying what is missing takes its place. "Look around the demo
  fleet" needs no address at all.
- **The App Store page has a description of its own.** It had been given
  the Play one, which talks about Android and a Google sign-in. The new one
  describes the iOS app, and says plainly that crash reports go to the
  developer's error tracker with nothing identifying in them.
- **Notifications open on the phone.** Their words travel sealed to the
  phone they are for, and the phone opens them, on iOS and Android.
- **More of a pool from its page.** "Make it again" rebuilds the pool's own
  machine in one tap. The console opens inside the app. The phone that made
  a machine lets it in by itself. The page shows the pool master's
  addresses and what its edge routers measure.
- **Pinned admins** on a machine's page, on both phones, with no button for
  a verb the box would refuse.
- **Proxmox VE, in alpha.** A fleet host can now run its machines on a
  Proxmox node as well as on XCP-ng, set up by one script run as root on
  the node. Machines are fenced by Proxmox's own firewall, and the fleet
  holds only a token limited to what the script grants it. There are no
  Proxmox screens on the phones yet, and the script has not yet been run
  end to end on a real node.

## 0.4.15 — 2026-10-18

**The release's screenshots finish, and the wrong ones already on the store
are replaced rather than kept.**

- **One simulator at a time.** 0.4.14 booted its three simulators at once
  and none of them came up; the job sat past half an hour with the build
  already in TestFlight. They boot in turn again, about fifteen minutes,
  and the job gives up at thirty rather than holding the release open.
- **Pictures Apple would refuse are replaced.** The version still held
  0.4.13's phone screenshots at a size Apple rejects, and the uploader,
  seeing the slots full, left them; Apple refused the whole submission for
  them. The release now checks the size of what is already there against
  what each slot accepts, and deletes and retakes a set that would be
  refused.

## 0.4.14 — 2026-10-18

**The release's screenshots come from the current phones, and a refused
submission says in Apple's words what is missing.**

- **Screenshots from the newest simulator.** 0.4.13's phone pictures came
  from an iPhone 11 Pro and 11 Pro Max, the size of a 2019 screen, and
  Apple refused them; the runner had the 17s, and the script took the
  wrong one. The current Pro Max, Pro and 13-inch iPad are chosen by model
  number now, every picture is checked against the size its slot accepts
  before it is sent, and the three are taken at once, which takes the job
  from eighteen minutes to about six.
- **A refused submission lists what Apple wants.** Apple's "check
  associated errors" came with the errors in the same reply, and the job
  dropped them; it prints them now, one per line.
- **A flaky test made honest.** The image-pull watcher's test changed a
  counter file in two steps and once read it half-written.

## 0.4.13 — 2026-10-18

**The iOS app reaches App Review without anyone opening App Store Connect:
the release takes its own screenshots, writes the whole listing, and says
in Apple's words when Apple refuses.**

- **Screenshots are taken by the release.** A Mac in the pipeline builds the
  app, photographs the Sessions, Machines and You tabs on the current Pro
  Max, Pro and 13-inch iPad against the demo fleet, keeps the pictures with
  the run, and attaches them before submitting. 0.4.12 was refused for want
  of them, and the script that takes them named a display size Apple does
  not have.
- **The listing is written from the repository.** Keywords, the support
  page, the privacy policy page and the copyright line join the description
  and promotional text that already came from `apps/store-listing.md`. Who
  App Review may call comes from four secrets, set once.
- **A refused submission is a red cross, with the reason.** 0.4.12 reported
  success while Apple had refused the version; the job now fails with
  Apple's words. Release notes Apple will not take on a first version no
  longer drop the description with them.

## 0.4.12 — 2026-10-18

**The iOS app can finally reach App Review, a sign-in from your vault
counts as connected on the machine holding it, a build of main is named
as what it is, and the seventh security audit's fixes tighten who may
change a pool's policy, what a service account can rewrite, and what a
box is told after its owner is removed.**

- **The App Store submission works.** Every release since 0.4.9 stopped
  one step short: App Store Connect keeps one version in preparation per
  platform, the record's own "1.0" was it, and the pipeline asked for a
  second. It now renames that version to the release and submits it. The
  listing check that warned about a missing category and age rating on
  every run, set or not, now reads what is actually there.
- **A sign-in your vault gave a machine shows as connected on it.** The
  app said a GitHub sign-in was "not on rpi-7550" while that machine held
  it from the vault, because the listing counted only sign-ins made on the
  machine itself. A vault-held one is listed as "from your vault"; one
  linked on the machine still wins.
- **A build of main is named as a prerelease of the next release.** A
  rolling machine used to report `0.0.0~main.325` waiting; it now sees
  `0.4.13~main.<run>`, above the release it follows and below the one it
  names. Moving from stable to rolling is an ordinary upgrade; moving back
  is the pinned downgrade. Needs this release on the machine.
- **A pool's policy sign-in is sealed to the machine that may use it**,
  and a vault grant scoped to one hypervisor no longer passes as approval
  for a sign-in. The phone sends a policy change only to a machine updated
  to this release, and says so otherwise. Update the fleet before the
  apps.
- **Reconnect from a push naming an address this phone never set up asks
  first**, instead of asking your machines to reach it on open. On
  Android, a pool opens from a tap only on a notification the app drew.
- **The service account can no longer make itself root.** The root helper
  and the sidecar are installed from a root-owned copy the service user
  cannot rewrite, and the sidecar runs under its own account on a packaged
  Linux machine. The next update on each box runs that path for the first
  time.
- **The egress allowlist actually starts.** The filter was written in a
  form the shipped proxy refuses, so allowlisted machines had no way out
  at all.
- **A pool's policy job knows its own disks, images and machine.** It
  starts builds only from XCP-ng's blank template and counts kept disks
  only on the fleet's admin-only resource set, so a tag alone is not
  evidence.
- **Removing a person asks their sessions and sign-ins back from the
  operator's machines too**, and a hand-back waits for a report that
  lists sessions rather than being declared against nothing.
- **Members reach only machines that act for them** for health and
  updates, and see none of another member's admission details.
- **The machine's log stops repeating the coordinator's settings** every
  fifteen seconds; it logs them when they change.
- **`/logs <session name>`** shows that session's pane rather than a
  service journal.

## 0.4.11 — 2026-10-18

**A machine installed from apt can move between the stable and rolling
suites from the app, rebooting a machine whose fleet name is not its
hostname works, a pool whose servers stop showing offers one tap to
reconnect them, and a run of fixes from the security audit tightens what
one person's box and sign-in can reach.**

- **Switch a machine installed from apt between stable and rolling.** On
  the machine's page the channel picker now works on an apt machine that
  has the upgrade grant; without it the channel is shown pinned and the
  reply names `sudo fleetwright grant upgrades on`. Moving to rolling takes
  the current build of main on the next Apply update, and moving back to
  stable takes the next release. The machine reads its source back and
  reports the suite it is on, not the one it was asked for.
- **Rebooting a machine whose fleet name differs from its hostname.** A
  machine called RPI-7550-ARM that joined as rpi-7550 refused every reboot
  from the app with "This box is RPI-7550-ARM, not rpi-7550". Either name
  confirms it now, and a refusal names both.
- **Reconnect a pool's servers with one tap.** When Xen Orchestra answers
  but shows no pool for five minutes, the fleet pushes **Reconnect**. The
  tap opens the app, Face ID (the fingerprint or screen lock on Android)
  opens the kept admin sign-in, and one machine reconnects the servers and
  reports what it did. The same is offered on the pool's page. Only a
  machine updated to this release can run it; an older one is refused with
  a sentence saying so.
- **The edge router is rebuilt from its kept disk.** A rebuild writes only
  the configuration, about 10 MB, where every build used to send the whole
  3 GiB disk through Xen Orchestra. Needs a Xen Orchestra the fleet
  installed or updated; one installed another way falls back to the full
  build.
- **About one router build in 256 made a certificate its own web server
  refused.** Fixed.
- **A member can administer only their own machines.** Changing the
  channel, image or labels of a machine, updating, upgrading or rebooting
  it, and reading its logs are refused for a machine that does not act for
  that member alone, and the apps leave those controls out where they would
  be refused. Listing machines reaches only the machines that act for the
  member.
- **Removing a person ends what they set up.** Their hypervisor setups
  stop minting pins, and their machines, including ones offline at the
  time, are asked to hand back the members' sessions and sign-ins when they
  return.
- **A GitHub or Cloudflare sign-in finishes only for the person who started
  it.** A forwarded Connect link no longer links someone else's account
  under the sender's name. Update the app and the fleet together: an app
  from before this against an updated fleet finishes the old way.
- **A runner is handed its owner's repository tokens and Claude login**,
  not whoever's job it is running.
- **A new session cannot take over a stopped one's name**, workspace and
  account included. The reply points to `/resume <name>`.
- **A machine's session events buzz a phone at most once per 30 seconds**
  per session and kind, so one chatty machine cannot spend the fleet's push
  budget.
- **Building a machine image shows the session image's pull in bytes**,
  "131 of 262 MB, 6 min so far", instead of a percentage.
- **A few hidden things**, for the curious, at the CLI and in the apps.

## 0.4.10 — 2026-10-15

**You choose on a pool's policy what the machines made there may do from the
app and whether its images are built from main, the pool's own machine stops
being offered for sessions, and New session offers only machines a session
can start on.**

- **Machines made here, on the pool's policy.** Two switches: *Update their
  system from the app* and *Reboot from the app*. Every machine made on the
  pool from then on starts with those answers, the pool's own machine
  included. One already running keeps what it has; on it, run
  `sudo fleetwright grant upgrades on`, or `reboot on`. The machine image is
  what applies the answers, so rebuild the pool's image after updating to
  this release.
- **A pool's machine images can be built from main.** Under the images on the
  pool's policy, *Built from*: Released versions, as before, or Every merge
  to main. An image built from main installs Fleetwright from apt's new
  rolling suite, and the machines made from it update on every merge, so a
  change reaches a test pool without waiting for a release. It applies to an
  image built or rebuilt then; one that is there keeps what it was built from.
- **The pool's own machine runs no sessions.** It was marked degraded for
  having no Claude account, which nobody links there, and Wherever fits could
  pick it. Now it is never picked, a start named at it is refused with the
  reason, and Machines says what it is instead of a fault.
- **New session › Where lists only machines a session can start on.** It
  listed every enrolled machine, offline ones and the pool's own included, and
  a start sent to any of them was refused.
- **A machine with no Claude account says so once**, in plain words, rather
  than twice and with a placeholder in angle brackets.
- **On Android, letting a pool's own machine in now needs the check itself,
  not just its answer.** The secret that proves the machine is yours opens
  only through the fingerprint, face or screen lock asked for it, so a
  tampered app cannot open it after the phone was unlocked. A pool's own
  machine made from an Android phone before this, and not yet let in, is
  made again from the pool's policy.
- **On Android, the edge routers' key is kept after a policy run.** It was
  dropped as soon as Apply was accepted, so the machines that hold the pool
  never got it and the Edge card had nothing to show. Run the policy once more
  to keep it.
- **"It may use 2 storage repositories"**, not "repositorys".

## 0.4.9 — 2026-10-11

**Applying the policy leaves the edge routers alone when nothing changed,
rebuilding a machine image copies the disk already on the pool, and a pool's
own machine asks to join instead of racing a pin.**

- **The edge routers are no longer rebuilt on every policy run.** The key your
  machines read them with and the pair's password were kept where the next run
  never found them, so each run rebuilt both, and machines behind them had no
  way out while the second started. A run that asks nothing new now leaves them
  as they are.
- **Rebuilding a machine image copies its disk on the pool** instead of
  downloading the cloud image and uploading 3 GiB again. The first build after
  updating keeps the disk; every build after copies it, and says so.
- **A Xen Orchestra the fleet deploys has a fix in `disk.importContent`**, which
  rebuilding the edge routers from a kept disk will need. One already running
  keeps its old installer until it is updated with the new one.
- **The edge card names the machine that actually reached the routers**, not
  whichever reported last.
- **A pool's own machine asks to join, and one approval lets it in and lets it
  hold the pool.** It used to join with a pin that lasted ten minutes, and one
  whose first boot took longer ran outside the fleet for good. Now Apply makes
  a secret on your phone, the machine asks with a proof of it, and Machines
  shows it first with **Let it in**. Face ID (or the fingerprint or screen lock
  on Android) checks the proof, lets it into the fleet, and approves it in your
  vault for that pool's record and nothing else. The policy screen also offers
  **Make it again** for one that never joined. A machine made from an image
  built before this release still joins with its pin: rebuild the pool's image
  first, then make it again.
- **A pool's own machine no longer offers buttons that fail.** Its page used
  to offer Shut down and the rest, which Xen Orchestra refused with "not
  enough permissions": it is made with the admin sign-in, outside what the
  fleet's token may change. Its page now says so and points to Make it again
  in the pool's policy.
- **Machines that went away without saying so no longer stay listed as not
  reporting.** A temporary machine whose close the coordinator missed, on a
  deploy or a save that came late, is retired ten minutes after it was first
  seen gone.

## 0.4.8 — 2026-10-10

**The pool's page shows how its edge routers are, opens over mobile data
through one of your machines, and an image build that cannot find names says
which servers it asked.**

- **The edge routers on the pool's page.** Which router holds the gateway,
  whether each answers names and has its way out, how many leases it gave, and
  what they logged lately: a change of master, DNS, DHCP, a gateway alarm,
  Suricata. Apply the policy once after updating: it rebuilds each router once
  to give it a key that reads its status, and machines behind them have no way
  out until they are back. The key can also stop names or the gateway, and
  cannot change the routers' rules; `docs/security.md` says what it can do.
- **A pool's page from away.** When the phone cannot reach Xen Orchestra, on
  mobile data for instance, the page loads through one of your machines that
  holds the pool, and its buttons work the same way. When it can reach neither,
  it says so and what still works.
- **An image build that cannot find names says why.** The build VM asks each
  name server itself and the failure names which answered, instead of one line
  that a download failed.

## 0.4.7 — 2026-10-10

**Machines from your pool start again after a change to what the fleet may
use, and when something goes wrong the phone now says what.**

- **"Not enough permissions" when starting a session is fixed.** Changing what
  the fleet may use took the machine images out of the fleet's own set in Xen
  Orchestra, so the next machine from one was refused. A change now keeps them,
  and puts back any image an earlier change took out.
- **Tapping a setup's notification opens how it ended**: the whole message,
  the end of the install log set apart and selectable, a Copy button, and the
  machine that ran it. It used to open that machine's page and nothing about
  the job. On iPhone; Android already opened the setup.
- **Machines kept ready say what is happening.** The screen updates while it is
  open, says when the one being made was asked for, and says in red why the
  last one did not come, for example that it did not join the fleet within 15
  minutes. One kept ready is now asked for once, not twice.
- **Why a setup stopped is in the machine's own log** as well as on the phone,
  so it can still be read after the phone has let the job go.

## 0.4.6 — 2026-10-10

**Your own XCP-ng pool, from the phone: add it through one of your machines,
start sessions on machines made on it, and put an edge router in front of
them. A new session can also be told what to do.**

- **New session asks what the session should do.** What you type is its first
  message, so it starts working instead of waiting at an empty prompt. A box
  older than this release says it cannot, rather than starting idle.
- **Add a hypervisor.** XCP-ng through Xen Orchestra 6.5 or newer, added from
  the phone through one of your machines, with its progress on the Lock Screen
  or in a notification. A pool with no Xen Orchestra can have one installed
  first, and a pool none of your machines can reach is added through the phone
  itself. The pool's token is kept encrypted on your phone and in your vault,
  not on the machine that set it up. A Xen Orchestra on plain HTTP, or with a
  certificate that does not check out, is set up only once you accept what the
  phone shows you.
- **Machines from your pool.** Start a session on a machine made for it, from
  Debian 13, Ubuntu 24.04 or Ubuntu 26.04. Each machine has its own page:
  restart it, give it more time or a different size, end it, log in over SSH
  with your own keys, and see what it sent and received. Machines can be kept
  ready so a session starts at once, put on a group network to work together,
  or given a lab of their own. Each image can be kept, rebuilt or removed from
  the policy screen, and is installed from the Fleetwright apt package, which
  brings its own Node.
- **The edge router.** An OPNsense router, built from the policy screen, sits
  between those machines and the way out. It filters names against threat
  lists and can drop what its threat rules match, updates itself daily, and can
  be two routers sharing the gateway so that an update never takes the way out
  away.
- **What a session cost.** How long it has waited on you, how long it worked,
  and what it spent.
- **Linked repositories.** Link a repository for each role: a private archive
  a session is pushed to before it goes, the runners, and the templates.
- **Face ID or a fingerprint begins by itself** once it opens the kept sign-in,
  and the phone tries the machine it reached last first.
- **Fixes.**
  - Running sessions keep their GitHub access across a hub restart.
  - A runner session is never started with Remote Control and says so at once,
    and an idle one says to start it again with a task.
  - `verify claude` tests the login a runner's sessions actually run on.
  - A box without a sandbox keeps its updates, and the hub follows a revert.
  - A machine without the guest agent can still be restarted and resized.
  - The compiler warnings in both apps' builds are gone.

## 0.4.5 — 2026-10-04

**The apps are now three places, Sessions, Machines and You. One of your
machines can make the Claude token for your phone, and a runner says what its
sessions will run on.**

- **Sessions, Machines and You.** Sessions is your sessions and what they are
  waiting on. Machines is the boxes and runners and how they are. You is your
  account, your credentials and the one-time setup. People, Revoke host and
  revoking someone's device are offered to admins only. An admin can switch to
  the member view to see exactly what a member sees, then switch back.
- **Finish setting up.** Once you are signed in and no Claude login is kept for
  you, Sessions shows a card that takes you through signing in to GitHub on
  the phone and keeping a Claude login, so a runner no longer joins and then
  refuses the session it was started for.
- **Make the Claude token on one of your machines.** Claude setup now offers
  to run `claude setup-token` on a machine you pick. The phone opens the
  sign-in page, you paste back the code it shows, and the token comes back
  sealed to your phone. The fleet passes on only the page's address and the
  sealed reply. A box still on 0.4.4 says it cannot, and pasting a token works
  as before.
- **No minter key to paste.** The phone and `fleetwright-claude-login` look the
  key up from the fleet's address, and a key that changes reaches every phone
  with nothing to paste again.
- **Runner repositories come from a template.** Make one from
  github.com/TheTechNetwork/Fleetwright-Runners-Template, install the GitHub
  App on it, and press **Check and save**.
- **A session keeps the tools it installs.** What a session installs with npm,
  pip, pipx, go or cargo now goes under `/work/.tools` and is still there after
  its box restarts. Downloads are cached for each person, so the next session
  does not fetch the same packages again. This needs the new session image,
  which the box offers under Apply update. `FLEETWRIGHT_SANDBOX_CACHE=0` turns
  the cache off.
- **Fixes.**
  - The phone's GitHub sign-in could fail with "The refresh token passed is
    incorrect or expired": two renewals at once spent the same single-use
    token. It now renews once at a time, and a sign-in that has run out asks
    you to sign in again.
  - Linked on machines: a credential's row and its Test now agree when it is
    linked on more than one machine. The Test answer shows under its own row
    and names the machine it ran on, and a fault reads as a plain sentence.
  - A runner no longer says nobody has connected a Claude account when its
    sessions run on its owner's Claude login or the repository's API key. A
    runner still fetching its login is shown as not known yet, and sends no
    notification.
  - A start made just after the fleet restarts waits up to 20 seconds for
    machines that have only just reconnected, instead of refusing.
  - A phone that once saved the minter key by hand seals to the current key.

Hosts still speak protocol 6. A box on 0.4.4 keeps working and lacks only the
token-making and the session tool changes above.

## 0.4.4 — 2026-10-02

**Temporary machines come from your own GitHub repository, and your phone can
start one with no permanent box. Your GitHub, Cloudflare and Claude sign-ins
and your secrets are kept once, in a vault, for every box you approve.**

- **Start machines from your phone.** Under Settings, Runners from this phone,
  save the minter key whoever runs your fleet gave you and sign in to GitHub.
  The phone then asks GitHub for machines itself, so no permanent box has to
  be online. `fleetwright-mcp` on a computer does the same when it can find a
  GitHub token.
- **Your vault.** In the same place, keep GitHub and Cloudflare by signing in,
  add named secrets, and approve your boxes. Approve a box only when the
  fingerprint the phone shows matches what `fleetwright-sidecar identity`
  prints on it. An approved box gets what is kept within ten minutes, and
  loses it within ten minutes of being removed. Anything linked on a box
  itself still wins.
- **Runners on your Claude subscription.** Paste a token from
  `claude setup-token` on the phone, or deposit one with
  `fleetwright-claude-login`, and the runners you start use your subscription
  instead of the runner repository's API key.

- **Your own runner repository.** Under Add a machine, enter a public
  repository with the runner workflows in it and press **Check and save**. The
  check shows what it found (public, GitHub app installed, Actions write, which
  machines) and saves only when everything passes. The machines you ask for
  then run on that repository's free Actions minutes, and no operator step is
  needed.
- **A session on a new machine.** New session's Where row offers a new Linux,
  macOS or Android machine. The fleet asks GitHub for it and starts the
  session once it has joined, which takes a few minutes.
- **Private code on a runner.** With the GitHub App key set up on the fleet
  (see `docs/github-app.md`), a runner's git gets a token for the one
  repository it is fetching, for one hour. Without it, runners reach public
  code as before.
- **Context and account usage.** Each session shows how full its context
  window is. Each linked Claude account shows what it has left in its current
  windows, as one figure per account however many boxes it is linked on.
- **The sidecar has its own hub token**, limited to the commands it sends.
  The next `--upgrade` moves it off the operator's token.
- **Fixes.** A checkout box restarts on new code after an update instead of
  running the old code until someone restarts it. `/identity` and `/enroll` say
  which account to run them as rather than suggesting a reinstall. A runner
  started with an API key no longer stops at the CLI's question about using
  it, nor at the Bypass Permissions warning. A Claude account linked to a
  runner is used instead of the repository's API key. The macOS installer no
  longer fails to reload a daemon it has just stopped. The macOS host is now
  installed for real on a GitHub runner in CI.

Hosts speak protocol 6. An older box keeps working, but cannot check a runner
repository or dispatch to one, and says so rather than failing. It gets
nothing from the vault until it is upgraded.

For whoever runs the fleet: phone sign-in, the vault and Claude logins on
runners need the minting Worker's secrets. Run the Worker workflow by hand on
`main` with **sync_app_key** ticked (`docs/vault.md`).

## 0.4.3 — 2026-09-29

**One fix: a grant now changes the recorded answer.**

- **`sudo fleetwright grant reboot on` takes effect.** On 0.4.2 it wrote the
  sudoers rule and restarted the hub, but left `FLEETWRIGHT_SYSTEM_REBOOT=0`
  in `/etc/fleetwright.env`, so the hub came back refusing the reboot the rule
  allowed. The installer recorded the answer with the writer that only fills
  an empty value, which is right for a pasted token and wrong for a decision
  being changed. A grant now overwrites the recorded answer, on and off, and a
  box that recorded 1 can have it withdrawn the same way.

## 0.4.2 — 2026-09-29

**Two fixes from the first real run of 0.4.1 on a Pi.**

- **Check for updates asks apt now, not as of this morning.** On a box apt
  owns, Check read apt's answer before refreshing the package lists, and only
  refreshed them at all when they were more than six hours old — a limit meant
  for the sidecar's own poll, not for a thumb on a button. A box on 0.4.0 went
  on saying 0.4.0 was the newest in apt for hours after 0.4.1 was published.
  Check now fetches the lists first, every time it is pressed, with a minute
  between fetches so a double tap does not run apt twice. The sidecar's
  fifteen-minute poll keeps its rate limit.
- **`sudo fleetwright grant reboot on` works.** On 0.4.1 it stopped at
  "NODE_BIN: unbound variable" and changed nothing: the grant runs before the
  installer finds its node, and recording the answer needs one. It finds it
  first now.

## 0.4.1 — 2026-09-29

**The sidecar runs as its own account, a box tells the app what it allows, and
updating Fleetwright no longer means upgrading the operating system.**

- **Apply update and Apply system upgrade are two doors.** Apply update now
  installs the `fleetwright` package alone; Apply system upgrade takes
  everything else and holds `fleetwright` while it runs, so neither can move
  the other by accident. The OS count leaves the package out, so one release is
  reported once and "Nothing to upgrade" is true when only Fleetwright is
  waiting. A box still on the old grant is refused once and told the two ways
  out; this release's install repairs the grant, so that happens at most once.
- **A grant is one line on the box.** `sudo fleetwright grant reboot on` (or
  `reboot off`, `upgrades on`, `upgrades off`) replaces the four-step recipe
  the refusal used to print; `sudo fleetwright grant` alone says what this box
  allows. A deb install asks the same two questions through debconf, and
  `sudo dpkg-reconfigure fleetwright` asks them again. Both apps now show
  "Allowed from the app" per box and draw Reboot and Apply system upgrade only
  where the box would not refuse them; where it would, the line to type is
  there instead, copyable. A box too old to say keeps its buttons.
- **The sidecar runs as its own account.** The installer creates
  `fleetwright-sidecar`, a system account with no login, and the sidecar's
  service runs as it; sessions keep running as the user they always did. The
  process holding the coordinator connection can no longer read anybody's
  Claude or provider credentials, and the process running sessions can no
  longer read the box's fleet identity. On a packaged box this happens on the
  next update, once: the key directory and `/etc/fleetwright-sidecar.env`
  change owner. A box installed from a checkout keeps the old shape until
  somebody runs `sudo install/install.sh` again. `enrol`, `identity` and
  `doctor` now run as that account: `sudo -u fleetwright-sidecar fleetwright-sidecar doctor`.
  Still true, and written down: the sidecar holds the hub token, so this stops
  it *reading* credentials, not writing one.
- **A host behind a NAT that dies is noticed.** The sidecar sends a heartbeat
  every twenty seconds and drops a connection that stays silent, then
  reconnects; on Cloudflare the coordinator answers without waking anything.
  Before this a host whose connection had gone dead behind a router looked
  online until somebody tried it. The sidecar also dials with Node's own
  WebSocket now; nothing changes on the wire.
- **Under the hood.** The per-session hook sockets live under
  `/run/fleetwright`, the hub's own runtime directory, rather than the
  sidecar's; a box that set `FLEETWRIGHT_SANDBOX_HOOK_SOCKET_DIR` keeps its
  path. The two beta reports are kept in `docs/` rather than on branches nobody
  merged, and contributors get a test-audit skill beside the review one.

## 0.4.0 — 2026-09-29

**A pin comes with the one line that installs the box, and no box runs its own
coordinator any more.**

- **Install and join in one line.** Every pin the app mints now comes with the
  command that spends it: `curl -fsSL https://<your fleet>/install | sudo FLEETWRIGHT_ENROL_PIN=123456 sh`.
  Paste it on a fresh box and it installs, enrols and starts with nobody at the
  keyboard; the pin rides as an environment variable, never in the URL, so it
  is in no request log. Both apps show the line beside the code, with a copy
  button.
- **The coordinator runs on Cloudflare, and nowhere else.** The installer no
  longer asks whether to run one on this box, and the command that did is
  gone. A box that ran its own finds that unit retired on its next update and
  is told, in the installer's output, where the fleet meets now. For whoever
  will not have a Cloudflare account, `worker/Containerfile` runs the same
  Worker under `workerd` on a box you own; CI builds and drives it on every
  change, but it has not carried real hosts for a week yet, so the install
  guide still says Cloudflare.
- **Joining works where nobody is watching.** `fleetwright join` from cron,
  Ansible or a container used to print a `/dev/tty` error at every question;
  it is silent now and takes the defaults. A box that enrolled as one name and
  woke up as another (cloud images rename on first boot) is no longer refused
  with its own key: the name the coordinator accepted is recorded beside the
  key. The closing summary names the host.
- **Five things the fleet forgot, kept.** A runner enrolled with a temporary
  pin is now actually retired when its job ends; the person who minted a pin is
  recorded as the owner; the founding admin's record is never swept, so a
  fleet whose phones were all revoked does not get re-founded by a stranger; a
  revoked machine leaves the list at once rather than at the next restart; and
  a GitHub Actions runner dials under the name it enrolled with.
- **apt on a Raspberry Pi is quiet.** The source line names the box's
  architecture, so `apt update` stops saying this repository has no armhf, and
  the index carries a date, so an unchanged repository is not re-downloaded on
  every run. A box with the old line: `sudo sed -i 's/^deb \[/deb [arch=arm64 /' /etc/apt/sources.list.d/fleetwright.list`.
- **Under the hood.** Sign-in to GitHub and Cloudflare from the app, and the
  discovery of any OpenID provider, go through `oauth4webapi` rather than
  code of our own. The MCP server's authorization flow was driven cold by the
  official MCP client and needed no change.

## 0.3.2 — 2026-09-29

**A machine that has gone quiet can be re-keyed from the app, and an update
says what is in it.**

- **Every enrolled machine is listed, reporting or not.** Reinstalling a box
  under its existing name asks for a pin minted for that name, and the app
  could not mint one because a machine that was not reporting was not on
  screen. It is now: the fleet list shows every enrolled machine, marked "not
  reporting" or "revoked", with when it was last heard from, and its page
  offers Replace key the same as a reporting one. Android says when each
  machine was last seen too.
- **Check for updates says what is waiting, not only how much.** The reply
  names the operating-system packages apt has waiting, and for a Fleetwright
  release prints the changelog for every version between the one the box
  runs and the one waiting. Notes that could not be fetched say so rather
  than showing nothing; the row itself still shows the count.

## 0.3.1 — 2026-09-29

**What the first apt-installed boxes found, fixed.**

- **A session runs as the person who started it, on every box.** A host
  without sandboxing used the box's own Claude login, and a fresh apt box has
  none — so the account you linked from the app was ignored and the session
  opened on Claude's first-run wizard with nobody at the terminal. A direct
  session now gets the linked account the way a sandboxed one always has.
  `fleetwright doctor` asks whether anybody has linked an account, not whether
  the box is logged in.
- **Sessions on an apt box no longer start with a hook error.** The
  SessionStart hook could not find node, because the package keeps its Node
  out of the shell's path on purpose. The hook now names that node, and an
  installed hook is rewritten on upgrade.
- **The coordinator address can be typed without `https://`**, in the
  package's install questions as well as in `fleetwright join`.
- **`join` with a pin enrols on a box without systemd**, such as a container,
  instead of writing the address and dropping the pin.
- **Re-running the installer no longer tries to rebuild a sandbox image it
  already has.**

## 0.3.0 — 2026-09-29

**The product is Fleetwright now, everywhere, and a box installs from apt.**

This project started as a spin-off of agent-hub and kept the name in its
services, its directories and its command. Everything is named Fleetwright:
the command is `fleetwright` (`fw` for short), the units are
`fleetwright.service` and `fleetwright-sidecar.service`, the directories are
`/opt/fleetwright` and the env files `/etc/fleetwright.env` and
`/etc/fleetwright-sidecar.env`. **A box on the old names moves
itself over on its next install or update**, keeping its host key, its
enrolment and its sessions — the coordinator sees the same host it always
did. The old commands and unit names keep working as aliases, so a script or a
habit that says `agent-hub` is not broken by this.

**Installing a host is three lines.** Deploy the coordinator, then on the box:

    sudo apt install fleetwright
    sudo fleetwright join fleet.example.com

The package carries its own Node, kept current by the same dependency updates
as everything else, so a bare Debian or Ubuntu machine needs nothing first.
`join` checks the address answers as a coordinator before it writes anything,
defaults to https, and hands over to the same wizard the one-liner runs, so
the pin is asked for on the terminal you typed into. A box installed from apt
is updated by apt: `/update` says so and offers `apt upgrade` instead of
fetching a release itself, and the channel is pinned to stable. The repository
is `fleet-apt.thetech.network`, signed, and the README has the two lines to
add it. The one-liner still works and is unchanged for a box that has it.

**Also**

- **A packaged update reverts itself if the new release does not come up.** A
  watchdog outside the process waits for the updated host to confirm it is
  running; if it never does, the previous release is switched back to and the
  failed one is quarantined rather than deleted, so an update can no longer
  strand a machine nobody can reach.
- **A release-installed box refreshes its session image on `/update` too.**
  The image is published separately from the release and used to be pulled
  only on checkouts, so a packaged box could report "up to date" while running
  session bytes from weeks earlier.
- **A protocol bump no longer deadlocks a fleet.** A host held back by protocol
  is offered the newest release it can run, and a fleet stranded on the rolling
  channel has a button to bring it back.
- **The credentials screen says what the host found.** After connecting a
  provider it reads the refreshed answer: connected says so, and a connect that
  stored nothing says that, instead of "Checked with GitHub" above a row
  reading "not connected".
- **Anonymous enrolment is confined to the coordinator's own loopback**, and
  nine hardening recommendations from a review were checked against the code
  and applied.
- **Both phones record a masked session replay, only when something broke**,
  so a crash report shows what led to it without showing what was on screen.

## 0.2.3 — 2026-09-05

**For operators, and it matters if you have a box on v0.2.2.**

v0.2.2's installer could not run from inside a release. The lay-out block read
`$CHECK_ONLY` before the argument loop assigned it, which is fatal under
`set -u` — and it only ever evaluated on a packaged box, so no install from a
checkout could reach it. The first machine to convert itself found it in four
seconds:

    running the installer from the release
    install.sh: line 62: CHECK_ONLY: unbound variable

Nothing was damaged by it: the release is laid out beside what is running and
the units are only re-pointed at the very end, so a box that hit this stayed on
the code it was already running. **Converting a box needs this release** — the
installer that runs during a migration is the one inside the release, so the fix
had to ship in one.

**Also**

- **Moving a box onto packaged releases is offered by the installer**, rather
  than being a capability nothing called. Re-run the one-liner and it asks — yes
  by default on a fresh box, **no** on one that is already running, because it
  restarts the services. `--from-source` keeps the checkout for a machine you
  edit.
- **A half-finished migration resumes.** It used to see the release directory a
  failed attempt left behind and answer "already on the packaged layout —
  nothing to do", which is indistinguishable from success and left the box
  exactly as it was.
- **A release is checked before it is switched to.** Its installer has to start,
  or the migration refuses and says so without moving anything — the sha256
  proves the tarball is the right one, not that what is in it runs.
- **A session that fails to start says what it printed.** It used to end with
  `tmux attach -t <name>`, which is a remedy only a shell can apply. The last
  lines of the session's own output are in the message now, with buttons for the
  rest.

## 0.2.2 — 2026-09-04

**Two things you can now do from your phone that used to need a terminal on the
machine, and a fix every operator should read.**

**In the apps**

- **Choose which releases a machine installs.** A picker on the host row:
  `stable` takes published releases, `rolling` takes the newest build as it is
  merged. It installs nothing by itself — it decides what the next update is
  allowed to be. A machine whose channel is set in its own configuration shows
  the answer and says it cannot be changed from here.
- **Readmit a revoked host, or replace a host's key, from the host row** —
  swipe on iOS, a button on Android. Both were deliberately refused for an
  unbound pin, and both refusals named a remedy that until now only a shell
  could apply.
- **A packaged machine can see its own updates.** It reported "cannot tell" for
  as long as the packaging existed, because the check counted git commits and a
  release has none. Both apps now show what a machine found waiting for it.

**For operators**

v0.2.1 published the first host package this project has ever released — and
its manifest said `"protocol": 2` for code that speaks v3. The builder read that
number from an environment variable nothing set, falling back to a literal that
was correct the day it was written.

That is the dangerous direction: a v2 host reading it sees its own number,
concludes the release matches, installs v3 code and strands itself from its
coordinator — the exact failure the field exists to prevent, caused by the
field. **The number now comes from the protocol itself**, so it cannot drift
again, and `v0.2.1`'s host package should not be installed.

The installer now records where a machine's releases come from, derived from
the repository it was installed out of — so a fork's boxes take the fork's.
Existing boxes pick this up on `install.sh --upgrade`, without which they keep
reporting that they do not know where to look.

**Also**

- **`install.sh --upgrade`** brings an already-enrolled box onto new code with
  no questions, restarts the services, and tells you whether its protocol still
  matches the coordinator's. An unattended install used to put new code on disk
  and leave the old code running.
- **Nothing is destroyed before the install is known to be possible.** A box
  could be taken apart — services stopped, identity deleted — and then refused
  at the Node version. It refuses first now.
- **`curl .../prereq | sudo sh`** installs a new-enough Node with nvm, into the
  run user's home. Separate on purpose: changing how a machine gets software is
  not a thing an installer does on your behalf. Nothing system-wide, and
  `rm -rf ~/.nvm` undoes it.
- **`curl .../install | sudo sh` carries the fleet's address**, so the installer
  no longer asks which coordinator to join — you said it by typing the URL.
- **The installer no longer refuses a box that already had the right Node.** It
  took the first `node` on `PATH`, which on Debian is the distribution's 20, and
  never looked at the newer one nvm had put in the run user's home. Clean hosts
  worked; the boxes most likely to be upgraded did not.
- **An upgrade that fails now says which package broke.** It reported whatever
  came last, which was usually debconf recovering — the tidying after the
  error, quoted as the error. `install.sh --repair` re-runs the parts of an
  install that are safe to repeat, for a box left half-configured.
- **The admin token is optional.** A coordinator with sign-in configured and no
  `AGENT_FLEET_API_TOKEN` is not an open one; what it still refuses to run
  without is *any* way in at all. Most forks need never set one.
- **A release can go out to a fraction of the fleet.** `RELEASE_ROLLOUT` is a
  repository variable, so widening one is a setting rather than a commit, and
  each host's position is stable across versions in a way that does not put the
  same boxes first every time.
- **The docs were swept against the code**, end to end: what shipped now says
  so, and what did not still says that. Start at `docs/coordinator-deploy.md`
  if you are standing up a coordinator of your own — there is a Deploy to
  Cloudflare button now, and it asks for what it needs up front.

## 0.2.1 — 2026-09-02

**Sessions can be given a task.** Starting a session used to open an empty
prompt: correct, and never what anybody expected from a button labelled Start.
Both apps now offer a **Task** picker on the start sheet, and a session started
with one comes up already working on it. Pick nothing and it starts idle — and
now says so out loud instead of leaving you to find out.

A task is a **profile**: a file on the machine that runs the session. The app
sends its name and never its words, so what a session is told to do is chosen
on the box rather than over the network.

Three profiles ship on every host, ready to run:

- **Bootstrap a `renovate-config` repository** — a shared Renovate preset, with
  the one line other repositories need to extend it.
- **Bootstrap a `.github` repository** — the org-wide issue forms, PR template,
  `CONTRIBUTING` and `SECURITY` that GitHub actually inherits.
- **Bootstrap a `.claude` repository** — shared skills, agents and commands.

Each one asks which account or organisation to create under rather than
guessing, and reports back with the URL.

**Also in this release**

- A **session kind** can carry a task and a host, so "start an orgi session"
  spoken to Siri or Assistant does the whole thing. On Android a kind could not
  name a host at all before this; now it can.
- The **demo fleet and the product page** moved to their own Cloudflare Worker,
  away from the coordinator that holds real sessions.
- **`fleetdemo.thetech.network/docs`** is a page you can send somebody, and the
  README has a Deploy to Cloudflare button.
- **Push notifications are encrypted end to end.** The session name and the
  question in a notification are readable by your phone and by nothing in
  between — not by Apple, not by Google, not by us. Takes effect once the apps
  ship their half; until then nothing changes.

**For operators:** this is **protocol v3**. Update your hosts *before* the
coordinator — a v3 host and a v2 coordinator refuse each other by name, so the
window is loud rather than subtly wrong. `agent-fleet update --restart` from
the app does it without a shell. Profiles live in
`/var/lib/agent-hub/profiles/<name>.md`; adding one needs a shell on that box,
which is the point.

## 0.2.0

The first release with this file. Earlier history is in `git log` and in
`docs/`, which is where the reasoning has always lived.
