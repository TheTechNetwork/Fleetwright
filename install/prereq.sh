#!/bin/sh
# A Node this box's root can run: 24 or newer, and root's own.
#
#   curl -fsSL https://<your-fleet>/prereq | sudo /bin/sh
#
# Fetched through a fleet's /prereq, which exports that fleet's address as
# FLEETWRIGHT_COORDINATOR_URL before it pipes this in; every line printed below
# names that address (FLEET, further down).
#
# THE INSTALLER RUNS THIS ITSELF NOW. It used to be a separate line on the
# rule that "changing how this machine gets software is not a thing an
# installer does on your behalf", so install.sh stopped at an old Node and
# printed this command. The owner changed that rule for this case, and the
# reason is the box it failed on: a fresh Debian 13 LXC, where the line
# installed Debian's node 20, refused it as too old, sent the person here, and
# this then asked a question (which user?) a root-only box has no answer to.
# Every box needs this step, and a step every box needs that the installer
# will not take is a second command everybody types. So install.sh runs this
# file, from its own release, when it finds no Node 24 that root may run; this
# line still works on its own, and the two leave a box the same.
#
# WHAT IT INSTALLS, in order:
#
#   1. Nothing, when a node 24 or newer is already root's: on root's PATH, and
#      root's all the way down, so the service user cannot replace what root
#      runs (install.sh's root_may_run asks the same, more thoroughly).
#   2. The distribution's own nodejs, when the version its package manager
#      WOULD install meets the floor — asked first, and nothing installed when
#      it does not. Debian 13's is 20: installing it and then refusing it left
#      a package behind on a box that was told "nothing has been changed".
#      When the manager cannot say, that is not a yes.
#   3. Node's own build, NODE_VERSION, checked against the SHASUMS256.txt
#      nodejs.org publishes beside it, into /usr/local/lib/nodejs and linked
#      from /usr/local/bin. Root's, at a path that does not move between
#      versions, so the units can name /usr/local/bin/node for good. The same
#      Node at the same version the deb carries (install/deb/node.env), checked
#      the same way (tools/build-host-deb.mjs), and moved by Renovate with it.
#
# NOT NVM ANY MORE. nvm put node in the service user's home, which is the one
# place root must not run a program from: that account, or a session escape
# landing as it, could replace it. install.sh refuses to run such a node on
# the heal after an update ("every node 24+ on this box is one fleetwright can
# replace"), so every box this script set up got an update that stopped, and
# one was fixed by hand.
#
# NOT NODESOURCE, still: a third-party APT REPOSITORY AND SIGNING KEY stays
# configured forever and can replace the distribution's own nodejs. One
# directory under /usr/local is removed with `rm -rf`.
#
# NOT THE fleetwright DEB, which brings this same Node: that is a different
# way to install the whole box (docs/packaging.md), and bootstrap.sh refuses to
# run on a box the package owns. This is for the one-liner.
#
# WHAT IT COSTS: nothing patches it but this. Re-run it, or the installer, to
# move to the Node this release names; that is stated rather than discovered.

set -eu

FLOOR=24

# PINNED, AND KEPT PINNED BY RENOVATE: the version install/deb/node.env names,
# so a box from the one-liner and a box from apt run the same Node, and a test
# (test/install-node-floor.test.js) holds the two equal. The comment below is
# what Renovate matches on; see customManagers in renovate.json.
# renovate: datasource=node-version depName=node versioning=node
NODE_VERSION=26.15.1

PREFIX=/usr/local/lib/nodejs
BIN=/usr/local/bin

say()  { printf '\n\033[1m%s\033[0m\n' "$*"; }
ok()   { printf '  ok   %s\n' "$*"; }
warn() { printf '  --   %s\n' "$*"; }
die()  { printf '\n  FAIL %s\n\n' "$*" >&2; exit 1; }

# RUN BY THE INSTALLER, it says what it does under the installer's heading
# and leaves the "Next" line out: the installer is the next thing.
FROM_INSTALLER=0
[ "${FLEETWRIGHT_PREREQ_FROM:-}" = installer ] && FROM_INSTALLER=1

[ "$FROM_INSTALLER" = 1 ] || say "Fleetwright prerequisites"

# WHICH FLEET THIS CAME FROM, so every command printed below is that fleet's.
# This used to print the legacy fleet's address, written into the source: a box
# that fetched /prereq from a second fleet was told to run the FIRST fleet's
# installer, and would have enrolled there. The address arrives the way
# /install's does, from the fleet's own six-line shim. Only ever printed, never
# fetched from here, and held to the characters an origin has, because a person
# copies it into a root shell. Run without one (from a clone), it says so in
# the placeholder instead of guessing a fleet.
FLEET="${FLEETWRIGHT_COORDINATOR_URL:-${AGENT_FLEET_COORDINATOR_URL:-}}"
FLEET="${FLEET%/}"
case "$FLEET" in
  https://*|http://*) case "${FLEET#*://}" in ''|*[!A-Za-z0-9.:-]*) FLEET="" ;; esac ;;
  *) FLEET="" ;;
esac
[ -n "$FLEET" ] || FLEET='https://<your-fleet>'

next() {
  [ "$FROM_INSTALLER" = 1 ] && return 0
  printf '\n  Next:\n      curl -fsSL %s/install | sudo /bin/sh\n\n' "$FLEET"
}

# NO ACCOUNT IS ASKED FOR. This asked which user the fleet would run as,
# because nvm put node in that user's home; on a root-only box the answer was
# "nobody yet", and people tried their email and the fleet's name. Root's own
# Node needs no account, so there is no question left to ask.

major_of() { # major_of NODE → the major version, or nothing
  m="$("$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)"
  case "$m" in ''|*[!0-9]*) return 1 ;; esac
  printf '%s' "$m"
}

# ROOT'S, AND ONLY ROOT'S, all the way: the path as written and where it
# leads, every directory owned by root and writable by nobody else. A sticky
# directory is not on the way to any node worth having, so none is allowed.
root_only() { # root_only PATH
  um="$(stat -c '%u %a' "$1" 2>/dev/null)" || return 1
  [ "${um% *}" = 0 ] || return 1
  [ $((0${um#* } & 18)) = 0 ]
}
root_owns_path() { # root_owns_path FILE
  # A link's own mode means nothing; the directory it sits in is what decides
  # where it points, so for the path as written only the directories count.
  for p in "$1" "$(readlink -f "$1" 2>/dev/null || true)"; do
    [ -n "$p" ] || return 1
    [ -L "$p" ] || root_only "$p" || return 1
    d="$(dirname "$p")"
    while :; do
      root_only "$d" || return 1
      [ "$d" = / ] && break
      d="$(dirname "$d")"
    done
  done
}

# --- 1. already root's --------------------------------------------------------
#
# ALREADY FINE IS THE COMMON CASE, and a no-op rather than a reinstall. This
# gets run by people following instructions who will not check first.
for candidate in "$BIN/node" /usr/bin/node "$(command -v node 2>/dev/null || true)"; do
  [ -n "$candidate" ] && [ -x "$candidate" ] || continue
  major="$(major_of "$candidate")" || continue
  [ "$major" -ge "$FLOOR" ] || continue
  root_owns_path "$candidate" || continue
  ok "node $("$candidate" -v) at $candidate is root's and new enough — nothing to do"
  next
  exit 0
done

[ "$(id -u)" = 0 ] || die "run this with sudo — it installs a Node only root can change:
       curl -fsSL $FLEET/prereq | sudo /bin/sh"
[ "$(uname -s)" = Linux ] || die "this installs Node on Linux. On a Mac, install the package from https://nodejs.org,
       which puts a node at /usr/local/bin/node that only root can change (docs/deployment.md, On a Mac)."

# --- 2. the distribution's, when it is new enough ------------------------------
#
# ASKED, NOT TRIED. The version the package manager would install, read before
# it installs anything; empty when it cannot say, which is treated as no.
# STDIN IS THIS SCRIPT when it arrives through `curl | sh`, so nothing it runs
# is given it: a package manager that read a line would eat the rest.
REFRESHED=0
refresh() {
  [ "$REFRESHED" = 0 ] || return 0
  REFRESHED=1
  if   command -v apt-get >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get update -qq </dev/null >/dev/null 2>&1 || true
  elif command -v pacman  >/dev/null 2>&1; then pacman -Sy --noconfirm </dev/null >/dev/null 2>&1 || true
  fi
}
distro_candidate() { # → the version the distribution would install as nodejs, or nothing
  refresh
  v=""
  if   command -v apt-cache >/dev/null 2>&1; then v="$(apt-cache policy nodejs 2>/dev/null | sed -n 's/^ *Candidate: *//p' | head -1)"
  elif command -v dnf       >/dev/null 2>&1; then v="$(dnf -q repoquery --latest-limit=1 --qf '%{version}\n' nodejs 2>/dev/null | tail -1)"
  elif command -v pacman    >/dev/null 2>&1; then v="$(pacman -Si nodejs 2>/dev/null | sed -n 's/^Version *: *//p' | head -1)"
  elif command -v apk       >/dev/null 2>&1; then v="$(apk policy nodejs 2>/dev/null | sed -n 's/^  *\([0-9][^:]*\):$/\1/p' | head -1)"
  fi
  case "$v" in *:*) v="${v#*:}" ;; esac   # a Debian epoch
  case "$v" in [0-9]*) printf '%s' "$v" ;; esac
}
pkg_add() { # pkg_add PACKAGE...
  if   command -v apt-get >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$@" </dev/null >/dev/null 2>&1
  elif command -v dnf     >/dev/null 2>&1; then dnf install -y -q "$@" </dev/null >/dev/null 2>&1
  elif command -v pacman  >/dev/null 2>&1; then pacman -S --noconfirm --quiet "$@" </dev/null >/dev/null 2>&1
  elif command -v zypper  >/dev/null 2>&1; then zypper -nq install "$@" </dev/null >/dev/null 2>&1
  elif command -v apk     >/dev/null 2>&1; then apk add --quiet "$@" </dev/null >/dev/null 2>&1
  else return 1
  fi
}

candidate="$(distro_candidate)"
cmajor="${candidate%%[!0-9]*}"
if [ -n "$cmajor" ] && [ "$cmajor" -ge "$FLOOR" ]; then
  say "Installing node $candidate from the distribution"
  if pkg_add nodejs && [ -x /usr/bin/node ] && major="$(major_of /usr/bin/node)" && [ "$major" -ge "$FLOOR" ]; then
    ok "node $(/usr/bin/node -v) at /usr/bin/node, which the distribution keeps patched"
    next
    exit 0
  fi
  warn "the distribution's nodejs $candidate did not install; using Node's own build instead"
elif [ -n "$candidate" ]; then
  ok "the distribution's nodejs is $candidate, older than $FLOOR, so it is left alone"
else
  ok "the distribution offers no nodejs it can name a version for, so none is installed from it"
fi

# --- 3. Node's own build ------------------------------------------------------
case "$(uname -m)" in
  x86_64|amd64)  ARCH=x64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) die "Node publishes no build of $NODE_VERSION this installs for $(uname -m). Nothing was changed.
       Install Node $FLOOR or newer for this machine, then run the install line again:
           curl -fsSL $FLEET/install | sudo /bin/sh" ;;
esac
# nodejs.org's Linux builds are for glibc. A musl system (Alpine) gets its Node
# from its own packages, which step 2 already asked about.
if ls /lib/ld-musl-* >/dev/null 2>&1; then
  die "this is a musl system, and Node's own builds are for glibc. Nothing was changed.
       Install Node $FLOOR or newer from the distribution (apk add nodejs, on a release that has it),
       then run the install line again:
           curl -fsSL $FLEET/install | sudo /bin/sh"
fi
for tool in curl tar gzip sha256sum; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is needed to fetch and check Node, and is not installed. Nothing was changed."
done

NAME="node-v$NODE_VERSION-linux-$ARCH"
# A NODE AT /usr/local/bin THAT THIS DID NOT PUT THERE is somebody's, and an
# old one (a new one was taken in step 1). Replacing it is not this script's
# call; ours is a link into $PREFIX, which a re-run moves to the new version.
for b in node npm npx; do
  if [ -e "$BIN/$b" ] || [ -L "$BIN/$b" ]; then
    case "$(readlink "$BIN/$b" 2>/dev/null || true)" in
      "$PREFIX"/*|../lib/nodejs/*) ;;
      *) [ "$b" = node ] && die "$BIN/node is already there ($("$BIN/node" -v 2>/dev/null || echo "not a working node")), and this did not put it there,
       so it is not replaced. A node there that is $FLOOR or newer and root's alone is used as it is. Nothing was changed.
       Remove it, or put Node $FLOOR or newer there yourself, then run the install line again:
           curl -fsSL $FLEET/install | sudo /bin/sh" ;;
    esac
  fi
done

say "Installing Node $NODE_VERSION"
printf '  Node'"'"'s own build for %s, checked against nodejs.org'"'"'s SHASUMS256.txt,\n' "$ARCH"
printf '  into %s, linked from %s. Root'"'"'s alone.\n' "$PREFIX/$NAME" "$BIN/node"
printf '  Undo it with: rm -rf %s %s/node %s/npm %s/npx\n' "$PREFIX" "$BIN" "$BIN" "$BIN"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/fleetwright-node.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
DIST="https://nodejs.org/dist/v$NODE_VERSION"
curl -q -fsSL --proto '=https' --tlsv1.2 "$DIST/SHASUMS256.txt" -o "$WORK/SHASUMS256.txt" \
  || die "could not fetch $DIST/SHASUMS256.txt. Nothing was changed. Check this box can reach nodejs.org, then run this again."
WANT="$(awk -v f="$NAME.tar.gz" '$2 == f { print $1; exit }' "$WORK/SHASUMS256.txt")"
case "$WANT" in
  *[!0-9a-f]*|'') die "nodejs.org's SHASUMS256.txt does not list $NAME.tar.gz. Nothing was changed." ;;
esac
[ "${#WANT}" = 64 ] || die "nodejs.org's SHASUMS256.txt lists no sha256 for $NAME.tar.gz. Nothing was changed."
curl -q -fsSL --proto '=https' --tlsv1.2 "$DIST/$NAME.tar.gz" -o "$WORK/$NAME.tar.gz" \
  || die "could not download $DIST/$NAME.tar.gz. Nothing was changed."
# CHECKED BEFORE IT IS UNPACKED, as bootstrap.sh checks a release.
GOT="$(sha256sum "$WORK/$NAME.tar.gz" | cut -d' ' -f1)"
[ "$GOT" = "$WANT" ] || die "$NAME.tar.gz does not match nodejs.org's SHASUMS256.txt: expected $WANT, got $GOT. Nothing was changed.
       A download cut short does this. Run this again; if it repeats, do not use this download."
ok "$NAME.tar.gz, sha256 ok"

# UNPACKED BESIDE WHERE IT GOES, root's and nobody else's, and run before
# anything points at it.
mkdir -p "$PREFIX" "$BIN"
chown 0:0 "$PREFIX"
chmod 755 "$PREFIX"
STAGE="$PREFIX/.$NAME.new"
rm -rf "$STAGE"
mkdir "$STAGE"
tar -xzf "$WORK/$NAME.tar.gz" -C "$STAGE" --strip-components=1 --no-same-owner
chown -R 0:0 "$STAGE"
chmod -R go-w "$STAGE"

# NODE 25 AND LATER LINK libatomic, which a stock Debian 13 does not install
# (the deb names it in Depends for the same reason). Asked of the node itself,
# and the library added from the distribution only when it is the one missing.
if ! "$STAGE/bin/node" -v >/dev/null 2>&1; then
  if ldd "$STAGE/bin/node" 2>/dev/null | grep -q 'libatomic.so.1 => not found'; then
    pkg_add libatomic1 || pkg_add libatomic || pkg_add gcc-libs || true
  fi
  "$STAGE/bin/node" -v >/dev/null 2>&1 || {
    missing="$(ldd "$STAGE/bin/node" 2>/dev/null | sed -n 's/^[[:space:]]*\([^ ]*\) => not found.*/\1/p' | tr '\n' ' ')"
    rm -rf "$STAGE"
    die "Node $NODE_VERSION does not start on this box${missing:+ (missing: $missing)}. Nothing was linked.
       Install what it needs from the distribution, then run this again."
  }
fi

rm -rf "${PREFIX:?}/$NAME"
mv "$STAGE" "$PREFIX/$NAME"
# A LINK SWAPPED, NOT REMOVED AND REMADE: a box whose service is running has
# a node at this path at every moment.
for b in node npm npx; do
  [ -e "$PREFIX/$NAME/bin/$b" ] || continue
  case "$(readlink "$BIN/$b" 2>/dev/null || echo absent)" in
    absent|"$PREFIX"/*|../lib/nodejs/*) ;;
    *) [ -e "$BIN/$b" ] && { warn "$BIN/$b is not ours, so it is left as it is"; continue; } ;;
  esac
  ln -sfn "../lib/nodejs/$NAME/bin/$b" "$BIN/.$b.fleetwright-new"
  mv -fT "$BIN/.$b.fleetwright-new" "$BIN/$b"
done
# THE ONE BEFORE, once nothing points at it.
for old in "$PREFIX"/node-v*-linux-*; do
  [ -d "$old" ] && [ "$old" != "$PREFIX/$NAME" ] && rm -rf "$old"
done

major="$(major_of "$BIN/node")" || die "$BIN/node does not run after installing it."
[ "$major" -ge "$FLOOR" ] || die "installed node $major, which is still older than $FLOOR."
root_owns_path "$BIN/node" || die "$BIN/node is not root's alone after installing it — a directory on the way to it is writable by another account."
ok "node $("$BIN/node" -v) at $BIN/node, root's"
[ "$FROM_INSTALLER" = 1 ] || printf '\n  The installer finds it on its own; the units name %s/node.\n' "$BIN"
next
