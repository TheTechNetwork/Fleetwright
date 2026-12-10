# Working on push-apn-relay

The rules that are not in the code, for whoever is next: a person or an agent.
Everything else is in the comments, which are the documentation here and are
written to be read. Start with `src/relay.js`, `src/state.js` and
[`TERMS.md`](TERMS.md).

## What this is, and what it must stay

**A relay, and only a relay.** Senders post provider-shaped items they built
and, usually, sealed; this adds the token, the topic and the app's
credentials, delivers, and answers `sent` and `dead`. It does not compose,
read, edit or understand a notification, and it has **no app-specific logic**:
nothing here knows what Fleetwright, or any app, is for. A field the relay
would have to interpret belongs in the sender. Onboarding an app is an
`apps.json` entry and its secrets; onboarding a sender is one owner's invite
and one registration, or one binding. If a change needs more than that for one app, it is the wrong
change.

**It keeps nothing.** One Durable Object holds a public key per sender (a
SHA-256 for a v1 sender, until its app's `v1Until`), a counter per hour, and
the short-lived rows registration and signing need, and that is all
([`TERMS.md`](TERMS.md) maps each promise to its test, and `src/state.js`
lists the rows). Never log a token, a payload, a provider's words, a sender or a
scope: the logger is `quiet` in `src/relay.js` and it says a provider and a
status. Never add a binding (KV, R2, D1, queues, analytics, AI, vars):
`test/config.test.js` fails, and a new place to keep something is a change to
Fleetwright's `docs/relay-terms.md` **first**, dated, then here. The one
variable, `RELAY_INVITE_KEY`, is the owner's **public** key, which the deploy
derives and passes with `wrangler deploy --var`; it is not in `wrangler.toml`.

**Who may be a sender is the owner's call, never a stranger's.** A v2 sender
exists only because the owner signed an invite for its key, and signs every
request; the only URL the relay ever fetches is the one host an owner signed
into an invite (`src/domain.js`). Do not add a way round either: no admin
route, no bearer secret in v2, no fetch of a URL a sender names.

**It lives in Fleetwright for now**, in `push-relay/`, and moves to its own
repository later. Keep it self-contained so that move stays a copy: nothing
here imports from the rest of Fleetwright, and Fleetwright imports nothing
from here. The terms are Fleetwright's `docs/relay-terms.md`; `TERMS.md` points
there. Fleetwright's `CLAUDE.md` applies here too.

## Never deploy from a session

- **Nothing deploys it but Fleetwright's `deploy` job** in
  `.github/workflows/worker.yml`, on `main`, in the `production` environment,
  and only while the owner's repository variable `FLEETWRIGHT_PUSH_RELAY` is
  `1`. Not a branch, not a tag, not an agent. The `push-relay` job that tests
  it deploys nothing and holds no secret, and `test/config.test.js` holds the
  workflow to both.
- **Never run wrangler against a real account.** `wrangler deploy --dry-run`
  (`npm run bundle`) builds and contacts nothing; that is the only wrangler
  command a session runs. No `wrangler login`, `deploy`, `secret`, `tail`,
  `dev --remote`.
- **Never contact Apple, Google, Cloudflare or GitHub with a credential.**
  Tests use stand-ins for every provider and keys made for the run, and run
  with no network at all.

## Secrets go only through the approved workflow

The apps' APNs keys and Firebase service accounts and the Cloudflare token
exist in two places: Fleetwright's Actions secrets, where the owner typed
them, and the Worker, where the deploy job puts them from stdin. The import
key is made by the import run for itself and deleted by it. **No session ever
holds a value**, asks for one, prints one, or puts one anywhere. A workflow
step that would echo one, or take one as an argument, is wrong. Adding an
app's secrets is a pull request naming them in the deploy step (and
`test/config.test.js`), and the owner adding the values.

## The contract

`contract/v2.json` is the published API, and `contract/v1.json` is v1's
until every app's `v1Until`. A change to a request or reply changes the
contract in the same pull request, with `info.version` and an entry in
`contract/CHANGELOG.md` (`npm run contract` fails without one). Re-record the
fixtures with `UPDATE_FIXTURES=1 npm test -- test/contract.test.js` and read the
diff: it is what Fleetwright's tests will pin. **Anything a working sender
would be refused for is `/v2/`**, served beside `/v1/`, never an edit to v1.
`npm run check` also checks the requests Fleetwright records in
`../test/fixtures/push-apn-relay/v1/` and `v2/`, and the exact signed strings
in `v2/signing.json`; when that fails, the change here broke a real sender.

## Tests

`npm test` runs everything under Node with `cloudflare:workers` stood in
(`test/support/register.mjs`), plus one test in workerd itself
(`test/workerd.test.js`). Before adding or changing a test, apply
Fleetwright's `.claude/skills/test-audit/SKILL.md`: what behaviour it protects,
what regression fails it, why nothing else catches it, and no production seam
that only a test needs. Tests here go through the real Worker, the real
`Sender` and the real `RelayState`; time is moved with `t.mock.timers`, and the
providers are replaced where `fetch` is, not injected.

## Commits

One coherent change per commit. A header under 80 characters, a body that says
why. Add files by explicit path. Never `git stash`, never change git config,
never push from a session unless asked. No model names in code, docs or
commit messages.
