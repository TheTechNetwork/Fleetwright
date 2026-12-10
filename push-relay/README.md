# push-apn-relay

A relay that delivers already-sealed push notifications to Apple (APNs) and
Android (FCM) devices for registered apps, and keeps nothing about them. It
relays FCM as well as APNs, whatever the name says.

A **sender** (the central Fleetwright coordinator, a self-hosted one, another
app's backend) posts provider-shaped items it has already built, usually with
their content sealed to the phone. The relay adds the device token, the APNs
topic from its own registry and **that app's** credentials, delivers, and
answers how many were sent and which tokens are dead. It knows nothing about
what any app is for: no composition, no categories, no app logic.

- [`CONTRACT.md`](CONTRACT.md): the API, v2, and [`contract/v2.json`](contract/v2.json), its OpenAPI; v1 ([`contract/v1.json`](contract/v1.json)) until each app's `v1Until`
- [`TERMS.md`](TERMS.md): what it keeps (a public key per sender, a counter per hour, and the few rows registration and signing need), and where each promise is kept
- [`CLAUDE.md`](CLAUDE.md): the rules for working here, for a person or an agent

Served at `https://push.consultinc.group`, and through a service binding to
the entrypoint `Sender` for Workers on the same Cloudflare account.

**It lives in Fleetwright for now**, in `push-relay/`, imported from its own
repository (`TheTechNetwork/push-apn-relay`, at `cf358db`), and is deployed by
Fleetwright's CI with the credentials Fleetwright already holds, so moving
push here needed no new key. It is self-contained so that moving it to its own
repository later is a copy: its own `package.json`, lockfile, `wrangler.toml`,
tests and contract, and nothing imported from the rest of Fleetwright. Its
licence is Fleetwright's ([`../LICENSE`](../LICENSE), MIT).

## Onboarding an app

Once per app, by the relay's operator.

1. **Commit its public identifiers** to [`apps.json`](apps.json), reviewed like
   any change:

   ```json
   {
     "id": "fleetwright",
     "ios": { "bundle": "network.thetech.fleetwright", "apnsEnvironment": "production" },
     "android": { "package": "network.thetech.fleetwright" },
     "senders": "invite+domain",
     "v1Until": "2027-03-10",
     "revokedKeys": [],
     "bindingSenders": {
       "fltwrt-central": { "push": 20000, "activity": 40000, "scope": { "push": 6000, "activity": 12000 } }
     }
   }
   ```

   `senders` is `invite` (a sender needs the owner's invite for its key) or
   `invite+domain` (and the host the invite names must show that key);
   `open`, v1's open registration, is kept for v1's code and no app uses it:
   Fleetwright's was `open` until 10 December 2026, when it closed ahead of
   invites.
   `v1Until` is the day the app's v1 senders stop working and are deleted.
   `revokedKeys` lists sender keys the relay refuses. `bindingSenders` names
   the Workers that call through the binding, by the `sender` in their props,
   with their hourly caps, and, in `scope`, the hourly cap of each scope they
   name, which is no more than their own; without it a scope is held to the
   relay's default (`CONTRACT.md`, "Caps"). The central coordinator names
   each fleet behind it as a scope, so `fltwrt-central`'s `scope` is the cap
   per fleet: 6,000 notifications and 12,000 Live Activity updates an hour,
   set by the owner on 10 December 2026 and changed here alone.

2. **Its credentials are GitHub Actions secrets** of this repository, named
   after the app's id in upper case: `<APP>_APNS_KEY` (the `.p8` text),
   `<APP>_APNS_KEY_ID`, `<APP>_APNS_TEAM_ID`, `<APP>_FCM_SERVICE_ACCOUNT` (the
   JSON, or base64 of it). An app with only one platform needs only that
   platform's. Fleetwright's four already exist: they are the ones its
   coordinator has sent with (`docs/ci.md`); the team id comes from the
   `APPLE_TEAM_ID` variable.

3. **The deploy** (below) puts them on the Worker.

The deploy step in Fleetwright's `.github/workflows/worker.yml` lists the
secret names it puts, so a second app also adds its four names there, in the
same pull request as its `apps.json` entry.

## Onboarding a sender

**Fleetwright's app has taken no new v1 senders since 10 December 2026**:
`POST /v1/senders` answers `403 registration_closed`. The senders it already
has, registered before then or imported, send as before until its
`v1Until`. The binding is not affected.

**Over HTTPS, a sender is an invited key.** Nobody can register a sender on
their own; the relay's owner signs an invite for the sender's public key.

1. **The sender makes a key pair** (P-256) and shows the public half, 87
   characters. A Fleetwright coordinator does this itself on its first start
   and serves it at `https://<its host>/.well-known/push-apn-relay`.
2. **Its operator sends the owner the key**, and for an `invite+domain` app the
   host. The key is public.
3. **The owner runs Fleetwright's "Mint relay invite" workflow** with the app,
   the domain, the key and how many days it is good for (7 unless said, 30 at
   most), approves the `production` environment, and sends back the
   `invite1.…` line from the run's summary. It is not a secret. **The run's
   inputs and summary are public**, so the domain in them says that this
   host's operator uses the relay.
4. **The sender registers**: `POST /v2/senders` with the invite and its key,
   then `POST /v2/senders/verify` with its signature over the relay's
   challenge; for an `invite+domain` app the relay checks the host in between
   (CONTRACT.md, "The domain check"). A Fleetwright coordinator does all of
   this once `FLEETWRIGHT_PUSH_RELAY_INVITE` is set.
5. **Every call after that is signed** with the key:
   `Authorization: Signed <sender>.<ts>.<nonce>.<signature>`. There is no
   secret to keep.

Each sender has its own hourly caps, and all of an app's HTTPS senders
together have a ceiling too (CONTRACT.md, "Caps"): when it is reached, every
one of them is told `429` until the hour turns. To forget a sender, it sends a
signed `DELETE /v2/senders/self`. **To revoke one**, the owner adds its key to
the app's `revokedKeys` and merges: it is refused from the deploy that
follows.

`bin/push-apn-relay.mjs` (`sender register`, `sender forget`) is v1's
command: `register` is refused for every app now, and `forget` removes an
existing v1 sender until its app's `v1Until`.

**Through the binding**, for a Worker on the same Cloudflare account, nothing is
registered. Its sender name goes under the app's `bindingSenders` in
`apps.json`, and the calling Worker's config names it:

```toml
[[services]]
binding = "PUSH"
service = "push-apn-relay"
entrypoint = "Sender"
[services.props]
sender = "fltwrt-central"
```

and calls `await env.PUSH.push(body)` with the same body as `POST /v2/push`.
It needs no invite, no domain and no signature: only Workers on this account
can call it, and only whoever deploys the calling Worker can set its props.

## The API, in one screen

```
POST   /v2/senders         { app, invite, key, domain? }   → 202 { ok, challenge, expiresAt }
POST   /v2/senders/verify  { challenge, ts, proof }        → 201 { ok, sender }
POST   /v2/push            { app, scope?, items }  signed  → 200 { ok, sent, dead }   429 { ok:false, limited, limit, resetAt }
DELETE /v2/senders/self                            signed  → 200 { ok }
GET    /v2/status                                          → { ok, invites, senders, v1, countedAt }
GET    /v2/contract.json                                   → the contract
Sender.push(body)          the same body                   → the same objects

v1, until each app's v1Until, for the senders it already has:
POST   /v1/push, DELETE /v1/senders/self, GET /v1/contract.json   (Bearer <sender>.<secret>)
```

An item is `{ platform: "ios", token, apns: { headers, payload } }` or
`{ platform: "android", token, fcm: { message } }`. Everything else, the rules
and the caps, is in [`CONTRACT.md`](CONTRACT.md).

## Running it here

```sh
npm ci
npm test               # node:test, including one run in workerd; no network, no credentials
npm run typecheck      # tsc over the JSDoc
npm run contract       # contract/v1.json and v2.json are valid OpenAPI
npm run fixtures       # contract/fixtures/v1, and Fleetwright's ../test/fixtures/push-apn-relay/v1 and v2
                       # (the requests it sends, and signing.json, the exact signed strings), validate
npm run check          # all four
npm run bundle         # wrangler deploy --dry-run: builds, contacts no account
```

Every test runs with stand-ins for Apple, Google, the DNS-over-HTTPS resolver
and senders' hosts where `fetch` is, and with keys made for the run. Nothing in them needs a network, and nothing here needs
a real credential to be tested.

## Deploying

**By Fleetwright's deploy, and only once the owner turns it on.** The `deploy`
job of `.github/workflows/worker.yml` deploys this Worker on a push to `main`
when the repository variable **`FLEETWRIGHT_PUSH_RELAY`** is `1`, and before
the coordinator, so the coordinator's binding has something to bind to. It
runs this directory's checks first (the `push-relay` job), installs without
running any package's scripts, runs `wrangler deploy` here, and puts the app's
four secrets on the Worker from stdin. Unset, nothing deploys it. No session
deploys it either (CLAUDE.md).

**A failed deploy of it stops nothing else.** The step carries on past its
own failure and says why, as a warning and in the run's summary: otherwise
every push to `main` would stop before the coordinator's deploy. The
coordinator's step checks whether this relay is there and binds to it only
then. The usual cause is the token: it has to be able to edit Workers routes
in `consultinc.group` for the Custom Domain.

Its workflow pins third-party actions by tag, as the rest of this repository's
do; the test that held this repository's own workflows to full commit SHAs
went with those workflows.

What it uses, all of which Fleetwright's `production` environment already has:

| Secret or variable | What | For |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | Workers Scripts edit, and Workers Routes edit on zone `consultinc.group` as well as the coordinator's | the deploy and the Custom Domain |
| `CLOUDFLARE_ACCOUNT_ID` | the account that also runs `agent-fleet-coordinator` | the binding works only within one account |
| `FLEETWRIGHT_APNS_KEY`, `_APNS_KEY_ID`; `APPLE_TEAM_ID` (a variable) | the APNs key, its id, the team id | iOS delivery |
| `FLEETWRIGHT_FCM_SERVICE_ACCOUNT` | the Firebase service-account JSON | Android delivery |
| `PUSH_RELAY_INVITE_KEY` | the owner's P-256 private key, PKCS#8 PEM, in the `production` environment and nowhere else | a step of its own before the deploy derives its public half with `node scripts/invite.mjs public`, and only that step holds the secret; the deploy gets the public half and passes it as the variable `RELAY_INVITE_KEY` (`wrangler deploy --var`, so `wrangler.toml` has no `[vars]`). Unset, invites are off and every registration is `503 invites_not_configured`, and existing senders are unaffected; set but not a PKCS#8 P-256 key, the relay is not deployed at all and keeps the key it had, with a warning naming the secret. The mint workflow signs invites with it |

The custom domain `push.consultinc.group` is in `wrangler.toml`, so
`consultinc.group` has to be a zone in that account.

### Owner actions before the first deploy

These are settings in Cloudflare and GitHub, not code, so nothing here can
make them; the relay is not ready for strangers without them.

- **Rate limiting at the edge.** Every HTTPS sender shares one Durable Object,
  so a flood of requests, even unauthenticated ones, queues every sender
  behind it. In the `consultinc.group` zone, add WAF rate-limiting rules keyed
  on the client IP:
  - `http.host eq "push.consultinc.group" and starts_with(http.request.uri.path, "/v1/")`:
    block above 300 requests a minute;
  - `http.host eq "push.consultinc.group" and starts_with(http.request.uri.path, "/v2/")`:
    the same, 300 a minute;
  - the same host, `http.request.uri.path in {"/v1/senders" "/v2/senders"}`
    and `http.request.method eq "POST"`: block above 5 an hour. The relay
    already holds each invite to 3 registrations begun an hour and spends the
    100 senders an hour everybody shares only once a key's proof checks out,
    so this is for the load, not the caps;
  - the same host, `http.request.uri.path eq "/v2/senders/verify"` and
    `http.request.method eq "POST"`: block above 20 an hour, so one address
    cannot make the relay check a domain over and over, while a coordinator
    that retries every 10 minutes is not stopped.

  `GET /v2/status` needs no rule of its own: the Worker answers it from the
  colo's cache for 60 seconds (`cache-control: public, max-age=60`), so a
  flood of it asks the shared object about once a minute per colo, and the
  `/v2/` rule above bounds the rest.

  The central coordinator calls through the binding, which never reaches the
  edge or the shared object, so none of these rules can stop it.
- **Fleetwright's `production` environment** with the owner as required
  reviewer and its deployment branches set to `main` only. The deploy job also
  refuses to run from any other ref, but the environment is what stops a
  workflow edited on a branch from reaching the secrets.

## If Apple answers TooManyProviderTokenUpdates

Each Worker isolate signs its own APNs provider token and keeps it for
thirty minutes (`src/apns.js`), so Apple sees one new token per isolate per
half hour. If it ever refuses that with `TooManyProviderTokenUpdates`
(logged as `relay: apns refused one (429)`), the token moves into the
Durable Object, so one token serves every isolate. That has not been needed.

## The import

Once, to bring today's registrations over from Fleetwright's own relay
(`fleetwright-relay`), so a self-hosted coordinator keeps its
`FLEETWRIGHT_RELAY_FLEET` and `_SECRET` and changes only the URL. Only hashes
and timestamps move; a fleet becomes a sender of `fleetwright` under the same
id and the same hash.

It is one run of Fleetwright's `.github/workflows/worker.yml`, dispatched by
the owner with **push_relay_import** ticked. That job makes a random key for
the run alone, opens Fleetwright's export and this relay's import with it for
an hour (`RELAY_IMPORT_KEY` and `RELAY_IMPORT_OPENED_AT` here), runs
`scripts/relay-import.mjs`, and deletes both keys again whatever happened. No
secret is stored for it. The route it posts to:

```
POST /v1/import
Authorization: Bearer <RELAY_IMPORT_KEY>
{ "app": "fleetwright", "senders": [ { "id": "<22 chars>", "secret": "<sha256 hex>", "made": 0, "used": 0 } ] }
→ 200 { "ok": true, "imported": n, "kept": n }
```

At most 64 KiB a call, so it pages. A sender already here is kept as it is, so
running it again adds only fleets registered since, and it is run again just
before Fleetwright's old relay starts forwarding. After the hour the Worker
refuses the route whether or not the keys were deleted.

A dispatched run waits in the Worker workflow's queue like any other run on
`main`, and a newer push to `main` replaces a run that is still waiting: if
the run shows as cancelled, dispatch it again.

## Layout

```
apps.json               the registered apps' public identifiers, policies, v1Until and revokedKeys
contract/v2.json        the contract (OpenAPI 3.1), with CHANGELOG.md
contract/v1.json        v1's, with fixtures/v1/
src/worker.js           the HTTPS entrypoint; exports the other two
src/sender.js           `Sender`, the binding entrypoint
src/relay.js            the one handler: validate, authorise, count, deliver; registration
src/state.js            `RelayState`, the Durable Object: senders, counters, and registration and nonce rows
src/signing.js          the signed strings, keys and signatures (P-256, canonical JSON)
src/invites.js          an owner's invite: read, verified, minted
src/domain.js           the rules for a domain, and the one fetch that checks it
src/validate.js         what a request has to look like
src/limits.js           the caps and sizes
src/apns.js, fcm.js     delivery, with jwt.js for the two signatures
src/apps.js             apps.json, and each app's secrets from the Worker
bin/push-apn-relay.mjs  v1's `sender register`, `sender forget`
scripts/invite.mjs      the owner's key, used: `public` for the deploy, `mint` for an invite
scripts/                the contract and fixture checks
test/                   node:test, and one test in workerd
```
