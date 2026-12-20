# Dependencies, and what was checked before taking one

This project shipped with none for a long time, and the reason was never
purity: a dependency in the coordinator runs with the coordinator's authority,
and a dependency in the app is public the moment the app is. The bar is
therefore "would I rather own this code than audit this package", and for most
things the answer stayed yes.

Two kinds of place where it does not, and one that was reversed.

## jose — runtime, coordinator only

Used for verifying OIDC ID tokens at sign-in.

| | |
|---|---|
| version | `6.2.10`, exact — see below (Renovate moves it; `package.json` is the number to believe) |
| dependencies | **none** — nothing transitive to audit |
| licence | MIT |
| adoption | ~100M downloads a week |
| author | panva, who writes the specifications this implements |
| cadence | four releases in the three weeks before it was taken |
| runtime | WebCrypto, so the Worker bundle works unchanged |

**Why a dependency here and nowhere else.** This file hand-rolled JWT
verification first, and the hand-rolled version was defensible: two algorithms,
every claim checked, tests for `alg: none` and for a tampered payload with a
valid signature. It still went. JWT verification is the canonical place where
being *nearly* right has produced CVEs for a decade, and its failure mode is
silent acceptance rather than a crash — the worst thing to be nearly right
about. Key rotation, cooldowns and concurrent cache misses are also real work
that jose has already done carefully.

**The residual risk, stated.** A single maintainer is a single account to
compromise.

Mitigations: the version is **exact, not a caret range**, and that was a
correction rather than a decision — this table said "pinned" while
`package.json` said `^6.2.9`, which floats within 6.x. The lockfile and
`npm ci` meant the installed version was pinned in practice, but the
installer falls back to `npm install` when the lockfile and the manifest
disagree, and that path would have taken whatever 6.x was newest. An
argument for pinning is worth nothing if the pin is not there, so the pin
is there. Renovate proposes upgrades as reviewable pull requests either
way.

There are also no transitive dependencies to hide a change; and the blast
radius is bounded by what the code does — it verifies tokens, and a
malicious version could forge a sign-in but could not reach a host,
because hosts verify signatures themselves.

## oauth4webapi — runtime, coordinator and host

Used for the outbound OAuth client — exchanging a GitHub or Cloudflare code
for tokens, on the coordinator or on the host that minted the PKCE verifier —
and for OIDC discovery in `oidc.js`, so an issuer nobody wrote down is asked
where its keys are rather than guessed at.

| | |
|---|---|
| version | exact, like `jose` — `package.json` is the number to believe |
| dependencies | **none** |
| licence | MIT |
| author | panva, the same as `jose` |
| runtime | WebCrypto and `fetch`, so the Worker bundle and the sidecar carry the same code |

**Why a dependency here.** [`auth-and-join.md`](./auth-and-join.md) applies
the sentence that took `jose` to the rest of the auth surface: a *primitive*
is worth owning, a *protocol with negotiation and a silent failure mode* is
not. A token endpoint is one — content types, error shapes, `WWW-Authenticate`
challenges, the `token_type` check — and this repository had two hand-written
clients for two providers that disagreed about all of it ("two functions
wearing a trench coat", the old comment said). The library speaks RFC 6749 to
both; what stays ours is the URL each person is sent to and the words they
read on the way back.

It also does discovery. `oidc.js` used to hard-code three JWKS URLs and guess
`<issuer>/.well-known/jwks.json` for anyone else, which the specification does
not require; `identity.md`'s "provider-agnostic" is true now.

**The residual risk, stated.** Same maintainer as `jose`, so the same single
account — and the same mitigations: exact pin, no transitive dependencies,
Renovate proposing upgrades as reviewable pull requests. The blast radius is
the exchange: a malicious version could leak a GitHub or Cloudflare token at
link time, from the host that already holds the client secret. It could not
mint a fleet credential and could not reach a session.

**What it deliberately does not do here.** The PKCE *challenge* in
`host/pkce.js` is still one `createHash('sha256')` of ours: it is a primitive,
and `connect` builds its catalogue synchronously. The *verifier* is the
library's, so the length and alphabet are RFC 7636's by construction.

## @modelcontextprotocol/client — development only, the conformance oracle

Used in exactly one file, `test/mcp-conformance.test.js`, and never at
runtime: the MCP SDK's *client* is driven against our hand-written authorization
server and Streamable HTTP transport in `src/mcp/`.

| | |
|---|---|
| version | exact |
| dependencies | zod, jose, eventsource, pkce-challenge and the SDK's own `core`; lighter than v1's express and ajv, still not something the coordinator needs |
| runtime | none; it is not in the coordinator bundle or the release |

**Why a dependency, and why only in tests.** `src/mcp/oauth.js` and
`routes.js` implement RFC 9728, 8414, 7591 and PKCE by hand, on the open
internet, taking anonymous registrations. Every route was tested with requests
we wrote. What was missing is a client we did *not* write, reading the
specifications the way their reference implementation reads them — because the
failure mode of a hand-rolled protocol server is not a crash, it is a quiet
mismatch found by the first real client. The SDK is that client. Shipping it
would mean carrying its dependency tree in the coordinator for a transport we
already have; asking it questions costs nothing at runtime.

**What it found, the first time it ran.** Nothing in the protocol: discovery
from the 401's `WWW-Authenticate`, both metadata documents, dynamic
registration, the S256 challenge, the code exchange at `/oauth/token`,
`initialize`, the `initialized` notification's 202, `tools/list` and
`tools/call` all went through unchanged. That is the answer to the question
[`auth-and-join.md`](./auth-and-join.md) left open: Cloudflare's
`workers-oauth-provider` is **not taken**, because the ~600 lines it would
replace conform, and replacing them would cost the property that an MCP
client's token *is* a device credential revocable from the People screen.

**Why v2, the client package alone.** v1 was one package,
`@modelcontextprotocol/sdk`, with the server and its express stack inside it.
v2 ships the client and the server as separate packages, and this project
needs only the client. Renovate could not offer the move, because to it a new
package name is a new dependency, not a major version. v2 adds a check v1 did
not have: the authorization code and the PKCE verifier are bound to the
authorization server that issued them (SEP-2352), and that binding is checked
when the code comes back. The test's provider keeps `discoveryState` for that
reason, and asserts that the issuer it bound to is ours.

## androidx.browser — Android app

`androidx.browser:browser`, for Custom Tabs: the provider's authorization page
opened inside the app, closing itself when it redirects back. Pinned to an
exact version like everything else here.

**Why a dependency at all.** The alternative is not "no browser" — it is a
WebView, which needs no dependency and is the wrong answer. A Custom Tab is the
real browser: real address bar, real padlock, its own process, the user's own
cookies. A WebView is a login form drawn by the app that is asking for the
login, which is the shape of every credential-phishing screen ever built, and
the fact that it would be *our* app drawing it is not something a person on the
other side of the screen can check.

iOS needs no equivalent because `ASWebAuthenticationSession` is in the SDK.

**Blast radius.** It renders a page and returns; it holds no credential, and
what comes back over the custom scheme is trusted for nothing beyond "go and
ask the host again".

## androidx.webkit — Android app

`androidx.webkit:webkit`, for `ProxyController`: the one way to point an
Android WebView at a proxy, which a page through one of your machines needs
([browse.md](./browse.md)). Pinned to an exact version like everything else
here.

**Why a dependency at all.** The platform WebView has no proxy setting.
Without this the only way to send a web view's connections through a machine
would be to intercept every request in `shouldInterceptRequest`, which sees no
WebSocket, no request body and no TLS of the page's own, and would make the
app the party reading every https page instead of the web view.

**Why a WebView here, when the section above argues against one.** That one
is a sign-in for this app's own credentials, where a page the app draws is the
shape of phishing. This one shows pages on machines the person administers,
or their own session's dev server, and spends no credential of the app's in
the page: the fleet credential stays on the socket to the coordinator, and the
proxy answers only a name and password made for that screen.

**Blast radius.** The override is app-wide, so it is set when the screen opens
and cleared when it closes, and nothing else in the app shows a WebView that
reaches the network while it is set: the console's page loads from the
app's own assets.

## androidx.credentials + googleid — Android app

Used for signing in. Three artifacts, all Google-maintained:

| | |
|---|---|
| `androidx.credentials:credentials` | the platform API that replaced `GoogleSignInClient`, which is deprecated |
| `androidx.credentials:credentials-play-services-auth` | the Play Services provider behind it |
| `com.google.android.libraries.identity.googleid:googleid` | turns a returned credential into a typed ID token |

All three pinned rather than floated, for the same reason `jose` is.

**Why a dependency here.** There is no hand-rolled alternative that is not
worse. The account picker is drawn by the system, not by this app — which is
the security property, because a sign-in screen an app draws is a sign-in
screen an app could fake. Doing this without the platform API would mean an
OAuth flow in a web view, which is the thing every provider now refuses.

**The residual risk, stated.** These run inside the app, so they see whatever
the app sees — which is deliberately little: the app holds one credential for
one fleet, and the ID token they produce is verified at the coordinator against
Google's published keys rather than trusted because the SDK said so. A
malicious version could produce a token the coordinator would reject; it could
not produce one it would accept.

## Checking that the manifest and the lock agree

There is an obvious way to do this and it is destructive:

```sh
npm ci --dry-run          # DON'T
```

**`npm ci` deletes `node_modules` before it does anything, and `--dry-run` does
not stop it.** So the command that looks like "tell me whether these two files
agree" is in fact "empty both dependency trees, then tell me". It reports
success, exits 0, and every tool the project uses is gone — `tsc`, `esbuild`,
`wrangler`. The next thing you run fails with an error about TypeScript not
being installed, which points at nothing.

Learned the direct way, mid-task, in this repo.

The non-destructive answer is already a test, and `verify.sh` runs it:

```sh
node --test test/pinned-dependencies.test.js
```

It reads the JSON and compares it — no install, no network, nothing removed.
It checks three separate properties, because each can break on its own and
only the first is visible in a review:

1. no dependency is declared as a range,
2. what the manifest claims is what the lock installs,
3. the lock's own copy of the root declarations matches the manifest — which
   is the one `npm ci` would otherwise refuse over.

If a tree really does need rebuilding, `npm ci` is the right command for that
job. Just know that rebuilding is what it does, and that the worker's tree may
need the network even when the root's does not: a lockfile bump merged by a bot
is a version nothing has ever fetched onto this machine.

## Everything else that is downloaded, and what keeps it current

> Ensure anything we download is in renovate following our renovate policies.
> Debian images or anything.

Every download is pinned, and every pin is Renovate's to move, under the same
rules as the packages above: exact versions, three days of soak, and a
security fix that does not wait. Where a version alone is not the whole pin
(an image or a file checked against a digest), Renovate moves the version and
a script writes the rest. The **Renovate pin** workflow
(`.github/workflows/renovate-pin.yml`) runs those scripts on Renovate's own
branch and pushes what they write, so the pull request is whole by the time
anybody reads it; until that commit is there, a test names the script and CI
is red. It pushes with a token of its own, `RENOVATE_PIN_TOKEN`, because a
commit pushed with the workflow's token starts no CI (docs/ci.md, *Renovate
pins itself*).

| What | Where | Renovate reads it with | The rest of the pin |
|---|---|---|---|
| Debian 13 and Ubuntu 24.04 / 26.04 cloud images | `DEBIAN_IMAGE`, `UBUNTU_*` in `src/fleet/host/vm-image.js` | each vendor's directory listing (`custom.debian-cloud`, `custom.ubuntu-cloud`) | `node scripts/pin-images.mjs`: address, digest from the vendor's own SHA256SUMS or SHA512SUMS, both sizes |
| Edge router image | `EDGE_IMAGE` in `src/fleet/host/edge-router.js` | this repository's `edge-image/*` releases (github-releases) | `node scripts/pin-edge-image.mjs`: address, digest, sizes, the configuration's offset and the room plan, all from the release's own manifest, checked against its SHA256SUMS |
| OPNsense nano image, the edge image's upstream | `OPNSENSE_IMAGE` in `edge-router.js` | OPNsense's mirror listing (`custom.opnsense`) | a person: the address, digest, sizes and the stock configuration's offset (the pull request says what), and `checked` set last; then the image is built for it by hand (`edge-image.yml`), and its release arrives as the row above |
| Xen guest agent | `GUEST_AGENT` in `vm-image.js` | GitLab releases | `node scripts/pin-guest-agent.mjs` |
| Xen Orchestra installer | `INSTALLER` in `src/fleet/host/xo-deploy.js` | github-digest, the fork's master | `node scripts/pin-xo-installer.mjs`: `base` and every file's SHA-256 |
| Homebrew's installer script, offered on a Mac with no Homebrew | `HOMEBREW_INSTALL_COMMIT` in `install/install.sh` | github-digest, `Homebrew/install`'s main | `node scripts/pin-homebrew-install.mjs`: `HOMEBREW_INSTALL_SHA256`, the script's SHA-256 at that commit. brew itself is not pinned: the script clones it from upstream |
| Node bundled in the deb, and the one the installer puts in `/usr/local` | `install/deb/node.env`, and `NODE_VERSION` in `install/prereq.sh`, moved together (a test holds them equal) | node-version, LTS lines | checked against nodejs.org's SHASUMS256.txt when the deb is built, and by the box when it installs it |
| Node and the JDK in CI | `node-version:`, `java-version:` in `.github/workflows/` | node-version; Adoptium's assets API (`custom.adoptium`), LTS lines only | none |
| Images CI runs | `docker run … debian:<n>` in workflows, `FROM` in each Containerfile | docker | none; tags by number, never codename |
| Claude Code, Renovate itself | annotated where they are written | npm, GitHub releases | none |
| The sandbox's Node line | `ARG NODE_MAJOR` in `sandbox/Containerfile` | node-version, even majors only | none |
| reverse-api-engineer, on the browser image | `ARG REVERSE_API_VERSION` in `sandbox/Containerfile` | pypi | none: the Playwright MCP it starts is the version it pins, read from it when the image is built. Its Python dependencies are what pip resolves for that version that day, as the engines' npm dependencies are |
| Sentry for iOS | `packages:` in `apps/ios/project.yml` | GitHub releases | none |
| Gradle | `distributionUrl` in `apps/android/gradle/wrapper/gradle-wrapper.properties` | gradle-wrapper | `node scripts/pin-gradle-wrapper.mjs`: `distributionSha256Sum`, from Gradle's own `.sha256` for that distribution. Renovate writes it only where its host lets it run the wrapper task, which the hosted app does not and `renovate.json` cannot change (#2087 arrived with the old checksum); until the pin is there the Android build is red, because the wrapper refuses the download |
| Trivy, which CI scans the lockfiles and images with | `TRIVY_VERSION` in `scripts/trivy.mjs` | GitHub releases; never automerged | `node scripts/pin-trivy.mjs`: `TRIVY_SHA256`, the archive's SHA-256 from the release's own checksum file, once the release and both files are three days old and GitHub's own digest of the archive agrees. Not through Aqua's actions, whose tags were moved to malicious commits in March 2026 (docs/ci.md, *Trivy, beside Renovate*) |

**The soak, where a source has no dates.** A directory listing and git-refs
carry no release dates, and Renovate holds an update with none back for good
under `minimumReleaseAge`. So none of these is read from one as it stands: the
cloud images' and OPNsense's datasources read the date out of the build's
name, and the two installers follow their branch through `github-digest`,
which dates the commit the branch points at. No update is let through
undated (`minimumReleaseAgeBehaviour: timestamp-optional` appears nowhere, and
`test/renovate-pins.test.js` keeps it that way), so Renovate itself opens no
branch and no pull request until the build or commit is three days old; until
then it is listed under the Dependency Dashboard's *Pending Status Checks*. A
commit that lands inside the three days restarts the wait for the newer one,
which is the one that would be pinned. The pin scripts check the age again,
from the vendor's own checksum file or the commit's date, and refuse a younger
one, as a second line.

The installers were once read through git-refs and let through undated, which
opened each pull request the moment upstream committed and left it red for
three days while its script refused it (Homebrew's installer, #1944). The JDK
was the other way round: Renovate's `java-version` datasource carries no dates
either, and with the soak required it was held for good, so the pin stayed at
25.0.4+7 through three later builds. It is read from Adoptium's assets API now,
which dates each build, and `test/renovate-pins.test.js` fails any custom
manager that reads a datasource with no dates.

**What changed, where a source has no notes.** Renovate's release notes come
from a project's releases between two versions, and these sources have none to
find. The two installers' pull requests link the diff between the two commits
instead, which is what has to be read before a script run as root, or with an
administrator's `sudo` during a root install, is pinned, and OPNsense's links
that release series' notes from its own documentation. The cloud images
publish nothing per build, so theirs links nothing.

**Not pinned, on purpose.** Packages from a distribution's own repository (apt
on the images and in the sandbox, apk in the egress proxy, Homebrew on the Mac
runners) come signed from that distribution and are kept current by it; a pin
would hold back its security updates. brew itself, where the installer offers
Homebrew on a Mac, is the same case: the pinned script clones it from
Homebrew's repository, and Homebrew keeps it current. `compileSdk`, `minSdk`
and the Android SDK platform and build-tools move by hand, for the reason the
rule in `renovate.json` gives.

## What was deliberately NOT taken

**A JOSE library for our own signing.** `src/fleet/crypto.js` calls
`crypto.subtle.sign` and `verify` directly. That is one primitive with no
format to parse and no negotiation to get wrong — the argument above does not
apply, and a library would be carried for two function calls.

**An OAuth *server* library for the remote MCP endpoint.** The authorization
server in `src/mcp/oauth.js` is hand-written, and the candidate for replacing
it — Cloudflare's `workers-oauth-provider` — is a real option now that the
coordinator only runs as a Worker. It is held rather than taken, because it
would issue tokens of its own where today an MCP client's token *is* a device
credential revocable from the People screen. The MCP SDK, as a dev-only
conformance oracle, is what decides — [`auth-and-join.md`](./auth-and-join.md).

**A secrets manager.** See `docs/trust.md`: it is a place to put the same
question, plus an availability dependency on every session start.

**A sign-in SDK on iOS.** `AuthenticationServices` is in the operating system;
Sign in with Apple is `SignInWithAppleButton` and one delegate callback. The
iOS app's only package is Sentry (`sentry-cocoa`, pinned exact in
`project.yml`), taken for the same reasons as the Worker's —
[`error-reporting.md`](./error-reporting.md).

**A Google sign-in SDK beyond the three above.** Firebase Auth would have done
it too, and would have brought an account system, a user database and a second
place for identity to live — for a coordinator whose entire model is "check a
verified email against a list".
