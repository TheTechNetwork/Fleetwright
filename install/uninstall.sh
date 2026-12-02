#!/usr/bin/env bash
# Take this box back out of a fleet.
#
#   sudo /usr/local/lib/fleetwright-sidecar/current/install/uninstall.sh          services, config, identity
#   sudo /usr/local/lib/fleetwright-sidecar/current/install/uninstall.sh --purge  the above plus the code
#   sudo /usr/local/lib/fleetwright-sidecar/current/install/uninstall.sh --yes    do not ask
#
# ROOT'S COPY, NOT THE ONE UNDER /opt/fleetwright/current. That tree is the
# service user's — /update unpacks into it as them — so running its copy with
# sudo runs whatever they left there, as root. The copy above is the sidecar's
# store: root-owned, filled only from a release root verified (install.sh,
# refresh_sidecar_store), and it knows the box exactly as well. On an apt box
# `sudo apt purge fleetwright` runs it for you.
#
# (On a checkout install the script lives under /opt/fleetwright-src/install/ and
# --purge removes that checkout instead. The checkout is the service user's
# too; running its uninstaller as root trusts them exactly as far as running
# its installer did.)
#
# WHY THIS EXISTS, beyond tidiness.
#
# A cloned VM is the case that needs it. Cloning a box that has been installed
# copies /var/lib/fleetwright-sidecar/host-key.json, and that file IS this machine's
# identity in the fleet — "whoever can read it can be this machine, and nothing
# else can". Two boxes with the same key are one host as far as the coordinator
# is concerned, and they will take turns holding the socket, each disconnecting
# the other, for ever.
#
# So the identity is removed by default here, not left behind as a convenience.
#
# WHAT IT DELIBERATELY DOES NOT TOUCH:
#
#   ~/fleetwright-runs   the workspaces sessions ran in. That is work, not config.
#   tmux sessions  running sessions are left alone; stopping the services does
#                  not kill them, which is the whole point of KillMode=process.
#   node, tmux,    installed as dependencies, but something else on the box may
#   podman, claude want them now.
# ON A MAC, ROOT'S PATH AND HOME BEFORE ANY COMMAND. A Mac keeps no
# root-owned copy of the release, so this runs as root out of `current`, and
# sudo there keeps the caller's PATH (Homebrew's first, a directory the box's
# account may own) and HOME. So, asked of an absolute uname: Apple's four
# directories and nothing after them, and root's HOME — what install.sh and
# bootstrap.sh do. Linux is left as it was. FLEETWRIGHT_UNINSTALL_PLATFORM is
# the tests' way to this branch on Linux; it only ever narrows what runs.
if [ "${FLEETWRIGHT_UNINSTALL_PLATFORM:-}" = darwin ] \
   || { [ -x /usr/bin/uname ] && [ "$(/usr/bin/uname -s 2>/dev/null)" = Darwin ]; }; then
  PATH=/usr/bin:/bin:/usr/sbin:/sbin
  HOME=/var/root
  export PATH HOME
fi
set -euo pipefail

PURGE=0
ASSUME_YES=0
while [ $# -gt 0 ]; do
  case "$1" in
    --purge) PURGE=1 ;;
    --yes|-y) ASSUME_YES=1 ;;
    -h|--help)
      printf 'usage: uninstall.sh [--purge] [--yes]\n\n'
      printf '  --purge  also remove the code: every release under /opt/fleetwright, or the checkout\n'
      printf '  --yes    do not ask for confirmation\n\n'
      printf 'Leaves ~/fleetwright-runs, running tmux sessions, and node/tmux/podman/claude alone.\n'
      exit 0 ;;
    *) printf 'unknown argument: %s\n' "$1" >&2; exit 2 ;;
  esac
  shift
done

say()  { printf '\n\033[1m%s\033[0m\n' "$*"; }
ok()   { printf '  ok   %s\n' "$*"; }
warn() { printf '  warn %s\n' "$*"; }
die()  { printf '\n  FAIL %s\n\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "run this with sudo — it removes files in /etc, /var/lib and /usr/local/bin"

PLATFORM=linux
case "$(uname -s 2>/dev/null || echo unknown)" in
  Darwin) PLATFORM=macos ;;
  Linux) PLATFORM=linux ;;
esac

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# WHAT --purge REMOVES depends on which shape this box is, and "the directory
# this script is in" was the wrong answer for one of them. On a packaged box
# this script lives at /opt/fleetwright/current/install/, so $DIR is the
# `current` symlink — and `rm -rf` on a symlink removes the link, leaving every
# release under /opt/fleetwright exactly where it was. A purge that removed a
# pointer and called the code gone.
#
# A release tree is told apart the way install.sh tells it: lib/fleetwright.mjs
# exists in a release and not in a checkout. The base is the one install.sh
# uses, so the two agree without either reading the other.
FLEET_BASE="${FLEETWRIGHT_BASE:-/opt/fleetwright}"
PACKAGED=0
if [ -f "$DIR/lib/fleetwright.mjs" ]; then PACKAGED=1; fi
if [ "$PACKAGED" = 1 ]; then PURGE_DIR="$FLEET_BASE"; else PURGE_DIR="$DIR"; fi
# WHO THE BOX RUNS AS — READ FROM THE HUB'S UNIT, as install.sh's unit_user
# reads it, and only then guessed from who is typing. Whoever runs this is
# usually an administrator, and the box may run as a standard account named
# when it was installed (FLEETWRIGHT_USER, or Add a machine's "Account on the
# machine"). Taken from SUDO_USER, the hook was looked for in the
# administrator's settings.json, which never had it, and stayed in the
# account's, pointing at a command this is about to remove. So the unit's User=, or the plist's
# UserName, before anybody's name; an explicit FLEETWRIGHT_USER still wins,
# as it does in the installer. Read here, before the services section below
# removes the unit it is read from.
#
# THE OLD NAME TOO: a box can be uninstalled without ever having been moved
# off agent-hub (SERVICES, below). A name that no longer exists is no answer.
unit_user() {
  local u got
  for u in /etc/systemd/system/fleetwright.service /etc/systemd/system/agent-hub.service; do
    [ -f "$u" ] || continue
    got="$(sed -n 's/^User=[[:space:]]*//p' "$u" | head -1)"
    [ -n "$got" ] && id "$got" >/dev/null 2>&1 && { printf '%s' "$got"; return 0; }
  done
  if [ "$PLATFORM" = macos ] && [ -x /usr/libexec/PlistBuddy ]; then
    for u in /Library/LaunchDaemons/network.thetech.fleetwright.plist /Library/LaunchDaemons/network.thetech.agent-hub.plist; do
      [ -f "$u" ] || continue
      got="$(/usr/libexec/PlistBuddy -c 'Print :UserName' "$u" 2>/dev/null || true)"
      [ -n "$got" ] && id "$got" >/dev/null 2>&1 && { printf '%s' "$got"; return 0; }
    done
  fi
  return 1
}
RUN_USER="${FLEETWRIGHT_USER:-$(unit_user || printf '%s' "${SUDO_USER:-root}")}"
# The sidecar's own account, which install.sh makes with its home at its state
# directory. That home is how this script tells an account it made from one
# somebody else did, so that only the former is removed.
SIDECAR_USER="${FLEETWRIGHT_SIDECAR_USER:-fleetwright-sidecar}"
# Where install.sh keeps the sidecar's root-owned copy of the release. Code, but
# not the release tree's: it goes whenever the sidecar's unit does, --purge or
# not, because a store with no unit is root-owned code nothing runs.
SIDECAR_BASE="${FLEETWRIGHT_SIDECAR_BASE:-/usr/local/lib/fleetwright-sidecar}"
# The old names too: a box can be uninstalled without ever having been migrated
# off agent-hub, and a service left running under its old name is still a host
# in somebody's fleet. src/fleet/legacy-names.js has the whole list.
SERVICES=(fleetwright fleetwright-sidecar fleetwright-coordinator agent-hub agent-fleet-sidecar agent-fleet-coordinator)

# --- what is actually here, before anything is removed ----------------------
# Shown first, because "uninstall" on a box that turns out to be a different
# box than you thought is not a recoverable mistake. The fingerprint is the
# part worth reading: it is what the coordinator knows this machine as.
say "About to remove"
printf '  host     %s\n' "$(hostname 2>/dev/null || echo unknown)"
if [ -f /var/lib/fleetwright-sidecar/host-key.json ] || [ -f /var/lib/agent-fleet/host-key.json ]; then
  # As whichever account can read the key: the sidecar's since #270, the
  # session user's on a box installed before it. AS THE SIDECAR, ONLY ROOT'S
  # COPY: $DIR is `current` on a packaged box, which the session user can
  # rewrite, and what runs as the sidecar's account can read the key.
  FP=""
  if [ -f "$SIDECAR_BASE/current/bin/fleetwright-sidecar" ]; then
    FP="$(sudo -u "$SIDECAR_USER" "$SIDECAR_BASE/current/bin/fleetwright-sidecar" identity 2>/dev/null | awk '/fingerprint/ {print $2}' || true)"
  fi
  [ -n "$FP" ] || FP="$(sudo -u "$RUN_USER" "$DIR/bin/fleetwright-sidecar" identity 2>/dev/null | awk '/fingerprint/ {print $2}' || true)"
  printf '  identity %s\n' "${FP:-present, could not read fingerprint}"
  printf '           THIS IS THE FLEET IDENTITY. Removing it means this box\n'
  printf '           gets a new one and must be enrolled again — and if this\n'
  printf '           machine is a CLONE, the original still holds the same key.\n'
else
  printf '  identity none\n'
fi
for f in /etc/fleetwright.env /etc/fleetwright-sidecar.env /etc/fleetwright-coordinator.env \
         /etc/agent-hub.env /etc/agent-fleet-sidecar.env /etc/agent-fleet-coordinator.env; do
  [ -f "$f" ] && [ ! -L "$f" ] && printf '  config   %s\n' "$f"
done
[ "$PURGE" = 1 ] && printf '  code     %s (--purge)\n' "$PURGE_DIR"
printf '\n  Left alone: ~%s/fleetwright-runs, running tmux sessions, node/tmux/podman/claude.\n' "$RUN_USER"

if [ "$ASSUME_YES" != 1 ]; then
  printf '\n  Type the hostname to confirm: '
  read -r ANSWER || ANSWER=''
  [ "$ANSWER" = "$(hostname 2>/dev/null)" ] || die "that is not this host's name — nothing was changed"
fi

# --- services ---------------------------------------------------------------
say "Stopping services"
for s in "${SERVICES[@]}"; do
  if [ "$PLATFORM" = macos ]; then
    launchctl bootout "system/network.thetech.$s" >/dev/null 2>&1 \
      && ok "$s stopped" || true
    rm -f "/Library/LaunchDaemons/network.thetech.$s.plist" && ok "removed the $s daemon" || true
  else
    systemctl disable --now "$s" >/dev/null 2>&1 && ok "$s stopped and disabled" || true
    rm -f "/etc/systemd/system/$s.service"
  fi
done
# The commit-confirm watchdog is a timer, not one of the SERVICES above — on a
# Mac a LaunchDaemon on a clock. Left behind, it would keep firing against a
# box that no longer has a release layout to revert to. And on a Mac the log
# rotation the installer wrote, which names logs that are going too.
if [ "$PLATFORM" = macos ]; then
  launchctl bootout system/network.thetech.fleetwright-confirm >/dev/null 2>&1 \
    && ok "commit-confirm watchdog stopped" || true
  rm -f /Library/LaunchDaemons/network.thetech.fleetwright-confirm.plist /etc/newsyslog.d/fleetwright.conf \
        /Library/Fleetwright/fleetwright-confirm
fi
if [ "$PLATFORM" = linux ]; then
  systemctl disable --now fleetwright-confirm.timer >/dev/null 2>&1 && ok "commit-confirm watchdog stopped and disabled" || true
  systemctl disable --now agent-fleet-confirm.timer >/dev/null 2>&1 || true
  rm -f /etc/systemd/system/fleetwright-confirm.timer /etc/systemd/system/fleetwright-confirm.service \
        /etc/systemd/system/agent-fleet-confirm.timer /etc/systemd/system/agent-fleet-confirm.service
  # The two oneshots the system-updates grant names. Its sudoers rule goes
  # below; the units it permitted starting stayed, and a purged package left
  # them in /etc/systemd/system naming an apt run nobody had asked for.
  rm -f /etc/systemd/system/fleetwright-upgrade.service /etc/systemd/system/fleetwright-apt-update.service \
        /etc/systemd/system/agent-hub-upgrade.service /etc/systemd/system/agent-hub-apt-update.service \
        /etc/systemd/system/fleetwright-package-upgrade.service /etc/systemd/system/fleetwright-apt-channel@.service \
        /etc/systemd/system/fleetwright-upgrade-held.service \
        /usr/local/sbin/fleetwright-apt-channel /usr/local/sbin/fleetwright-upgrade-held
fi
[ "$PLATFORM" = linux ] && { systemctl daemon-reload >/dev/null 2>&1 || true; }
ok "service definitions removed"

# --- the identity, and everything that names it -----------------------------
say "Removing identity and state"
# The key first and by name, so that a failure anywhere after this cannot leave
# a box holding an identity it is no longer configured to use.
for key in /var/lib/fleetwright-sidecar/host-key.json /var/lib/agent-fleet/host-key.json; do
  if [ -f "$key" ] && [ ! -L "$key" ]; then
    rm -f "$key"
    ok "host key removed — this box is no longer any machine in any fleet"
  fi
done
for d in /var/lib/fleetwright-sidecar /var/lib/fleetwright /var/lib/fleetwright-coordinator \
         /var/lib/agent-fleet /var/lib/agent-hub /var/lib/agent-fleet-coordinator; do
  # A symlink left by the rename goes as a link; its target is in this list too.
  if [ -L "$d" ]; then rm -f "$d"; ok "$d"; continue; fi
  [ -d "$d" ] && { rm -rf "${d:?}"; ok "$d"; }
done
rm -rf /run/fleetwright-sidecar 2>/dev/null || true

# The sidecar's account, if the installer made it: a system account whose home
# is the state directory just removed. One with any other home was somebody's
# and stays.
if [ "$PLATFORM" = linux ] && id "$SIDECAR_USER" >/dev/null 2>&1; then
  home="$(getent passwd "$SIDECAR_USER" 2>/dev/null | cut -d: -f6 || true)"
  if [ "$home" = /var/lib/fleetwright-sidecar ]; then
    if userdel "$SIDECAR_USER" >/dev/null 2>&1 || deluser "$SIDECAR_USER" >/dev/null 2>&1; then
      ok "removed the $SIDECAR_USER account"
    else
      warn "could not remove the $SIDECAR_USER account — userdel $SIDECAR_USER"
    fi
  else
    ok "left the $SIDECAR_USER account alone — its home is $home, so the installer did not make it"
  fi
fi

say "Removing configuration"
for f in /etc/fleetwright.env /etc/fleetwright-sidecar.env /etc/fleetwright-coordinator.env \
         /etc/agent-hub.env /etc/agent-fleet-sidecar.env /etc/agent-fleet-coordinator.env; do
  [ -L "$f" ] && { rm -f "$f"; ok "$f"; continue; }
  [ -f "$f" ] && { rm -f "$f"; ok "$f"; }
done
for f in /etc/sudoers.d/agent-hub-upgrade /etc/sudoers.d/agent-hub-reboot /etc/sudoers.d/agent-hub-migrate /etc/sudoers.d/agent-hub-reclaim; do
  [ -f "$f" ] && { rm -f "$f"; ok "$f"; }
done
for f in /etc/sudoers.d/fleetwright-upgrade /etc/sudoers.d/fleetwright-reboot /etc/sudoers.d/fleetwright-migrate /etc/sudoers.d/fleetwright-reclaim; do
  [ -f "$f" ] && { rm -f "$f"; ok "$f"; }
done
# THE ROOT HELPER GOES WITH ITS RULE. It is the one thing the installer puts
# outside the tree on purpose — root-owned, in /usr/local/sbin, so the service
# user cannot rewrite what it is allowed to run as root — which is exactly why
# purging the tree never reached it. Left behind, a box that is out of the
# fleet still carries a root-capable script named by a rule that is gone.
if [ -f /usr/local/sbin/fleetwright-migrate ]; then
  rm -f /usr/local/sbin/fleetwright-migrate
  ok "/usr/local/sbin/fleetwright-migrate"
fi
# And root's record of this box: the address the helper reads, and the two
# answers that decide which sudoers rules root writes. Left behind, a
# reinstall that is not told otherwise keeps them, from a box that no longer
# exists — its address, and its yes to rules the reinstall then writes on its
# first --repair — rather than learning the new box's.
# /Library/Fleetwright on a Mac, where the installer keeps them (ROOT_ETC).
for d in /usr/local/etc/fleetwright /Library/Fleetwright; do
  for f in release-manifest system-upgrade system-reboot; do
    if [ -f "$d/$f" ]; then
      rm -f "$d/$f"
      ok "$d/$f"
    fi
  done
  rmdir "$d" 2>/dev/null || true
done
if [ -f /usr/local/sbin/fleetwright-confirm ]; then
  rm -f /usr/local/sbin/fleetwright-confirm
  ok "/usr/local/sbin/fleetwright-confirm"
fi
if [ -f /usr/local/sbin/fleetwright-reclaim ]; then
  rm -f /usr/local/sbin/fleetwright-reclaim
  ok "/usr/local/sbin/fleetwright-reclaim"
fi
if [ -f /usr/local/sbin/fleetwright-vm-join ]; then
  rm -f /usr/local/sbin/fleetwright-vm-join
  ok "/usr/local/sbin/fleetwright-vm-join"
fi
# The sidecar's store, for the same reason: root-owned and outside the tree on
# purpose, so purging the tree never reached it.
if [ -d "$SIDECAR_BASE" ] && [ ! -L "$SIDECAR_BASE" ]; then
  rm -rf "${SIDECAR_BASE:?}"
  ok "$SIDECAR_BASE"
fi

say "Removing the CLIs"
for c in fleetwright fleetwright-sidecar fleetwright-coordinator fw agent-hub agent-fleet-sidecar agent-fleet-coordinator; do
  [ -L "/usr/local/bin/$c" ] || [ -f "/usr/local/bin/$c" ] && { rm -f "/usr/local/bin/$c"; ok "/usr/local/bin/$c"; }
done

# --- the SessionStart hook --------------------------------------------------
# Left behind, this points Claude Code at a command that no longer exists, and
# every new session starts by failing to run it.
say "Removing the Claude Code hook"
USER_HOME="$(eval printf '%s' "~$RUN_USER" 2>/dev/null || printf '%s' "/home/$RUN_USER")"
SETTINGS="$USER_HOME/.claude/settings.json"
# AS $RUN_USER: the file is in their home, and root's read of it, and root's
# write of the temp file beside it, follow whatever symlink they left there —
# a settings.json.tmp-fleetwright-uninstall pointing at /etc/shadow was root
# writing JSON over it. As them, it reaches only what they could reach anyway.
as_run_user() { # as_run_user CMD [ARG...]
  if [ "$RUN_USER" = root ] || [ "$(id -un)" = "$RUN_USER" ]; then "$@"
  elif command -v sudo >/dev/null; then sudo -u "$RUN_USER" -H -- "$@"
  elif command -v runuser >/dev/null; then runuser -u "$RUN_USER" -- "$@"
  else return 1; fi
}
# THE NODE THAT EDITS IT, run as them. On Linux, PATH's. On a Mac PATH is
# Apple's alone (the top of this file), so Homebrew's is asked for by its path;
# it runs as the account, never as root.
NODE_FOR_SETTINGS="$(command -v node 2>/dev/null || true)"
if [ "$PLATFORM" = macos ]; then
  NODE_FOR_SETTINGS=""
  for c in /opt/homebrew/bin/node /usr/local/bin/node; do [ -x "$c" ] && { NODE_FOR_SETTINGS="$c"; break; }; done
fi
if [ -f "$SETTINGS" ] && [ -z "$NODE_FOR_SETTINGS" ] && [ "$PLATFORM" = macos ]; then
  warn "$SETTINGS is here, but no node was found at /opt/homebrew/bin or /usr/local/bin to edit it with"
  warn "  remove the fleetwright SessionStart hook from it by hand (the entry naming fleetwright under \"hooks\")"
elif [ -f "$SETTINGS" ] && [ -n "$NODE_FOR_SETTINGS" ]; then
  as_run_user "$NODE_FOR_SETTINGS" -e '
    const fs = require("fs");
    const f = process.argv[1];
    let s;
    try { s = JSON.parse(fs.readFileSync(f, "utf8")); } catch { process.exit(0); }
    const before = JSON.stringify(s.hooks ?? {});
    for (const event of Object.keys(s.hooks ?? {})) {
      s.hooks[event] = (s.hooks[event] ?? []).filter((entry) =>
        !JSON.stringify(entry).includes("fleetwright"));
      if (!s.hooks[event].length) delete s.hooks[event];
    }
    if (JSON.stringify(s.hooks ?? {}) === before) process.exit(0);
    // Written through a temp file and renamed, because a half-written
    // settings.json is a Claude Code that will not start at all.
    const tmp = f + ".tmp-fleetwright-uninstall";
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n");
    fs.renameSync(tmp, f);
    console.log("  ok   removed the SessionStart hook from " + f);
  ' "$SETTINGS" || warn "could not edit $SETTINGS — remove the fleetwright SessionStart hook by hand"
else
  ok "no settings.json to edit"
fi

if [ "$PURGE" = 1 ]; then
  say "Removing the code"
  # cd out first: removing the directory this script is being read from works on
  # Linux but leaves the shell somewhere that no longer exists. bash has the
  # script open, so the file going away under it does not stop it finishing.
  cd /
  # THE PATH, NEVER WHAT A LINK AT IT POINTS TO. rm -rf removes a symlink
  # operand itself, which is the behaviour wanted here — said, and refused for
  # the one value that is never a fleetwright tree.
  if [ "$(cd "$PURGE_DIR" 2>/dev/null && pwd -P)" = / ]; then
    warn "$PURGE_DIR is the filesystem root — not removing it"
  elif [ -L "$PURGE_DIR" ]; then
    PURGE_TARGET="$(readlink "$PURGE_DIR" 2>/dev/null || echo 'elsewhere')"
    rm -f "$PURGE_DIR"
    ok "$PURGE_DIR (a link — what it pointed at, $PURGE_TARGET, was left)"
  else
    rm -rf "${PURGE_DIR:?}"
    ok "$PURGE_DIR"
  fi
fi

say "Removed."
printf '  This box is out of the fleet. If it was enrolled, the coordinator still\n'
printf '  lists it — remove it there too:\n\n'
printf '      curl -sX DELETE -H "Authorization: Bearer $TOKEN" \\\n'
printf '           https://YOUR-COORDINATOR/api/hosts/%s\n\n' "$(hostname 2>/dev/null || echo HOSTID)"
# AN IF, NOT `[ ] &&`: as the last line, a false test is the script's exit
# status, and every --purge that removed everything exited 1.
if [ "$PURGE" != 1 ]; then
  printf '  The code at %s was kept. Re-run install.sh to set this box up again.\n\n' "$PURGE_DIR"
fi
