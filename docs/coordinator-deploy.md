# Deploying the coordinator to Cloudflare

§4's reasoning, which has not changed: you own no port, no VM, no cert and no
tunnel daemon. Hosts open an outbound WebSocket, a Durable Object pins it, and
the phone speaks HTTPS to the same origin. This is **not a tunnel** — nothing is
aimed at your boxes; they are ordinary clients.

Ours answers on **https://fleet.thetech.network**, configured as a custom
domain in `wrangler.production.toml` — the file that is ours and says so.
Yours answers on the **workers.dev** URL the deploy prints, until you add a
domain of your own to `worker/wrangler.toml` (a commented example is in the
file; `custom_domain = true` makes Cloudflare create and manage the DNS record
and the certificate, so there is nothing to point anywhere by hand).

Whichever hostname you end up on is load-bearing in one specific way: §5 has
each host PIN the coordinator origin it will talk to, so changing it means
editing every host's `/etc/fleetwright-sidecar.env`. Pick one you intend to
keep — which is the argument for putting a domain on it before enrolling a
fleet, not after.

## Deploy

From nothing, with a free Cloudflare account and Node on any machine — this
does not have to be, and usually is not, a fleet box:

```sh
git clone https://github.com/TheTechNetwork/Fleetwright
cd Fleetwright/worker
npm install
npx wrangler deploy --config wrangler.minter.toml  # opens a browser login the first time
npx wrangler deploy
npx wrangler secret put FLEETWRIGHT_FIRST_ADMIN    # your own address: you@gmail.com
```

The first line is the **minting Worker**, which the coordinator is bound to and
so has to exist first. It holds nothing until you give it the GitHub App key,
and until then it mints nothing — runners reach public code, as they always
did. [runner-central.md](./runner-central.md#where-the-key-lives) is what it is
for and how to give it the key.

That deploys `worker/wrangler.toml`, which is **the fork-safe default on
purpose**: no routes, so it answers on the workers.dev URL the deploy prints;
`[vars]` holding only our two public sign-in identifiers, so it admits nobody
you have not named and reaches nothing of ours. What each absence means, and
what to set, is a comment in that file — the rest of this page walks the ones
that matter.

**Signing in is the only way in.** Without `FLEETWRIGHT_AUTH_ISSUERS` and
`FLEETWRIGHT_AUTH_AUDIENCES` the Worker answers 503 to everything and says
sign-in is what is missing — a coordinator nobody can authenticate to is not
open, it is unusable, and it should say so at boot rather than one 401 at a
time. The fork-safe config carries both, so a fresh deploy runs.

**The first admin is the person you name, and only them.**
`FLEETWRIGHT_FIRST_ADMIN` is your address. It is not a credential: knowing it
opens nothing. That address is allowed to sign in by being named, and its
first verified sign-in, on a phone or at `/me`, is made the fleet's admin.
Anybody else who signs in first is a member. There is no admin token to fall
back on; [below](#the-admin-token-is-gone) says what that costs and how an
admin is recovered.

**A coordinator deployed before the rename holds its secrets twice, and reads
only one of them.** Its first secrets were put as `AGENT_FLEET_*`, and CI has
since put the same ones as `FLEETWRIGHT_*`. The Worker reads the new names and
nothing else. It used to fall back to an old name whenever the new one was
missing or empty, so deleting or blanking the admin token's secret brought
back the `AGENT_FLEET_API_TOKEN` it had replaced, and blanking
`FLEETWRIGHT_AUTH_ALLOW` brought back the old allowlist. Now deleting the new
name leaves the fleet without that secret, which is what deleting it means.
The deploy reads only the new names from the repository's Actions secrets too.

That makes the old copies inert, not gone. `npx wrangler secret list` shows
which names the Worker holds; delete each `AGENT_FLEET_*` and `AGENT_HUB_*`
one with `npx wrangler secret delete`, and the same names from the
repository's Actions secrets and variables. Nothing in CI does this for you,
because it changes a live deployment.

**A coordinator that still has only the old names** loses each setting that has
no new copy. An old admin token is ignored under either name. With no
`FLEETWRIGHT_AUTH_ALLOW` a new sign-in is refused unless the person was
invited or named as the first admin, though phones already signed in keep
their credentials.
Without the push keys notifications go to the log, and without the client
secrets a person links GitHub or Cloudflare by pasting a token rather than
signing in to it. Put each one under its new name, with `wrangler secret put`
or in the repository for the deploy to sync (a secret, or for the allowlist a
variable), and it comes back.

### The Deploy to Cloudflare button

The product page carries one. It clones this repository into your own GitHub
account and wires the copy to Workers Builds, so pushes to your copy deploy
your coordinator — which is a fine arrangement if you want one.

**Check the deploy command in the dialog: it must be `npm run deploy`.** The
Worker lives in `worker/` of a repository that also holds the host software,
and it imports fleet code from outside that directory — so Cloudflare's
automatic project configuration, which looks at the repository root, finds no
Wrangler config and would configure the wrong thing, and pointing the button
at the subdirectory would break the imports. The root `package.json`'s
`deploy` script exists precisely so the dialog has a correct command to
pre-fill: it installs the Worker's dependencies and deploys from `worker/`,
with the whole repository present.

**The dialog asks for two values up front** — `FLEETWRIGHT_FIRST_ADMIN` and
`FLEETWRIGHT_AUTH_ALLOW` — because `.dev.vars.example` declares them and
`package.json`'s `cloudflare` field describes them, which is the mechanism
Cloudflare's deploy flow reads. So a button deploy comes up already knowing
who its admin is and who else may sign in. Neither is a credential.

Deliberately not asked for: the two sign-in identifiers. They are `[vars]`,
already in `worker/wrangler.toml` as below — public values whose changes
should be a reviewable diff, and collecting them as dialog secrets would set
up exactly the vars-versus-secrets namespace collision that file warns about.
So after the button, what remains is signing in as the address you named and
adding a machine from the app.

#### How updates reach a button deployment — they do not, until you merge

The repository the button made is a **copy, not a fork**: GitHub offers no
sync button on it, and nothing of ours can push to it. What Workers Builds
watches is *your* copy — every push to its production branch redeploys your
coordinator — so an update is a merge you run:

```sh
git clone https://github.com/<you>/<your-copy> && cd <your-copy>
git remote add upstream https://github.com/TheTechNetwork/Fleetwright
git fetch upstream && git merge upstream/main && git push
```

The push is the deploy. Your own changes — the sign-in `[vars]`, a route —
ride through the merge; a conflict means you and upstream edited the same
lines of the same file, which for `wrangler.toml` is a diff worth actually
reading rather than resolving on autopilot.

**Update the hosts in the same act, and hosts first.** The protocol version
is exact-match, and the two halves of your fleet track different remotes: a
box updates from wherever it was installed from — its clone's origin, or
`FLEETWRIGHT_RELEASE_MANIFEST` for a packaged host, ours unless you changed
them — while your coordinator updates only when you merge and push your copy. On a protocol bump that means hosts can move and leave
your coordinator behind, or the reverse; the window is loudly broken rather
than subtly wrong (`unsupported_version`, both directions), and
`install.sh --upgrade` tells you whether a box's protocol still matches its
coordinator, which is the check to believe. Run the hosts' update, then push
the merge.

If owning a copy is more maintenance than you wanted, the terminal path above
has none: it deploys from this repository directly, and an update is
`git pull` and the same `npx wrangler deploy`. The button's trade is
auto-deploy-on-push in exchange for being the one who pushes.

### Sign-in

Three values besides the first admin. Without the first two the coordinator
answers 503 to everything and says so, because there is no other way in.

**Two are `[vars]`, not secrets.** `FLEETWRIGHT_AUTH_ISSUERS` and
`FLEETWRIGHT_AUTH_AUDIENCES` are public identifiers — who may vouch for a
person, and which app the ID token must be for. `worker/wrangler.toml` already
has these two lines in `[vars]`, **verbatim**; keep them as they are. They are
ours, and using them is what lets people sign in to *your* coordinator with
the App Store and Play builds, with no Apple or Google setup of your own (the
fork section below explains why that works):

```toml
FLEETWRIGHT_AUTH_ISSUERS = "https://accounts.google.com,https://appleid.apple.com"
FLEETWRIGHT_AUTH_AUDIENCES = "network.thetech.fleetwright,654943059314-kosvngt4ggmdguksogppoiglo48nvm2i.apps.googleusercontent.com"
```

Vars rather than secrets, deliberately: they deploy with the code, so what a
coordinator will accept is **a reviewable diff**, not a value somebody typed
into a prompt at midnight and cannot later account for. This page used to say
`secret put` for all three, which was wrong twice over — it hid the values in
a place nobody reviews, and Cloudflare keeps vars and secrets in one
namespace, so a secret whose name is already a `[vars]` key collides at deploy
time.

**The third is a secret.** `FLEETWRIGHT_AUTH_ALLOW` decides who is allowed in,
and a list of the addresses that can reach your fleet does not belong in a
repository — the fork-safe section below records how it briefly was one, and
what that cost:

```sh
npx wrangler secret put FLEETWRIGHT_AUTH_ALLOW    # e.g. you@gmail.com,@your-domain.example
```

**The audience is two values, and they are not symmetrical.** Apple issues its
ID tokens for the **iOS bundle id**. Google issues them for the OAuth **web**
client id — `client_type: 3` in `google-services.json` — which the Android app
names as its server client. It is *not* either of the Android client ids in
that same file; those are what the request is authorised by, while the web
client is what the token is issued *for*, and `aud` is what gets verified.

**The allowlist is matched against the verified email in the ID token**, so it
has to be the address actually signed in with rather than the one that ought to
work. A bare `@domain` matches the whole domain; anything else must match in
full, case-insensitively. `@thetech.network` on its own would refuse the person
who owns this fleet, whose Google account is a gmail one — and the refusal reads
"… is not on this fleet's list", which is accurate and sounds like a bug.

Sign in with Apple will present whatever address that Apple ID uses, which may
be a third address again. Add it once it is known.

`FLEETWRIGHT_AUTH_ALLOW` empty allows **nobody** but the first admin and the
people invited. That is deliberate: a coordinator that has not been told who
is allowed should refuse everyone rather than everyone.

### Hosts

There is nothing to set. A host generates its own keypair, presents the public
half once with a six-digit pin, and signs a fresh nonce on every connection —
see [`trust.md`](./trust.md).

**Sign in on a phone first, then add machines from it.** The address named in
`FLEETWRIGHT_FIRST_ADMIN` is the fleet's admin once it signs in; Machines ›
Add a machine mints a pin and shows, beside it, the one line that installs a
fresh box and joins it:

```sh
curl -fsSL https://your-coordinator/install | sudo FLEETWRIGHT_ENROL_PIN=123456 /bin/sh
```

The pin rides as an environment variable on the command line, never in the
URL — it does not reach the coordinator's request log, and the shim `/install`
serves stays an address and nothing else. Ten minutes, single-use, and spent by
the installer before it starts the sidecar. A box that is already installed
takes the pin by hand instead, as the service user:

```sh
fleetwright-sidecar enrol 123456
```

The line appears only when this coordinator publishes an installer
(`FLEETWRIGHT_INSTALL_URL`); without one the app shows the two-step form.

**With no phone to hand**, sign in in a browser at `/me` on the coordinator's
address and use Add a machine there; it mints the same pin and the same line.
Minting a pin always takes a credential issued to somebody signed in, a
phone's or an MCP client's; [`deployment.md`](./deployment.md#credentials)
has the curl with one. What the installer checks on the machine, and how to
name the account it runs as, is in
[`deployment.md`](./deployment.md#which-account-runs-the-line).

### The admin token is gone

The coordinator used to accept a shared break-glass admin token. It was removed
on 10 December 2026, because it named nobody, could stop every session and
revoke every host, and could not be revoked from one person.

**For anybody running their own coordinator:** from this release the
coordinator ignores `FLEETWRIGHT_API_TOKEN`. Before you update, make sure an
admin can sign in on a phone, and that `FLEETWRIGHT_AUTH_ISSUERS` and
`FLEETWRIGHT_AUTH_AUDIENCES` are set, or the coordinator will answer 503 to
everything. After you update, `npx wrangler secret delete
FLEETWRIGHT_API_TOKEN`, and delete the repository secret of that name if CI
synced it. In a container, drop the `-e FLEETWRIGHT_API_TOKEN=` line. To
recover an admin later, set `FLEETWRIGHT_FIRST_ADMIN` to their address and
deploy (or restart the container with it): their next verified sign-in is
made admin once, recorded as `admin.recovered`, and leaving the setting in
place does nothing more.

**What is lost, plainly**: there is no way into a fleet when sign-in itself is
broken, a provider outage or a wrong audience in the config. What still works
then is every device credential already issued, every host and session, and
every MCP client holding a token. What stops is new sign-ins, and anybody
whose only phone is lost at the same time. The fix is the configuration, by
whoever can deploy.

Optionally, for push:

```sh
npx wrangler secret put FLEETWRIGHT_FCM_SERVICE_ACCOUNT < service-account.json
```

Base64 of that file is accepted too, and is what you want if this coordinator
ever moves to a box — see [`push.md`](./push.md).

## In a container: the same Worker, on a box you own

For whoever will not have a Cloudflare account. This is **not** a second
implementation and must never become one: `worker/Containerfile` builds the
bundle `wrangler deploy` would ship and runs it under `workerd`, the runtime
Cloudflare runs it on, with the Durable Object's SQLite on a volume.
`worker/workerd.capnp` is the whole configuration; every variable the Worker
reads arrives as an environment variable.

```sh
# from the repository root, not worker/ — the Worker imports ../src
podman build -f worker/Containerfile -t fleetwright-coordinator .
podman run -d --name coordinator -p 8787:8787 -v coordinator-state:/data \
  -e FLEETWRIGHT_FIRST_ADMIN=you@example.com \
  -e FLEETWRIGHT_AUTH_ISSUERS=https://accounts.google.com,https://appleid.apple.com \
  -e FLEETWRIGHT_AUTH_AUDIENCES=network.thetech.fleetwright,654943059314-kosvngt4ggmdguksogppoiglo48nvm2i.apps.googleusercontent.com \
  -e FLEETWRIGHT_AUTH_ALLOW=you@example.com \
  -e FLEETWRIGHT_PUBLIC_ORIGIN=https://fleet.example.com \
  fleetwright-coordinator
```

**Put TLS in front of it.** It listens on plain HTTP on 8787; hosts pin the
origin and phones speak HTTPS, so `FLEETWRIGHT_PUBLIC_ORIGIN` is the `https://`
address your proxy answers on, and every URL the coordinator hands out is built
from it.

**What is proven, and what is not**, stated because the decision in
[`auth-and-join.md`](./auth-and-join.md) was to put this in the install guide
only after a week under real hosts. On every change to the bundle,
`scripts/container-smoke.sh` — the `container` job in `worker.yml` — builds this
image, starts it with a volume, signs an admin in through a stub issuer it
serves, mints a pin, enrols a real host with `fleetwright-sidecar enrol`,
restarts the container, and shows the host is still known and a pin minted
before the restart still spends after it. Then it makes a join token for a
new name and spends it with the installer’s own `join_with_token`: the machine
is enrolled under that name, its `join.json` is gone, and the token is in
neither the installer’s output nor the coordinator’s log. So the build, the
boot, signing in, pin minting, enrolment, joining with a token and the state on
`/data` are proven on every commit, under docker in CI and podman where it was first run.
It has **not** carried a real host's socket for a week. Four Cloudflare
bindings have no counterpart here and are absent rather than emulated:

| binding | on Cloudflare | here |
|---|---|---|
| `SIGNIN_RATE_LIMIT` | ten sign-ins a minute per address | unmetered — `worker.js` guards every use; rate-limit at your proxy |
| `DIRECTORY_RATE_LIMIT` | in tenant mode only: sixty lookups a minute per address of fleets this coordinator has not looked up lately, spent before the directory is asked; past it, a 429 saying "Too many requests from this address for fleets this coordinator has not looked up lately" | unmetered, guarded the same way: a container in tenant mode asks its directory about every name it is sent, so rate-limit at your proxy |
| `EMAIL` | invitations are sent | an invite says no mailer is configured, and carries no email |
| Sentry | reports to the project's DSN | silent unless you set `SENTRY_DSN` |

So this page still says Cloudflare, and the container is a
[`ROADMAP.md`](../ROADMAP.md) row until the week exists.

## A demo fleet, on its own Worker

**`fleetdemo.thetech.network`**, a separate script:

```
cd worker && npx wrangler deploy --config wrangler.demo.toml
```

It serves two things — the invented fleet in `worker/src/demo.js`, and the
product page at `/docs`. Nothing else.

**It used to be the same Worker on a second domain**, and the argument for that
was real: `worker.js` matched `FLEETWRIGHT_DEMO_HOST` above the host routes, so
a request there never reached enrolment, a websocket, sign-in, or the Durable
Object. It was tested, and the test asserted the *position* of the check.

That is the problem with it. It was an argument about the **order of branches**
inside a bundle that also holds the Durable Object binding, the GitHub App
client secret and the APNs key — and order is a property of code that gets
edited. The coordinator is the thing holding the fleet; it should not also be
the unauthenticated, cacheable surface a stranger loads HTML from.

Now there is no argument to make. `wrangler.demo.toml` has **no
`durable_objects` binding, no `send_email`, no KV and no secrets**, and
`demo-worker.js` imports exactly two files. A bug in it cannot reach a session
because nothing that could is in scope. The config is short enough to read in
one sitting, and reading it is the whole audit.

Two smaller things fell out of it:

- **The demo token now authorises nothing.** It is not checked, because on a
  Worker with no fleet there is nothing to separate a curious person from —
  and a check that can only ever pass is a check nobody maintains. Both apps
  still send it, because a client with no credential is not signed in.
- **The release cadences are separate.** The page describing the product
  changes when the words are wrong; the coordinator changes when the fleet
  does. Shipping the second to fix the first means a deploy that evicts every
  live Durable Object, for a typo.

### Counting visits to the product page

Off unless the repository **variable** `FLEETWRIGHT_EYEBALLED_KEY` holds the
public key (`pub_…`) of an [Eyeballed](https://app.eyeballed.dev) project. The
deploy hands it to the demo Worker, which then adds Eyeballed's one line to
`/` and `/docs`, and a section to `/privacy` that says what is counted. No
committed file sets it and a fork does not inherit it, so a copy reports
nothing. To turn it off, delete the variable and deploy again.

**Only that page.** The apps and the coordinators have no analytics, and the
privacy page and both store listings say so. Do not add the line to a page of
the coordinator or the console: the script sends a page's title and its address
with the query, and those name sessions or carry a sign-in's code. For the same
reason the product page is served without it when its address has a query other
than campaign tags (`utm_…`). `test/product-page-visits.test.js` holds this.

### `/docs` on the coordinator is a redirect

`FLEETWRIGHT_DOCS_URL` in `wrangler.production.toml` points `/docs` at the
demo Worker with a 302. **Unset means 404**, which is the right answer for a self-hosted
fleet: somebody else's private coordinator on their own domain has no product
page to point at. Ours is set; every fork gets nothing.

302 rather than 301 — a permanent redirect is cached by browsers in a way that
outlives the deploy that set it, and this value is one line of configuration
away from changing.

Both apps have a **"Look around the demo fleet"** button that points at it.
There is no longer a paste-a-credential field in either app: asking somebody to
find a token in this document and paste it into a field labelled "credential"
is a fair description of no demo at all. The constants are pinned to this file
by `test/demo-button.test.js`, so changing the host or the token without
shipping both apps fails CI rather than silently leaving installed builds
pointed at a domain that answers nothing.

Getting back in when sign-in itself is broken is not a field on every user's
settings screen either: it is fixing the configuration, by whoever can deploy
([the admin token is gone](#the-admin-token-is-gone)).

## The demo token, which no longer authorises anything

App Store review needs credentials that work, and no reviewer's address is on
anybody's allowlist — so signing in cannot be the answer, and the admin
token that existed then could stop every session in the fleet. That is why a
token of its own exists, in `wrangler.demo.toml`, committed rather than kept secret:

```toml
FLEETWRIGHT_DEMO_TOKEN = "demo-3a2ec7773eabcd4e38a9a880296a4e4b"
```

**`demo-worker.js` does not check it.** When the demo lived in the coordinator,
this string was what separated a curious person from the real routes. On a
Worker with no fleet binding there is nothing to separate — and a check that
can only ever pass is a check nobody maintains, and the maintenance is where
the bug would be. Both apps keep sending it: a client with no credential is not
signed in, and a string obviously prefixed `demo-` is worth more in a log than
in a comparison.

The demo Worker is rate limited to **60 requests a minute per client address** —
far more than a person tapping around an app, far less than anything worth
doing with a free tier. Keyed on the address rather than the credential, so one
abuser cannot lock out an App Store reviewer by exhausting a shared budget.

Everything it answers comes from `worker/src/demo.js` — two invented hosts,
three invented sessions, one of them waiting on a person. Verbs like `start`
and `stop` reply plausibly and change nothing. Every reply carries
`"demo": true`, so a support question is never ambiguous about which fleet
somebody was looking at.

Presented to the real coordinator it is now an **ordinary bad credential**,
which is the answer it should always have had once the demo had a Worker of its
own.

## What a fork needs, and what it does not

Two questions everybody asks, and one of the answers is the opposite of what
people assume.

**Sign-in needs nothing of yours.** The apps mint ID tokens against our Google
and Apple client IDs; a coordinator only verifies the signature against the
provider's public keys and then checks issuer, audience and allowlist. The
identifiers are public — the sign-in section above has them, and they are
committed in `wrangler.production.toml`. Copy
`FLEETWRIGHT_AUTH_ISSUERS` and `FLEETWRIGHT_AUTH_AUDIENCES`, set your own
`FLEETWRIGHT_AUTH_ALLOW`, and people sign in to your fleet with the App Store
and Play builds. **No Firebase project. No Apple Developer account.**

**Push cannot be self-hosted, and that is structural.** A device token is
issued for a *specific app*. `src/fleet/push.js` sends to
`apns-topic: network.thetech.fleetwright` with an APNs key from our Apple team,
and to FCM with a service account for our Firebase project. Your coordinator
has neither, so it cannot wake our app on anybody's phone. Unset those secrets
and push is logged instead of sent, and says so — the apps still work by
pulling.

The alternative is building your own apps: your own bundle id, Firebase
project, Apple team and store listings. That is a real cost and it is
out of proportion to changing one hostname, which is why there is a **push
relay** ([#348](https://github.com/TheTechNetwork/Fleetwright/issues/348)):
your coordinator posts a notification and it is delivered with our
credentials. That relay is **push-apn-relay**, at
`https://push.consultinc.group`, which holds the APNs key and the Firebase
account and serves other apps besides ours ([`push.md`](./push.md), "Through
push-apn-relay"). It has been deployed and answering there since 10
December 2026. A fleet registered on the old relay, on our coordinator's
address, keeps using that one until the owner finishes the move.

**A new coordinator sends through it with an invite, for a key it makes
itself.** Nobody registers a sender on their own: since 10 December 2026
`POST /v1/senders` answers `403 registration_closed` for Fleetwright's app.
Instead, once push-apn-relay's v2 is deployed (its `/v2/status` shows an owner
kid under `invites`):

1. Deploy with `FLEETWRIGHT_PUSH=1`. On its first start your coordinator
   makes a P-256 key pair, keeps it in its Durable Object, logs the public
   half once per start, and shows it at
   `https://<your host>/.well-known/push-apn-relay`.
2. Send that key and your host to the relay's owner, who mints an invite for
   them in this repository's GitHub Actions and sends back a line that starts
   `invite1.`. **That run is public**: its inputs and summary show your host,
   so anybody can see that its operator asked to use the relay. The invite and
   the key are public too, and harmless: only your coordinator's private key
   can use the invite.
3. Set `FLEETWRIGHT_PUSH_RELAY_INVITE` to that line and deploy. The
   coordinator registers by itself: the relay fetches one URL under
   `/.well-known/push-apn-relay/` on your host, which the coordinator
   answers, and from then on every request is signed with the key. The URL
   has to reach the coordinator at the root of that host over HTTPS, with no
   redirect.

[`push.md`](./push.md), "Your own coordinator: an invite for its key", has
the rest: what the log and a test notification say when it is refused, and
`FLEETWRIGHT_PUSH_RELAY_RESET` for a new key. `node scripts/relay-register.mjs`
prints these steps and registers nothing with the push relay. Push then works
with no Apple or Google account of yours. Your coordinator builds each
notification and seals it to a phone that registered a key before it leaves,
so the relay forwards ciphertext and adds only the token, the topic and its
credentials.

**Registered before 10 December 2026?** Then you need register nothing, and
change nothing until the move is announced as done. Your fleet id and secret
are copied to push-apn-relay as a v1 sender, by a one-time import the
operator runs before the old relay starts forwarding ([`push.md`](./push.md),
"The order of the move"). Pointed at the new address before that, your
coordinator is refused there (401) with nothing to fall back to. After it,
you can change one line: `FLEETWRIGHT_PUSH_RELAY_URL=https://push.consultinc.group`, keeping
`FLEETWRIGHT_RELAY_FLEET` and `FLEETWRIGHT_RELAY_SECRET` as they are, since
they are read for push when the new names are not set. Leave
`FLEETWRIGHT_RELAY_URL` where it is: it is the sign-in relay's address too.
Change nothing at all and it keeps working until the old address is retired:
the old relay delivers what you post there as before, and once the import is
done and its forwarding is on, hands it on to push-apn-relay. **v1 ends on 10
March 2027.** To keep notifications after that, ask for an invite as above;
your coordinator keeps sending on v1 until the invite has registered, then
switches to signed requests by itself.

It carries the real payload — a contentless wake was the first design and it is
useless, because the whole point is answering from a lock screen and a wake
cannot carry the options to answer with. So the promise is about **retention**:
nothing about a notification is written down, the device token is used and
dropped, and the only stored state per sender is its public key (a hash of
its secret, for a v1 sender until v1 ends) and a rate-limit counter, besides
the rows registration and signing need, each deleted when its use is over. That is specified in [`relay-terms.md`](./relay-terms.md),
written before the code existed, because it is the kind of promise one log
line breaks. It stays here, public, though push-apn-relay's repository is
private, and it says plainly what that costs: where each promise is kept can
no longer be checked by reading code.

**The OAuth callbacks are the third case, and they are only a convenience.**
Both authorize URLs send `redirect_uri` explicitly and the provider matches it
against the client's registered list — on purpose, so one deployment cannot
send its users to another's coordinator. Your origin is not on ours, so those
flows refuse. Register your own GitHub App (free) and set
`FLEETWRIGHT_GITHUB_CLIENT_ID` plus the secret; register your own Cloudflare
OAuth client and set `FLEETWRIGHT_CLOUDFLARE_CLIENT_ID`, the secret, and
`FLEETWRIGHT_CLOUDFLARE_SCOPES` (see connectors.md). Nothing else depends on
either: `connect github` and `connect cloudflare` with a pasted token need no
callback and work on any coordinator anywhere. Both coordinators read the same
variables — the Node one from its environment, the Worker from its config.

**Two more both coordinators read, with safe defaults, and this document did
not mention.** `FLEETWRIGHT_NAME` is the fleet's own name in invitation emails;
unset, they say "this Fleetwright fleet".
`FLEETWRIGHT_ACTIONS_AUDIENCE` is the `aud` a GitHub Actions job's OIDC token
must carry to enrol as an ephemeral host (see runner-central.md); unset, the
default audience `verifyActionsToken` expects is used, and a job minted with
`audience:` set to anything else is refused by name.

### What a fork must change, and what happens if it does not

`wrangler.toml` in this repository used to be **our** deployment's config.
Deploying it unchanged was not neutral — these are the values that did
something:

| Setting | Unchanged, a fork gets |
|---|---|
| `FLEETWRIGHT_AUTH_ALLOW` | **Four of our addresses admitted to their fleet.** `trust.md` has coordinator → host as *trusted absolutely*, so this is the one to change first |
| `routes` (`custom_domain`) | `wrangler deploy` tries to bind a domain they do not own, and fails |
| `SENTRY_DSN` | Their errors posted to **our** Sentry project |
| `FLEETWRIGHT_INSTALL_URL` | Their `/install` hands a root shell a script that installs **our** code. Unset is a 404 that says so; this is why it is a variable rather than a constant |
| `FLEETWRIGHT_DOCS_URL` | Their `/docs` redirects to our product page |
| `FLEETWRIGHT_GITHUB_*` | The App flow reaches GitHub and is refused there, because their origin is not on our App's redirect list. Confidently broken, where absent would be honest — register your own App, it is free |
| `FLEETWRIGHT_INVITE_FROM`, `[[send_email]]` | Invitations sent as `invites@fltwrt.com`, which their account cannot send from, so each fails at send time; Cloudflare Email Sending needs a domain they control |
| `FLEETWRIGHT_APP_IOS` / `_ANDROID` | Invitations point at **our** store listings |
| `FLEETWRIGHT_PUSH` | Set, with no credentials — the coordinator now says so at startup rather than falling silent, but it cannot send |

**There is no admin token to set**, for a fork as for us — the Deploy section
above has the rule: what a coordinator refuses to run without is a way to sign
in, an issuer-and-audience pair, and the fork-safe config carries ours. The
first admin is `FLEETWRIGHT_FIRST_ADMIN`.

**That list WAS the defect, and it is fixed rather than documented.** A
committed config one deploy away from admitting strangers to somebody's fleet is
the wrong default no matter how well it is described.

There are two files now, split by ownership:

| | |
|---|---|
| `worker/wrangler.toml` | **The fork-safe default.** No routes, an empty `[vars]`, and a comment naming every variable you might set with what happens if you do not. Deploying it unchanged gives a coordinator that admits nobody and reaches nobody — which is the right thing for a config that names no owner |
| `worker/wrangler.production.toml` | **Ours**, and it says so in its first line. Deployed by CI when the `WRANGLER_CONFIG` repository variable names it, which our repository sets and a fork does not |

Everything structural — the Durable Object, the migrations, the rate limits — is
identical in both and pinned equal by `test/fork-safe-config.test.js`, because a
fork needs those exactly as much as we do. Duplication is the cost; two copies
that must agree and are never compared is how one of them silently stops
matching, and for `[[migrations]]` that means a deploy that cannot find its
class.

**The allowlist is in neither.** It is a `wrangler secret`, synced by CI from a
repository variable. It decides who can reach a fleet and does not belong in a
public repository — and the secret block at the bottom of `wrangler.toml` has
listed it as a secret all along. The `[vars]` entry was the bug, and because
Cloudflare keeps vars and secrets in one namespace, every deploy was clobbering
the synced secret with the committed list.

Migrating our own deployment across this needs steps taken **before** the merge —
see [`merge-checklist.md`](./merge-checklist.md).

Two more, outside `wrangler.toml`:

- **The sandbox image.** `sandbox.yml` publishes to
  `ghcr.io/<your-org>/fleetwright-session`, and the hub used to pull ours
  regardless — so a fork's CI built an image nothing consumed while its boxes
  rebuilt locally every time. Set `FLEETWRIGHT_SANDBOX_IMAGE_OWNER` to your own
  org, or `FLEETWRIGHT_SANDBOX_IMAGE` to a full reference.
- **The apps.** Both are ours: bundle id, Firebase project, signing certificates
  and store listings. A fork's users install our builds and type their own
  coordinator address, which works and is the best fork-parity property here.
  Rebuilding them is a different exercise — a new bundle id breaks the committed
  `google-services.json`, and iOS device builds need an Apple team.

### Changed 9 December 2026: we run a coordinator that holds other people's fleets

This page used to end the fork section by saying we would never run a
coordinator for anybody else, because [`trust.md`](./trust.md) has
coordinator → host as *trusted absolutely*: a coordinator can start a
dangerous-mode session on any host in its fleet and read the credential file
out of it. That is still true, of ours as of yours. The owner decided on 9
December 2026 to run one anyway, on `fltwrt.com`, with a fleet for each
invited tenant, and Round B built it with one tenant. What replaced the
reasoning, in full in [`tenancy.md`](./tenancy.md):

1. **Tenants are invited, not strangers.** Only the operator makes one.
2. **The box has the last word for what matters.** Signed intents and pinned
   admins mean a box in `signers` (the default) or `all` refuses an intent no
   listed key signed, and from protocol 27 the signature names the fleet too.
   Neither existed when the old sentence was written.
3. **Each fleet is a Durable Object of its own**, not rows filtered by a key.
4. **The operator has no route into a fleet's contents unless the fleet lets
   it in**: a list of fleets by counts and times, making, suspending and
   scheduling the deletion of one, naming a recovery admin, and, only while a
   fleet's admin has turned operator access on for a while, a fixed list of
   reads and repairs that the fleet's own record shows its admins.
5. **What does not change**: the operator deploys the code and runs the
   minter, so all of it is enforced by code the operator controls, not by
   cryptography the tenant holds. Self-hosting stays first-class for anybody
   who will not extend that trust, and nothing about it changed.

## Holding several fleets: tenant mode

A coordinator holds one fleet unless `FLEETWRIGHT_TENANT_DOMAIN` says
otherwise, and every fork should leave it unset. The other three name a fleet
that existed before the domain was set, and go together: the Worker answers
503, saying why, to a config with the domain and only some of them. All four
are `[vars]`.

| Setting | Ours | What it does |
|---|---|---|
| `FLEETWRIGHT_TENANT_DOMAIN` | `fltwrt.com` | the domain fleets answer under, one label deep: `<slug>.fltwrt.com`. Set, the Worker reads the Host of every request and asks the directory which fleet it names |
| `FLEETWRIGHT_LEGACY_HOST` | `fleet.thetech.network` | the address the fleet that existed before has always had, which keeps answering for it |
| `FLEETWRIGHT_LEGACY_TENANT` | `bbb` | that fleet's slug. The deploy tells the minting Worker too, so `FLEETWRIGHT_GITHUB_MINT_OWNERS` stays that fleet's owner list and no other's |
| `FLEETWRIGHT_LEGACY_OBJECT` | `fleet` | the Durable Object that fleet already lives in, the one single mode uses, so nothing moves |

Three more are read only in tenant mode:

| Setting | Kind | What it does |
|---|---|---|
| `FLEETWRIGHT_OPERATORS` | secret, whole addresses | who may sign in on `ops.<domain>` to list the fleets and name a recovery admin for one. Unset is nobody. Not synced by CI: `npx wrangler secret put FLEETWRIGHT_OPERATORS` |
| `FLEETWRIGHT_AUTH_HOST` | `[vars]` | the one host every fleet's GitHub, Cloudflare and browser sign-ins come back through, `auth.<domain>`. Unset, each fleet uses its own callbacks. Ours is `auth.fltwrt.com`, set once the providers listed it, and it moves the legacy fleet's GitHub and Cloudflare sign-ins too, whichever address they start on; only that fleet's browser buttons stay on its own address. The coordinator answers the address itself while the relay's Worker is off. It must be `auth.<domain>`: any other name is refused with a log line and a deploy warning, and every fleet signs in at its own address. Rolled back by deleting the line and deploying |
| `FLEETWRIGHT_INVITE_FROM` | `[vars]`, as before | still one address for the deployment, ours `invites@fltwrt.com`; each invitation names its own fleet and address |

**And one binding, `DIRECTORY_RATE_LIMIT`, spent only in tenant mode.** One
directory object answers every lookup of a fleet by its address, so asking
it about a name this isolate has not looked up lately costs the address
that sent the request one of sixty a minute, spent before the directory is
asked. A flood of made-up names runs out there and stops reaching the
directory; the answer is a 429, "Too many requests from this address for
fleets this coordinator has not looked up lately", because whether the name
is a fleet was never found out. Sixty rather than sign-in's ten, because
people spend it too, the first time an isolate serves each fleet they use,
and one address can be a whole office. Both configs declare it, and the
container runs without it ([above](#in-a-container-the-same-worker-on-a-box-you-own)).

**The routes for the domain are not committed.** At deploy, the workflow asks
Cloudflare whether the zone is in the account and active, and only then adds,
in copies of the configs, `*.<domain>/*` and `ops.<domain>/*` for the
coordinator, the minter's key path on every fleet's address,
`demo.<domain>/*`, and `auth.<domain>/*` when the relay's Worker is deployed.
Without the relay, `auth.<domain>` falls under the coordinator's wildcard and
the coordinator answers it as the auth host, with the same code
([`tenancy.md`](./tenancy.md#sign-in-through-one-address)).
Without the zone each Worker gets the routes it always had, with a notice.
Each question about the zone gives up after 20 seconds and is read as no
zone, so a hung connection cannot hold the deploy until the job's own
timeout. The zone also needs a proxied wildcard DNS record, `*` `AAAA`
`100::`, which the deploy cannot make; ours was made by hand on 10 December
2026. After deploy, a check fetches `/.well-known/fleetwright-minter` on the
legacy host and, with the zone, on the legacy fleet's own address under it,
and fails the job unless both answer the minter's key. With the zone active
and no legacy fleet named there is no address to ask, and that fails the job
too rather than passing with the routes unchecked. `www.<domain>` has no route
of its own yet: it falls under the coordinator's wildcard, which answers it
404, and the check says so in a notice until its redirect to the apex is added
in Round C.

**Switching on is a deploy, and so is switching back.** Ours switches when
the deploy carrying the four lines runs, a go-ahead of the owner's: the
directory seeds the legacy fleet's row once, pointing at the object single
mode used, and that fleet copies `FLEETWRIGHT_AUTH_ALLOW` and
`FLEETWRIGHT_NAME` into its own rows the first time it is seen, after which the environment is not read for it and its
admins change both under People on a phone. Take `GET /api/tenant/export`
first, with an admin's credential, and keep it off Cloudflare. To roll back,
delete the four lines and deploy: single mode, the same object, which serves
a request with no fleet header and reads the environment again.

**The fleet's copy and the deployment's settings are never synced**, either
way. In tenant mode the fleet's own allowlist and name are read, so a change
to `FLEETWRIGHT_AUTH_ALLOW` or `FLEETWRIGHT_NAME` after the copy was made is
not seen. Switched off, the environment is read again, so a change the
fleet's admins made under People is not seen; switched on again, the fleet's
copy is read once more, with their change in it. Syncing would make one of
two people's edits vanish without a word. Instead, when the two differ, the
fleet's object says once in the log which settings differ and which copy it
is reading. Before rolling back, put any change made under People into the
deployment's settings too, or the rollback undoes it for as long as it lasts.

What tenant mode does, and what it does not yet do, is [`tenancy.md`](./tenancy.md).

## Point a host at it

In `/etc/fleetwright-sidecar.env` on each box:

```
FLEETWRIGHT_COORDINATOR_URL=https://your-coordinator    # the workers.dev URL, or your domain
FLEETWRIGHT_TRANSPORT=websocket
FLEETWRIGHT_HOST_KEY=/var/lib/fleetwright-sidecar/host-key.json
```

then `systemctl restart fleetwright-sidecar`. It dials out, so there is nothing
to open on the host.

## The same code runs in both places

`src/fleet/coordinator/core.js`, `registry.js`, `scheduler.js`,
`protocol/intents.js` and `push.js` import **nothing** from `node:`. That is
enforced by the fact that the Worker build would break otherwise, and it is why
the container image above and the Worker are not two implementations that
drift: they are one bundle. (A plain-Node coordinator used to be the second
runtime; it left the package in [`auth-and-join.md`](./auth-and-join.md).)

`nodejs_compat` is deliberately not enabled — needing it would mean that
property had quietly stopped being true.

## Hibernation, and why the registry is a cache

A fleet host holds its socket open for weeks and says almost nothing. The DO
uses `acceptWebSocket`, so it is **evicted between messages** and rebuilt on the
next one — otherwise every idle socket would pin it in memory and bill for it.

The heartbeat every host sends is answered without waking it: the object sets
a `WebSocketRequestResponsePair` for the two frames in
`src/fleet/protocol/heartbeat.js`, and the runtime replies from outside the
object — so twenty hosts asking "are you there" every twenty seconds cost no
duration at all, exactly as the protocol-level ping they replaced did.

Which means the host registry cannot be authoritative: it is rebuilt from what
hosts report after every eviction. That is the same rule §3 arrived at from a
completely different direction — *the coordinator's registry is a cache with
provenance, never the authority* — and the two agreeing is a good sign the rule
was right.

## One instance per fleet

`idFromName('fleet')` in single mode, so there is exactly one place that knows
the fleet. In tenant mode it is one object per fleet, named in that fleet's
directory row, and still exactly one place for each. That is also the only way
"resume is pinned to the box holding the volume" can be enforced at all. A
fleet is tens of hosts, not thousands; sharding one would buy headroom nobody
needs at the cost of a consistency problem.

## What is not done

- **Telegram on the Worker.** §5 covers it: webhook mode with a `secret_token`,
  because validating a user id from the request body is authorization, not
  authentication.
