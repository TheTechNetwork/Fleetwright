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

- [`CONTRACT.md`](CONTRACT.md): the API, v1, and [`contract/v1.json`](contract/v1.json), its OpenAPI
- [`TERMS.md`](TERMS.md): what it keeps (a hash per sender and a counter per hour), and where each promise is kept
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
     "senders": "invite",
     "bindingSenders": { "fltwrt-central": { "push": 20000, "activity": 40000 } }
   }
   ```

   `senders` is `open` (anybody may register a sender, capped) or `invite`
   (nobody may in v1). Fleetwright's was `open` until 10 December 2026.
   `bindingSenders` names the Workers that call through the binding, by the
   `sender` in their props, with their hourly caps.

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

**Fleetwright's app takes no new senders over HTTPS since 10 December 2026.**
Its `senders` is `invite`, so registering for it answers `403
registration_closed` until invites, a domain check and signed requests ship
as `/v2/`. The senders it already has, registered before then or imported
(below), send as before, and so does the binding.

**Over HTTPS**, once per backend, for an app whose `senders` is `open`, from
a checkout of this repository after `npm ci`:

```sh
npx push-apn-relay sender register --relay https://push.consultinc.group --app <id>
# PUSH_RELAY_URL=https://push.consultinc.group
# PUSH_RELAY_SENDER=…
# PUSH_RELAY_SECRET=…          shown once; a secret
```

The command is `bin/push-apn-relay.mjs` here, run from `push-relay/` in a
checkout of Fleetwright. Without one, it is the same single call:

```sh
curl -sS https://push.consultinc.group/v1/senders -H 'content-type: application/json' -d '{"app":"<id>"}'
```

and keeps `sender` and `secret` from the answer. Each sender has its own
hourly caps, and all of an app's HTTPS senders together have a ceiling too
(CONTRACT.md, "Caps"): when it is reached, every one of them is told `429`
until the hour turns. Every call after that carries
`Authorization: Bearer <sender>.<secret>`. To forget a sender:
`PUSH_RELAY_SENDER=… PUSH_RELAY_SECRET=… npx push-apn-relay sender forget --relay https://push.consultinc.group`.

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

and calls `await env.PUSH.push(body)` with the same body as `POST /v1/push`.

## The API, in one screen

```
POST   /v1/senders         { app }                   → 201 { ok, sender, secret }
DELETE /v1/senders/self                              → 200 { ok }
POST   /v1/push            { app, scope?, items }    → 200 { ok, sent, dead }   429 { ok:false, limited, limit, resetAt }
GET    /v1/contract.json                             → the contract
Sender.push(body)          the same body             → the same objects
```

An item is `{ platform: "ios", token, apns: { headers, payload } }` or
`{ platform: "android", token, fcm: { message } }`. Everything else, the rules
and the caps, is in [`CONTRACT.md`](CONTRACT.md).

## Running it here

```sh
npm ci
npm test               # node:test, including one run in workerd; no network, no credentials
npm run typecheck      # tsc over the JSDoc
npm run contract       # contract/v1.json is valid OpenAPI
npm run fixtures       # contract/fixtures/v1, and Fleetwright's ../test/fixtures/push-apn-relay/v1, validate
npm run check          # all four
npm run bundle         # wrangler deploy --dry-run: builds, contacts no account
```

Every test runs with stand-ins for Apple and Google where `fetch` is, and with
keys made for the run. Nothing in them needs a network, and nothing here needs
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
  - the same host, `http.request.uri.path eq "/v1/senders"` and
    `http.request.method eq "POST"`: block above 5 an hour, so one address
    cannot spend the 100 registrations an hour everybody shares.

  The central coordinator calls through the binding, which never reaches the
  edge or the shared object, so neither rule can stop it.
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
apps.json               the registered apps' public identifiers
contract/v1.json        the contract (OpenAPI 3.1), with CHANGELOG.md and fixtures/v1/
src/worker.js           the HTTPS entrypoint; exports the other two
src/sender.js           `Sender`, the binding entrypoint
src/relay.js            the one handler: validate, authorise, count, deliver
src/state.js            `RelayState`, the Durable Object: senders and counters only
src/validate.js         what a request has to look like
src/limits.js           the caps and sizes
src/apns.js, fcm.js     delivery, with jwt.js for the two signatures
src/apps.js             apps.json, and each app's secrets from the Worker
bin/push-apn-relay.mjs  `sender register`, `sender forget`
scripts/                the contract and fixture checks
test/                   node:test, and one test in workerd
```
