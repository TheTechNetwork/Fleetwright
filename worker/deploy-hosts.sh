# Where the deploy puts each Worker, read from the coordinator's config.
#
# Sourced by the deploy steps in .github/workflows/worker.yml, and run by
# test/deploy-hosts.test.js through those same steps with Cloudflare stubbed.
# Not executable and not a command: a set of functions the steps share, so the
# hostname is found one way in every step rather than three.
#
# THE FLEET'S OWN HOSTNAME used to be found by a regex over the first
# `custom_domain = true` route in the config. That is still how a fork's is
# found, and only a fork's. A coordinator that holds several fleets
# (FLEETWRIGHT_TENANT_DOMAIN, CONTRACT-T §3) names its legacy host in
# FLEETWRIGHT_LEGACY_HOST instead, and its tenants answer on a wildcard route,
# which no regex for a Custom Domain finds. Reading the pattern there would go
# on working right up to the day the routes changed shape, and then deploy the
# minter's key path and the relays nowhere, with nothing failing (risk 4).
#
# THE TENANT DOMAIN'S ROUTES are added at deploy, in copies of the configs,
# only when Cloudflare says the zone is in this account and active. Committed,
# they would fail every deploy until the owner has moved the domain (CONTRACT-T
# §9 steps 9 and 10); added here, the first deploy after that move adds them
# with nobody editing a file, and every deploy before it is the one it was.

# A `NAME = "value"` line from a wrangler config, comments ignored: the first,
# which is the [vars] entry in every config this repository ships.
deploy_var() {
  { grep -v '^[[:space:]]*#' "$1" || true; } \
    | sed -n "s/^[[:space:]]*$2[[:space:]]*=[[:space:]]*\"\([^\"]*\)\".*/\1/p" \
    | head -1 \
    | tr 'A-Z' 'a-z'
}

# Sets fleet_host, tenant_domain and tenant_slug from a coordinator config.
#
# fleet_host is the one hostname every phone and box already has: the legacy
# host in tenant mode, a fork's Custom Domain otherwise, or nothing (a fork on
# workers.dev, or tenant mode with no legacy fleet). The regex is read only
# when neither tenant setting is there, which is every fork and no config of
# ours.
deploy_hosts() {
  tenant_domain=$(deploy_var "$1" FLEETWRIGHT_TENANT_DOMAIN)
  fleet_host=$(deploy_var "$1" FLEETWRIGHT_LEGACY_HOST)
  tenant_slug=$(deploy_var "$1" FLEETWRIGHT_LEGACY_TENANT)
  if [ -z "$fleet_host" ] && [ -z "$tenant_domain" ]; then
    fleet_host=$({ grep -v '^[[:space:]]*#' "$1" || true; } \
      | sed -n 's/.*pattern *= *"\([^"/*]*\)", *custom_domain *= *true.*/\1/p' \
      | head -1)
  fi
  return 0
}

# What Cloudflare says of a zone of that name in this account: its status
# ("active", "pending", ...), or nothing when it lists none or cannot be asked.
# Twenty seconds at most: deploy_zone_of asks once per suffix, and a hung
# connection here used to hold the deploy until the job's own timeout.
deploy_zone_status() {
  curl -fsS --max-time 20 -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
      "https://api.cloudflare.com/client/v4/zones?name=$1&account.id=$CLOUDFLARE_ACCOUNT_ID" 2>/dev/null \
    | node -e 'let s="";process.stdin.on("data",(d)=>{s+=d}).on("end",()=>{try{const z=(JSON.parse(s).result??[])[0];if(z)console.log(z.status||"listed")}catch{}})' \
    || true
}

# The zone a hostname is in, asked of Cloudflare longest suffix first, so a
# name under a two-part suffix finds its own zone rather than a guess. A token
# that cannot list zones still gets an answer: the last two labels, which is
# the zone for every name this project deploys under.
deploy_zone_of() {
  local candidate=$1
  while [ -n "$candidate" ] && [ "${candidate#*.}" != "$candidate" ]; do
    if [ -n "$(deploy_zone_status "$candidate")" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
    candidate=${candidate#*.}
  done
  printf '%s' "$1" | awk -F. 'NF>=2 {print $(NF-1)"."$NF}'
}

# Sets tenant_zone to the tenant domain when Cloudflare holds it, active, in
# this account, and to nothing otherwise. A zone still waiting for its
# nameservers has no certificate yet (CONTRACT-T §7, preconditions), so routes
# on it would answer nobody. Says why when there is a domain and no zone,
# unless asked to be quiet: the deploy step says it once for every step.
deploy_tenant_zone() {
  tenant_zone=""
  [ -n "$tenant_domain" ] || return 0
  local status
  status=$(deploy_zone_status "$tenant_domain")
  if [ "$status" = active ]; then
    tenant_zone=$tenant_domain
  elif [ "${1:-}" != quiet ]; then
    # SAID AS WHAT IS GOING TO HAPPEN, not as done: this runs before any
    # Worker is deployed, and a check after it (deploy_moving_check) may
    # still stop the deploy altogether.
    if [ -n "$status" ]; then
      echo "::notice::$tenant_domain is in this Cloudflare account but $status, not active, so this deploy adds only ${fleet_host:-the committed} routes. Its routes are added by the first deploy after it is active (CONTRACT-T §9, step 9)."
    else
      echo "::notice::$tenant_domain is not a zone this token can see in this Cloudflare account, so this deploy adds only ${fleet_host:-the committed} routes. Its routes are added by the first deploy after the zone is there and CLOUDFLARE_API_TOKEN can read it (CONTRACT-T §9, steps 9 and 10)."
    fi
  fi
  return 0
}

# The tenant domain's routes for one Worker (CONTRACT-T §2.2), as TOML inline
# tables, or nothing while there is no tenant zone. The minter's signing page
# is added beside its own, because it depends on a repository variable.
#
#   coordinator  every fleet, *.<domain>/*, and the operator's ops.<domain>/*,
#                named as well so a route added later under the wildcard
#                cannot take it. The wildcard also reaches auth.<domain>,
#                which the coordinator answers itself, Apple's notification
#                address included (src/fleet/coordinator/apple-notify.js).
#                IF THE RELAY IS EVER DEPLOYED, its auth.<domain>/* route
#                takes that host, and auth.<domain>/apple/* then needs a
#                coordinator route of its own, more specific than the relay's,
#                or a person who withdraws at Apple is signed out of no fleet
#   minter       the deposit key's one public path on every fleet's address,
#                more specific than the coordinator's wildcard, so it wins
#   demo         demo.<domain>/*, a route and not a Custom Domain, because a
#                route beats a Custom Domain on the same name and the
#                wildcard would otherwise swallow it; and, only when the
#                repository variable FLEETWRIGHT_APEX_DEMO is 1, the bare
#                <domain> as a Custom Domain, which no wildcard covers, so the
#                product page and its /privacy answer at https://<domain>, the
#                address the store listings give for a hosted fleet. OPT-IN
#                BECAUSE IT TAKES THE NAME OVER: wrangler, run by CI, replaces
#                any DNS record or Worker already on the bare name without
#                asking, so the owner turns it on after checking there is
#                none (docs/tenancy.md, the owner's step 7)
#   auth         auth.<domain>/*, the sign-in relay's script (CONTRACT-T §3.6)
deploy_tenant_routes() {
  [ -n "$tenant_zone" ] || return 0
  local z="zone_name = \"$tenant_zone\""
  case $1 in
    coordinator) printf '{ pattern = "*.%s/*", %s }, { pattern = "ops.%s/*", %s }' "$tenant_zone" "$z" "$tenant_zone" "$z" ;;
    minter) printf '{ pattern = "*.%s/.well-known/fleetwright-minter", %s }' "$tenant_zone" "$z" ;;
    demo)
      printf '{ pattern = "demo.%s/*", %s }' "$tenant_zone" "$z"
      if [ "${FLEETWRIGHT_APEX_DEMO:-}" = 1 ]; then
        printf ', { pattern = "%s", custom_domain = true }' "$tenant_zone"
      fi
      ;;
    auth) printf '{ pattern = "auth.%s/*", %s }' "$tenant_zone" "$z" ;;
  esac
}

# Writes a copy of a config with routes added to the front of its `routes`
# array, or with a `routes` array of its own when it has none. The committed
# file is never edited, so it stays one a fork deploys as it is.
deploy_add_routes() {
  if grep -q '^routes = \[' "$1"; then
    sed "s|^routes = \[|routes = [ $3,|" "$1" > "$2"
  else
    sed "/^main = /a routes = [ $3 ]" "$1" > "$2"
  fi
}

# THE LEGACY FLEET'S MOVE WAITS FOR ITS SIGN-INS. FLEETWRIGHT_LEGACY_MOVED
# makes the legacy fleet hand out https://<slug>.<domain> (docs/tenancy.md,
# "Moving to fltwrt.com"), and a fleet under the domain signs in through
# FLEETWRIGHT_AUTH_HOST, the one address the providers list: moved without
# it, every GitHub, Cloudflare and browser sign-in from the new address would
# come back to an address no provider knows. So a config that sets the first
# without the second is refused before anything is deployed, as is a date
# that is not one, which the coordinator would read as no move at all.
deploy_moving_check() {
  local moved retires
  moved=$(deploy_var "$1" FLEETWRIGHT_LEGACY_MOVED)
  retires=$(deploy_var "$1" FLEETWRIGHT_LEGACY_RETIRES)
  [ -z "$moved" ] && [ -z "$retires" ] && return 0
  if [ -z "$moved" ]; then
    echo "::error::FLEETWRIGHT_LEGACY_RETIRES is set and FLEETWRIGHT_LEGACY_MOVED is not, so there is no move for it to end. Set both, or neither."
    return 1
  fi
  if [ -z "$(deploy_var "$1" FLEETWRIGHT_AUTH_HOST)" ]; then
    echo "::error::FLEETWRIGHT_LEGACY_MOVED is set and FLEETWRIGHT_AUTH_HOST is not, so every sign-in from the fleet's new address would come back to an address no provider lists. Set FLEETWRIGHT_AUTH_HOST first (docs/tenancy.md, \"Moving to fltwrt.com\")."
    return 1
  fi
  # THE MINTER SIGNS A MOVE ONLY TO AN ADDRESS UNDER THE TENANT ZONE, and is
  # told that zone only while Cloudflare holds it active (deploy_tenant_zone,
  # which runs first and sets tenant_zone). Without it the fleet would hand
  # out an address and no machine or phone could be given a move to it.
  if [ -z "${tenant_zone:-}" ]; then
    echo "::error::FLEETWRIGHT_LEGACY_MOVED is set and ${tenant_domain:-the tenant domain} is not an active zone this deploy can see, so the minter could sign no move to the fleet's new address. Put the zone on Cloudflare and let it go active first (docs/tenancy.md, \"Moving to fltwrt.com\")."
    return 1
  fi
  # READ BY THE WORKER'S OWN READER (tenants.js readSettingDate), in node,
  # so the deploy refuses exactly what the Worker would read as unset: a day
  # the calendar does not have, a time that rolls into the next day, and
  # anything that is not a date. Node, not `date -d`, which is GNU's alone.
  local reader
  reader="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/src/fleet/coordinator/tenants.js"
  for pair in "FLEETWRIGHT_LEGACY_MOVED:$moved" "FLEETWRIGHT_LEGACY_RETIRES:$retires"; do
    local value=${pair#*:}
    [ -z "$value" ] && continue
    if ! node --input-type=module -e 'const { readSettingDate } = await import(process.argv[1]); process.exit(readSettingDate(process.argv[2]) === null ? 1 : 0);' \
      "file://$reader" "$value" 2>/dev/null; then
      echo "::error::${pair%%:*} is \"$value\", which is not a date like 2027-01-04."
      return 1
    fi
  done
  echo "The legacy fleet moved on $moved: the legacy host is an alias for its own address."
  return 0
}
