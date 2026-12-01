#!/bin/sh
# Runs before claude, inside the container, every start.
#
# The per-session /root/.claude volume is empty on first run, so anything the
# image ships for it has to be copied in here rather than baked at that path —
# a volume mount shadows whatever the image had there.
set -e

mkdir -p /root/.claude
# Where a session's own tools go, on its workspace volume (see the Containerfile).
mkdir -p /work/.tools/bin

# settings.json: only if the session has not got its own. An operator who edits
# it inside a session keeps their edit across every later resume, because the
# volume survives stop.
if [ ! -f /root/.claude/settings.json ] && [ -f /etc/fleetwright-session/settings.json ]; then
  cp /etc/fleetwright-session/settings.json /root/.claude/settings.json
fi
# THE SKILLS THIS IMAGE CARRIES, into the session's own ~/.claude/skills, on
# every start: the image's copy replaces the one a resumed session holds, so
# a session on a newer image reads the newer skill. Only the image's own, by
# name; a skill a session added itself is left alone.
if [ -d /etc/fleetwright-session/skills ]; then
  mkdir -p /root/.claude/skills
  for skill in /etc/fleetwright-session/skills/*/; do
    [ -d "$skill" ] || continue
    name=$(basename "$skill")
    rm -rf "/root/.claude/skills/$name"
    cp -r "$skill" "/root/.claude/skills/$name"
  done
fi
# REVERSE API ENGINEER'S HOME, on the browser image: its runs, recordings and
# settings, kept in the session's volume beside the session's own credentials,
# so a capture outlives one container and a stop does not throw it away. Not
# /work: a recording holds the cookies and tokens of the site it was made on,
# and /work is the repository a session commits from. Its settings, written
# once and the session's to change after: the Playwright browser, because the
# CLI's own default drives a desktop Chrome this container does not have.
if command -v reverse-api-engineer >/dev/null 2>&1; then
  mkdir -p /root/.claude/reverse-api
  chmod 700 /root/.claude/reverse-api
  [ -e /root/.reverse-api ] || ln -s /root/.claude/reverse-api /root/.reverse-api
  if [ ! -f /root/.claude/reverse-api/config.json ]; then
    printf '%s\n' '{' '  "agent_provider": "auto"' '}' > /root/.claude/reverse-api/config.json
  fi
fi

# The seeded account identity, merged into the container's state file on EVERY
# start — /root/.claude.json is part of the ephemeral container filesystem and
# is rebuilt from the image each time, so a one-off merge would survive exactly
# one run. The newer CLI decides logged-in-ness from the PAIR of
# .credentials.json and the oauthAccount block here; seeding one without the
# other produced sessions that answered "not logged in" while holding a
# perfectly valid token.
if [ -f /root/.claude/.oauth-account.json ]; then
  node <<'MERGE'
const fs = require('fs');
try {
  const state = JSON.parse(fs.readFileSync('/root/.claude.json', 'utf8'));
  state.oauthAccount = JSON.parse(fs.readFileSync('/root/.claude/.oauth-account.json', 'utf8'));
  state.hasCompletedOnboarding = true;
  fs.writeFileSync('/root/.claude.json', JSON.stringify(state, null, 2) + '\n');
} catch (e) {
  // A malformed fragment must not stop the session from starting at all —
  // without the merge it is exactly as logged-out as it would have been.
  console.error('could not merge the seeded account identity: ' + e.message);
}
MERGE
fi

# A CLAUDE LOGIN FROM THE PERSON'S VAULT, when nothing was linked on the box:
# a `claude setup-token` they kept once, seeded here as a file rather than put
# on the podman command line (see seedVaultToken in src/core/podman.js). Only
# when there is no .credentials.json, which is a link on the box and wins. The
# CLI ranks an API key above this token, so none is left to outrank it.
if [ ! -f /root/.claude/.credentials.json ] && [ -f /root/.claude/.claude-token ]; then
  CLAUDE_CODE_OAUTH_TOKEN="$(cat /root/.claude/.claude-token)"
  export CLAUDE_CODE_OAUTH_TOKEN
  unset ANTHROPIC_API_KEY
fi

# The other credentials — GitHub, Cloudflare, whatever else was connected.
#
# THEY ARE NO LONGER HERE. This used to seed /root/.claude/.secrets.env into the
# volume and `set -a` it into the environment, which was already the careful
# version: not `-e` flags on the podman command line, because that line is the
# tmux pane's process and readable from `ps` by anyone on the box.
#
# It still meant every process in this container held GH_TOKEN for the life of
# the session — in /proc, inherited by every child, present in anything that
# dumps an environment — and, worse in practice, held whatever was current when
# the session STARTED. Rotating a token reached the next session and could not
# reach into a running one, so "my token expired" was fixed by stopping work.
#
# Now the session asks, over the same per-session socket the SessionStart hook
# uses, and gets what is current at the moment it asks. See
# docs/credential-broker.md.
#
# git needs no shim: it has a credential helper protocol, and this is a helper.
# `--global` rather than a repository setting, because the session clones
# repositories this script has never heard of.
if command -v git-credential-fleet >/dev/null 2>&1; then
  git config --global --replace-all credential.https://github.com.helper fleet
  git config --global --replace-all credential.https://gist.github.com.helper fleet
  # Scoped to github.com rather than set as a bare `credential.helper`. A global
  # helper is consulted for EVERY host a session ever clones from, which would
  # hand our helper the hostname of anything the session was told to fetch. It
  # refuses those on its own, and not being asked is better than refusing.
fi

# A file left over from before the broker. Removed rather than ignored: a
# resumed session's volume still holds one, and a stale token that nothing
# refreshes is worse than no token — it fails in a way that looks like the
# broker is broken.
rm -f /root/.claude/.secrets.env

# The hooks, registered the same way install.sh does it on a host, but pointed
# at the unix socket. Merged with node rather than rewritten, so a session that
# adds its own hooks keeps them across resumes.
#
# SessionStart reports the conversation uuid, as it always has. The rest say
# what the session is DOING — working, waiting on a person, back at its prompt,
# gone — so the host stops guessing that off the pane (src/core/activity.js).
# The event name and, for Notification, the matcher are passed as arguments:
# they are this registration's words, and the hook should not have to parse
# them back out of a payload whose field names belong to the CLI's release
# cycle. A five-second timeout on each, so a socket that has gone away can
# never hold a turn open.
#
# WHERE THE SOCKET IS: the launcher says, in AGENT_SESSION_HOOK_SOCKET. A hub
# from before the per-session directory says nothing and mounts the socket
# itself at /run/hub.sock, and that is where to look then.
HUB_SOCK="${AGENT_SESSION_HOOK_SOCKET:-/run/hub/hub.sock}"
[ -S "$HUB_SOCK" ] || HUB_SOCK=/run/hub.sock
if [ -S "$HUB_SOCK" ]; then
  node <<'NODE'
const fs = require('fs');
const file = '/root/.claude/settings.json';
const cmd = 'fleetwright-session-hook';
let settings = {};
try { settings = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first run */ }
settings.hooks ||= {};
// [event, matcher, argument words]
const wanted = [
  ['SessionStart', null, ''],
  ['UserPromptSubmit', null, 'UserPromptSubmit'],
  ['PostToolUse', null, 'PostToolUse'],
  ['PermissionRequest', null, 'PermissionRequest'],
  ['Notification', 'permission_prompt', 'Notification permission_prompt'],
  ['Notification', 'agent_needs_input', 'Notification agent_needs_input'],
  ['Notification', 'idle_prompt', 'Notification idle_prompt'],
  ['Stop', null, 'Stop'],
  ['StopFailure', null, 'StopFailure'],
  ['SessionEnd', null, 'SessionEnd'],
];
let changed = false;
// A session whose ~/.claude outlived an image from before the rename has
// every hook registered as `agent-session-hook …`. Rewritten in place rather
// than added beside, or each event would be reported twice.
for (const groups of Object.values(settings.hooks)) {
  for (const entry of Array.isArray(groups) ? groups : []) {
    for (const h of Array.isArray(entry?.hooks) ? entry.hooks : []) {
      if (typeof h?.command === 'string' && /^agent-session-hook(\s|$)/.test(h.command)) {
        h.command = h.command.replace(/^agent-session-hook/, cmd);
        changed = true;
      }
    }
  }
}
for (const [event, matcher, words] of wanted) {
  const command = words ? `${cmd} ${words}` : cmd;
  settings.hooks[event] ||= [];
  const present = settings.hooks[event].some((entry) =>
    (matcher ? entry?.matcher === matcher : !entry?.matcher)
    && Array.isArray(entry?.hooks) && entry.hooks.some((h) => h?.command === command));
  if (present) continue;
  settings.hooks[event].push({
    ...(matcher ? { matcher } : {}),
    hooks: [{ type: 'command', command, ...(words ? { timeout: 5 } : {}) }],
  });
  changed = true;
}
if (changed) fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
NODE
fi

# CAN THIS BROWSER KEEP ITS OWN SANDBOX? Asked here, on the box, because here
# is the only place the answer is true.
#
# Chromium's sandbox needs a user namespace. Whether a container can make one
# depends on the runtime, its seccomp profile, and the kernel's
# unprivileged_userns_clone — so it is a property of the machine the session is
# running on, and it is not knowable when the image is built.
#
# CI measures it too, and CI measures DOCKER while a session runs under rootless
# podman. That answer is about a different container: it is worth having, and it
# is not this one. The probe below is the one that decides what the session gets.
#
# AS ROOT IT CANNOT, WHATEVER THE BOX. Chromium refuses to start as root with
# its sandbox on ("Running as root without --no-sandbox is not supported",
# seen in CI on this image), and a session is root. So the namespace question
# below is asked only of a session that is not, and a root one is told the
# truth: the browser runs without its sandbox, as confined as the session is.
#
# WHERE THE FLAG HAS TO GO. Debian's /usr/bin/chromium is a wrapper, and the
# first thing it does is `CHROMIUM_FLAGS=""`; it then sources every file in
# /etc/chromium.d and passes what they add. So the variable this used to
# export alone never reached Chromium, from any tool, and the flag is written
# where the wrapper reads it. The export stays for anything that reads the
# variable itself. --no-sandbox is set ONLY when the sandbox cannot be
# entered: a browser that keeps its own confinement should keep it, and the
# flag is not a default somebody once pasted.
if command -v chromium >/dev/null 2>&1; then
  # NOT ANSWERABLE IS NOT THE SAME AS NO. Without `unshare` this cannot tell,
  # and it degrades the browser rather than guessing it will be fine — but it
  # says which of the two happened, because "no user namespace" and "no way to
  # ask" send somebody to different places.
  if [ "$(id -u 2>/dev/null)" = 0 ]; then
    unsandboxed="this session runs as root, and chromium will not start as root with its sandbox, so it runs with --no-sandbox"
  elif ! command -v unshare >/dev/null 2>&1; then
    unsandboxed="no unshare here, so chromium's sandbox cannot be checked — running with --no-sandbox"
  elif unshare --user --map-root-user true >/dev/null 2>&1; then
    unsandboxed=""
  else
    unsandboxed="chromium has no user namespace here, so it runs with --no-sandbox"
  fi
  if [ -z "$unsandboxed" ]; then
    echo "sandbox: chromium keeps its own sandbox (user namespaces available)" >&2
    rm -f /etc/chromium.d/zz-fleetwright-sandbox
  else
    # SAID OUT LOUD, to the session's log, because it is a real reduction and
    # the person reading a transcript later should not have to guess.
    echo "sandbox: $unsandboxed" >&2
    echo "sandbox: a page it renders is as confined as this session is, and no more" >&2
    export CHROMIUM_FLAGS="${CHROMIUM_FLAGS:+$CHROMIUM_FLAGS }--no-sandbox"
    if [ -d /etc/chromium.d ]; then
      echo 'export CHROMIUM_FLAGS="$CHROMIUM_FLAGS --no-sandbox"' > /etc/chromium.d/zz-fleetwright-sandbox \
        || echo "sandbox: could not write /etc/chromium.d, so chromium started by name will not get --no-sandbox" >&2
    fi
  fi
fi

# exec so claude is PID 1's direct child and signals reach it — and so the
# container's lifetime IS the session's lifetime, which is what lets a dead
# container end the tmux session and reconcile see "ended".
exec "$@"
