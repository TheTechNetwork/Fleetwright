#!/usr/bin/env bash
# The coordinator container, built and driven — the proof behind the paragraph.
#
# WHY THIS EXISTS. worker/Containerfile says what has been proven of it: built,
# started, driven through /healthz, /api/hosts and pin minting, state surviving
# a restart. That sentence was true the evening it was written, on one person's
# machine, and nothing kept it true. The image is a Dockerfile plus a workerd
# config plus a bundle, and each of those changes for reasons that have nothing
# to do with the container — a new `env.FLEETWRIGHT_*` the capnp does not map
# is the one failure workerd.capnp names as "the one this file can have", and
# it is silent: the variable is simply never seen.
#
# So this is the paragraph, as a script, run by worker.yml on every change to
# the bundle. It does what an operator following coordinator-deploy.md does,
# and then what a host does:
#
#   1. build the image from the repository root
#   2. start it with a volume, a sign-in issuer, the address of its first
#      admin, and a public origin
#   3. /healthz answers; the named admin signs in through a stub issuer this
#      script starts, the way a phone does, and /api/hosts answers the
#      credential that sign-in issued. The issuer is on loopback, so this is
#      the one place the image runs under a config of the smoke's own, which
#      lets the Worker reach loopback and changes nothing else; smoke_config
#      says why the image's own refuses it
#   4. mint a pin — the reply carries the one-line install command, with the
#      pin as an environment variable and not in the URL
#   5. enrol a REAL host with it — bin/fleetwright-sidecar, the code a box
#      ships, not a curl that imitates it — and ask the coordinator, the way
#      `doctor` does, whether it knows the host
#   6. restart the container: the host is still known, and a pin minted BEFORE
#      the restart still spends AFTER it, so the Durable Object's SQLite is on
#      the volume and not in the container's own filesystem
#   7. the spent pin refuses a second host — single-use survives the restart too
#   8. a fresh machine joins with a join token (#357): the admin makes one for
#      a name, the installer's own join_with_token spends it with
#      FLEETWRIGHT_JOIN_TOKEN and FLEETWRIGHT_HOST_ID in its environment, and
#      the host is enrolled under that name, its join.json is gone, and the
#      token is in neither the installer's output nor the coordinator's log
#   9. the sidecar's own transport holds a socket open: Node's WebSocket with
#      the proof headers, and its heartbeat answered by the runtime's
#      auto-response — the frame every host sends for weeks, proven against
#      real workerd rather than the Node harness
#
# ENGINE-AGNOSTIC. CI has docker; the box this was first proven on has podman;
# the two take the same verbs for everything used here. CONTAINER_ENGINE names
# one, otherwise whichever is installed is used, docker first.
#
# Run it from the repository root, with the root dependencies installed (the
# sidecar imports `jose` from node_modules):
#
#   npm ci && scripts/container-smoke.sh
#
# CONTAINER_BUILD_ARGS is appended to the build, for a box whose outbound TLS
# is intercepted and needs its CA bundle mounted into the build stage; CI needs
# nothing there. SMOKE_BIND and SMOKE_PORT pick where the container is
# published (127.0.0.1:18787 by default) for a machine where loopback publishing
# is not reachable from the host side.
set -euo pipefail

ENGINE="${CONTAINER_ENGINE:-}"
if [ -z "$ENGINE" ]; then
  if command -v docker >/dev/null 2>&1; then ENGINE=docker
  elif command -v podman >/dev/null 2>&1; then ENGINE=podman
  else echo "neither docker nor podman is on PATH — nothing to build the container with" >&2; exit 2
  fi
fi
command -v node >/dev/null 2>&1 || { echo "node is not on PATH — the sidecar needs it to enrol" >&2; exit 2; }
[ -f worker/Containerfile ] || { echo "run this from the repository root: worker/Containerfile is not here" >&2; exit 2; }
[ -d node_modules/jose ] || { echo "node_modules/jose is missing — run npm ci first; the sidecar imports it" >&2; exit 2; }

BIND="${SMOKE_BIND:-127.0.0.1}"
PORT="${SMOKE_PORT:-18787}"
URL="http://$BIND:$PORT"
TAG="${SMOKE_IMAGE:-fleetwright-coordinator:smoke}"
# Unique per run, so two runs on one machine — or a run that died before its
# cleanup — never share state and never fight over a name.
RUN_ID="$$-$(date +%s)"
NAME="fleetwright-smoke-$RUN_ID"
VOLUME="fleetwright-smoke-state-$RUN_ID"
WORK="$(mktemp -d)"
# THE PERSON THIS FLEET IS FOR. Signing in is the only way into a coordinator,
# so the smoke signs in as the address it names the first admin, through an
# issuer of its own: the stub below, at an address the container sees as its
# own loopback, which is the one place oidc.js fetches keys over plain http.
FIRST_ADMIN="admin@smoke.test"
AUDIENCE="fleetwright-smoke"
ISSUER_PORT=18788
ISSUER="http://127.0.0.1:$ISSUER_PORT"
ISSUER_NAME="$NAME-issuer"
# The image the build stage already pulled, so the issuer costs no download.
NODE_IMAGE="$(sed -n 's/^FROM \([^ ]*node[^ ]*\) AS build$/\1/p' worker/Containerfile)"
[ -n "$NODE_IMAGE" ] || { echo "worker/Containerfile names no node image for its build stage" >&2; exit 2; }
CRED=""

step() { printf '\n\033[1m%s\033[0m\n' "$*"; }
ok()   { printf '  ok   %s\n' "$*"; }
die()  { printf '\n  FAIL %s\n\n' "$*" >&2; "$ENGINE" logs "$NAME" 2>&1 | tail -n 40 | sed 's/^/  | /' >&2 || true; exit 1; }

cleanup() {
  "$ENGINE" rm -f "$ISSUER_NAME" >/dev/null 2>&1 || true
  "$ENGINE" rm -f "$NAME" >/dev/null 2>&1 || true
  "$ENGINE" volume rm -f "$VOLUME" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

# --- the admin's side: curl with the credential a sign-in issued ---------------
api() { # api METHOD PATH [JSON]
  local method="$1" path="$2" body="${3:-}"
  if [ -n "$body" ]; then
    curl -sS -X "$method" -H "authorization: Bearer $CRED" -H 'content-type: application/json' --data "$body" "$URL$path"
  else
    curl -sS -X "$method" -H "authorization: Bearer $CRED" "$URL$path"
  fi
}

# --- the stub issuer -------------------------------------------------------------
# A key pair made here; the public half served by a node process in the
# coordinator's own network namespace, so 127.0.0.1 is the same address from
# workerd's side; the private half kept here to sign the admin's ID token. The
# same RS256 shape test/helpers/stub-issuer.js serves the workerd tests.
make_issuer() {
  node --input-type=module -e '
    import { writeFileSync } from "node:fs";
    const [dir, issuer] = process.argv.slice(1);
    const pair = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
    const pub = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "smoke", alg: "RS256", use: "sig" };
    writeFileSync(`${dir}/issuer.json`, JSON.stringify({
      "/.well-known/openid-configuration": { issuer, jwks_uri: `${issuer}/.well-known/jwks.json` },
      "/.well-known/jwks.json": { keys: [pub] },
    }));
    writeFileSync(`${dir}/issuer-key.json`, JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey)));
  ' "$WORK" "$ISSUER"
}
# THE ONE THING THE SMOKE RUNS DIFFERENTLY FROM AN OPERATOR: what the Worker may
# reach. The image's config.capnp names no outbound network, so workerd gives
# the Worker its default, public addresses only, which is what a coordinator in
# production needs (Google, Apple, GitHub, APNs, FCM) and keeps a forged issuer
# URL from turning sign-in into a probe of the box's own network. The stub
# issuer is on loopback, so under that default the sign-in fails with
# "connecting to 127.0.0.1:18788 is not allowed". This config, written here and
# never into the image, is the image's own: it imports config.capnp and serves
# the same `fleet` Worker, the same disk and the same socket, and adds only
# loopback to what it may reach. capnp cannot take a field out of an imported
# constant, so the two services and the socket are repeated from it.
smoke_config() {
  cat >"$WORK/smoke.capnp" <<'EOF'
using Workerd = import "/workerd/workerd.capnp";
using Coordinator = import "config.capnp";

const config :Workerd.Config = (
  services = [
    (name = "fleet", worker = Coordinator.fleet),
    (name = "state", disk = (path = "/data", writable = true)),
    (name = "internet", network = (allow = ["public", "local"], tlsOptions = (trustBrowserCas = true))),
  ],
  sockets = [ (name = "http", address = "0.0.0.0:8787", http = (), service = "fleet") ],
);
EOF
  chmod 644 "$WORK/smoke.capnp"
}
serve_issuer() {
  "$ENGINE" create --name "$ISSUER_NAME" --network "container:$NAME" "$NODE_IMAGE" node -e '
    const docs = JSON.parse(require("fs").readFileSync("/tmp/issuer.json", "utf8"));
    require("http").createServer((req, res) => {
      const body = docs[req.url];
      res.writeHead(body ? 200 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify(body ?? {}));
    }).listen(Number(process.argv[1]), "127.0.0.1");
  ' "$ISSUER_PORT" >/dev/null
  "$ENGINE" cp "$WORK/issuer.json" "$ISSUER_NAME:/tmp/issuer.json"
  "$ENGINE" start "$ISSUER_NAME" >/dev/null
}
# An ID token for an address, signed with the issuer's private half.
id_token() { # id_token EMAIL
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    const [keyFile, issuer, audience, email] = process.argv.slice(1);
    const key = await crypto.subtle.importKey("jwk", JSON.parse(readFileSync(keyFile, "utf8")), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const head = b64({ alg: "RS256", kid: "smoke", typ: "JWT" });
    const claims = b64({ iss: issuer, aud: audience, sub: email, email, email_verified: true, nonce: crypto.randomUUID(), iat: now, exp: now + 600 });
    const sig = Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${head}.${claims}`))).toString("base64url");
    process.stdout.write(`${head}.${claims}.${sig}`);
  ' "$WORK/issuer-key.json" "$ISSUER" "$AUDIENCE" "$1"
}
# One JSON field out of a reply, without jq — node is already required.
field() { node -e 'const b=JSON.parse(require("fs").readFileSync(0,"utf8"));const v=process.argv[1].split(".").reduce((o,k)=>o?.[k],b);process.stdout.write(v==null?"":String(v))' "$1"; }

wait_healthy() {
  local i
  for i in $(seq 1 60); do
    if curl -fsS "$URL/healthz" >"$WORK/healthz.json" 2>/dev/null; then return 0; fi
    sleep 0.5
  done
  return 1
}

# --- the host's side: the sidecar itself ---------------------------------------
# No /etc file, a key in the work directory, a name we choose. The coordinator
# URL is the one the container is published on.
sidecar() { # sidecar HOST_ID VERB [ARGS]
  local host="$1"; shift
  FLEETWRIGHT_SIDECAR_ENV_FILE=/dev/null \
  FLEETWRIGHT_COORDINATOR_URL="$URL" \
  FLEETWRIGHT_HOST_ID="$host" \
  FLEETWRIGHT_HOST_KEY="$WORK/$host/host-key.json" \
    node bin/fleetwright-sidecar "$@"
}
# What `fleetwright-sidecar doctor` asks the coordinator, and nothing else: it
# asks the hub too, and there is no hub here. Same function, same signature.
known() { # known HOST_ID → prints ok|<reason>
  FLEETWRIGHT_COORDINATOR_URL="$URL" node --input-type=module -e '
    import { loadOrCreateKey, checkEnrolled } from "./src/fleet/host/identity.js";
    const [hostId, keyFile] = process.argv.slice(1);
    const key = await loadOrCreateKey(keyFile);
    const r = await checkEnrolled({ origin: process.env.FLEETWRIGHT_COORDINATOR_URL, hostId, privateJwk: key.privateJwk });
    process.stdout.write(r.ok ? "ok" : String(r.reason));
  ' "$1" "$WORK/$1/host-key.json"
}
# THE INSTALLER'S OWN JOIN, NOT AN IMITATION OF IT: join_with_token and what it
# calls, cut out of install/install.sh by name and run under bash with
# FLEETWRIGHT_JOIN_TOKEN and FLEETWRIGHT_HOST_ID in the environment, as the
# line the app shows hands them in. The rest of an install (packages, units,
# a service account) is not this smoke's to prove, so the account is this one
# and the sidecar is this tree's, through the installer's own sidecar_cli.
join_install() { # join_install HOST_ID TOKEN → the installer's output
  local host="$1" token="$2" f
  printf 'FLEETWRIGHT_HOST_ID=\nFLEETWRIGHT_HOST_KEY=%s\nFLEETWRIGHT_JOIN_FILE=\n' "$WORK/$host/host-key.json" >"$WORK/$host.env"
  {
    printf 'set -euo pipefail\n'
    printf 'ok()   { printf "  ok   %%s\\n" "$*"; }\nwarn() { printf "  warn %%s\\n" "$*"; }\n'
    printf 'sidecar_tree() { printf %%s "$DIR"; }\n'
    for f in set_env get_env as_sidecar sidecar_cli write_join_file join_with_token; do
      grep -q "^$f() {" install/install.sh || { echo "install/install.sh no longer defines $f" >&2; return 2; }
      sed -n "/^$f() {/,/^}/p" install/install.sh
    done
    printf 'join_with_token\necho "ENROLLED=$ENROLLED"\n'
  } >"$WORK/join.sh"
  FLEETWRIGHT_JOIN_TOKEN="$token" FLEETWRIGHT_HOST_ID="$host" FLEETWRIGHT_SIDECAR_ENV_FILE=/dev/null \
  NODE_BIN="$(command -v node)" SIDECAR_NODE_BIN="$(command -v node)" DIR="$PWD" \
  SIDECAR_USER="$(id -un)" SIDECAR_ENV="$WORK/$host.env" ENROL_URL="$URL" ENROLLED=0 \
    bash "$WORK/join.sh" </dev/null
}

step "Building worker/Containerfile with $ENGINE"
# shellcheck disable=SC2086 — CONTAINER_BUILD_ARGS is a list by design
"$ENGINE" build -f worker/Containerfile -t "$TAG" ${CONTAINER_BUILD_ARGS:-} . >"$WORK/build.log" 2>&1 \
  || { tail -n 40 "$WORK/build.log" >&2; echo "the image did not build" >&2; exit 1; }
ok "$TAG"

step "Starting it with a volume on /data"
"$ENGINE" volume create "$VOLUME" >/dev/null
make_issuer || die "could not make the stub issuer's key"
smoke_config
# Created, given the smoke's config beside the image's, then started: the
# config is copied in rather than mounted, as the issuer's documents are, so no
# volume label or host permission stands between it and the coordinator user,
# and it is still there after the restart below.
"$ENGINE" create --name "$NAME" -p "$BIND:$PORT:8787" -v "$VOLUME:/data" \
  -e "FLEETWRIGHT_AUTH_ISSUERS=$ISSUER" \
  -e "FLEETWRIGHT_AUTH_AUDIENCES=$AUDIENCE" \
  -e "FLEETWRIGHT_FIRST_ADMIN=$FIRST_ADMIN" \
  -e "FLEETWRIGHT_PUBLIC_ORIGIN=$URL" \
  -e "FLEETWRIGHT_INSTALL_URL=https://example.invalid/install/bootstrap.sh" \
  --entrypoint /usr/local/bin/workerd \
  "$TAG" serve /opt/coordinator/smoke.capnp >/dev/null
"$ENGINE" cp "$WORK/smoke.capnp" "$NAME:/opt/coordinator/smoke.capnp"
"$ENGINE" start "$NAME" >/dev/null
wait_healthy || die "/healthz did not answer within 30s"
ok "/healthz: $(cat "$WORK/healthz.json")"

step "The named first admin signs in, and is the admin"
serve_issuer || die "the stub issuer did not start beside the coordinator"
# The issuer was started after the coordinator, so its first sign-in may beat
# the server's listen: a few tries, a quarter of a second apart.
for _ in $(seq 1 20); do
  curl -sS -X POST -H 'content-type: application/json' \
    --data "{\"idToken\":\"$(id_token "$FIRST_ADMIN")\",\"deviceName\":\"smoke\"}" \
    "$URL/api/session" >"$WORK/session.json" || true
  CRED="$(field token <"$WORK/session.json" 2>/dev/null || true)"
  [ -n "$CRED" ] && break
  sleep 0.25
done
[ -n "$CRED" ] || die "the named first admin could not sign in: $(cat "$WORK/session.json")"
[ "$(field client.admin <"$WORK/session.json")" = true ] || die "the named first admin signed in as a member: $(cat "$WORK/session.json")"
ok "$FIRST_ADMIN signed in through the stub issuer and is the admin"
api GET /api/hosts >"$WORK/hosts.json" || die "GET /api/hosts failed"
[ "$(field ok <"$WORK/hosts.json")" = true ] || die "GET /api/hosts did not say ok: $(cat "$WORK/hosts.json")"
ok "/api/hosts answers the credential"
# And refuses without one — a coordinator that answers everyone is the
# failure the 503-without-sign-in rule exists to prevent.
status="$(curl -sS -o /dev/null -w '%{http_code}' "$URL/api/hosts")"
[ "$status" = 401 ] || die "GET /api/hosts without a credential answered $status, not 401"
ok "and refuses without one (401)"

step "Minting a pin"
api POST /api/enroll '{"label":"smoke"}' >"$WORK/pin1.json" || die "POST /api/enroll failed"
CODE1="$(field code <"$WORK/pin1.json")"
INSTALL="$(field install <"$WORK/pin1.json")"
[[ "$CODE1" =~ ^[0-9]{6}$ ]] || die "no six-digit code in $(cat "$WORK/pin1.json")"
case "$INSTALL" in
  *"FLEETWRIGHT_ENROL_PIN=$CODE1 /bin/sh"*) ;;
  *) die "the install line does not carry the pin as an environment variable: $INSTALL" ;;
esac
case "$INSTALL" in
  *"pin="*|*"$CODE1/"*) die "the pin is in the URL: $INSTALL" ;;
esac
ok "$INSTALL"

step "A real host enrols with it"
mkdir -p "$WORK/smoke-one"
sidecar smoke-one enrol "$CODE1" >"$WORK/enrol1.log" 2>&1 || { cat "$WORK/enrol1.log" >&2; die "fleetwright-sidecar enrol failed"; }
grep -q "^enrolled smoke-one at $URL" "$WORK/enrol1.log" || die "unexpected enrol output: $(cat "$WORK/enrol1.log")"
[ -f "$WORK/smoke-one/host-id.json" ] || die "the sidecar did not record its assigned name beside the key"
[ "$(known smoke-one)" = ok ] || die "the coordinator does not know smoke-one after enrolling: $(known smoke-one)"
ok "enrolled, and the coordinator vouches for the key"

step "A second pin, minted before the restart"
api POST /api/enroll '{"label":"smoke, after restart"}' >"$WORK/pin2.json" || die "second POST /api/enroll failed"
CODE2="$(field code <"$WORK/pin2.json")"
[[ "$CODE2" =~ ^[0-9]{6}$ ]] || die "no six-digit code in $(cat "$WORK/pin2.json")"
ok "pin $CODE2 is pending"

step "Restarting the container"
# The issuer first: it lives in this container's network namespace, which the
# restart replaces, and podman will not restart a container another one is
# sharing. The admin's credential outlives it; nothing below signs in again.
"$ENGINE" rm -f "$ISSUER_NAME" >/dev/null 2>&1 || true
"$ENGINE" restart "$NAME" >/dev/null
wait_healthy || die "/healthz did not answer within 30s of the restart"
ok "back up"

step "State survived: the host is still known, the pin still spends"
[ "$(known smoke-one)" = ok ] || die "the restart forgot smoke-one — /data is not where the Durable Object writes: $(known smoke-one)"
ok "smoke-one is still enrolled"
mkdir -p "$WORK/smoke-two"
sidecar smoke-two enrol "$CODE2" >"$WORK/enrol2.log" 2>&1 || { cat "$WORK/enrol2.log" >&2; die "the pin minted before the restart did not spend after it"; }
[ "$(known smoke-two)" = ok ] || die "smoke-two enrolled but is not known: $(known smoke-two)"
ok "smoke-two enrolled with the pre-restart pin"
api GET /api/hosts/enrolled >"$WORK/enrolled.json"
grep -q '"smoke-one"' "$WORK/enrolled.json" && grep -q '"smoke-two"' "$WORK/enrolled.json" \
  || die "/api/hosts/enrolled does not list both: $(cat "$WORK/enrolled.json")"
ok "/api/hosts/enrolled lists both"

step "A spent pin is spent"
mkdir -p "$WORK/smoke-three"
if sidecar smoke-three enrol "$CODE1" >"$WORK/enrol3.log" 2>&1; then
  die "the pin smoke-one spent was accepted a second time"
fi
grep -q "enrolment failed" "$WORK/enrol3.log" || die "unexpected refusal: $(cat "$WORK/enrol3.log")"
ok "refused: $(sed -n 's/^enrolment failed: //p' "$WORK/enrol3.log" | head -n 1)"

step "A fresh machine joins with a join token, and the token is never said"
# Made the way both phones make one, under Add a machine, Set up a machine
# later. The reply carries the token once; nothing below prints it.
api POST /api/join-tokens '{"hostId":"smoke-joined"}' >"$WORK/join-token.json" || die "POST /api/join-tokens failed"
TOKEN="$(field token <"$WORK/join-token.json")"
[[ "$TOKEN" =~ ^fwj_[0-9a-f]{12}_[0-9a-f]{48}$ ]] || die "no join token in $(cat "$WORK/join-token.json")"
join_install smoke-joined "$TOKEN" >"$WORK/join.log" 2>&1 || { cat "$WORK/join.log" >&2; die "the installer's join_with_token failed"; }
grep -q '^ENROLLED=1$' "$WORK/join.log" || die "the installer did not enrol with the token: $(cat "$WORK/join.log")"
[ "$(known smoke-joined)" = ok ] || die "the coordinator does not know smoke-joined after it joined: $(known smoke-joined)"
api GET /api/hosts/enrolled >"$WORK/enrolled.json"
grep -q '"smoke-joined"' "$WORK/enrolled.json" || die "/api/hosts/enrolled does not list smoke-joined: $(cat "$WORK/enrolled.json")"
ok "smoke-joined is enrolled under the name the token was made for"
[ ! -e "$WORK/smoke-joined/join.json" ] || die "join.json is still on disk after the token was spent"
ok "join.json is gone"
"$ENGINE" logs "$NAME" >"$WORK/coordinator.log" 2>&1 || true
for out in "$WORK/join.log" "$WORK/coordinator.log"; do
  ! grep -qF -e "$TOKEN" -e "${TOKEN##*_}" "$out" || die "the join token is in $(basename "$out")"
done
ok "the token is in neither the installer's output nor the coordinator's log"

step "A host holds the socket, and its heartbeats are answered"
# The transport a real sidecar runs, with its heartbeat turned up from every
# twenty seconds to every 300ms, for three seconds: enough to see several pongs
# come back from the runtime's auto-response and the host listed as connected.
FLEETWRIGHT_COORDINATOR_URL="$URL" node --input-type=module -e '
  import { loadOrCreateKey, proveIdentity } from "./src/fleet/host/identity.js";
  import { WebSocketTransport } from "./src/fleet/host/transports/websocket.js";
  const [hostId, keyFile] = process.argv.slice(1);
  const origin = process.env.FLEETWRIGHT_COORDINATOR_URL;
  const key = await loadOrCreateKey(keyFile);
  const warned = [];
  const transport = new WebSocketTransport({
    origin, hostId,
    proof: () => proveIdentity({ origin, hostId, privateJwk: key.privateJwk }),
    logger: { debug() {}, info() {}, warn: (m) => warned.push(m), error: (m) => warned.push(m) },
    pingIntervalMs: 300, pongGraceMs: 250,
  });
  await transport.start();
  await new Promise((r) => setTimeout(r, 3000));
  const up = transport.connected;
  const beats = transport.heartbeats;
  await transport.stop();
  if (!up) { console.error("the socket did not stay up: " + warned.join(" | ")); process.exit(1); }
  if (beats < 3) { console.error("only " + beats + " heartbeats were answered in 3s: " + warned.join(" | ")); process.exit(1); }
  if (warned.length) { console.error("the transport warned: " + warned.join(" | ")); process.exit(1); }
  process.stdout.write(String(beats));
' smoke-one "$WORK/smoke-one/host-key.json" >"$WORK/beats.txt" 2>"$WORK/beats.err" || { cat "$WORK/beats.err" >&2; die "the transport did not hold its socket against the container"; }
ok "smoke-one held the socket for 3s and $(cat "$WORK/beats.txt") heartbeats were answered"

printf '\n\033[1mcontainer smoke passed\033[0m — %s, %s\n\n' "$ENGINE" "$TAG"
