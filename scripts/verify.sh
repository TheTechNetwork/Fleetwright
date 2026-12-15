#!/usr/bin/env bash
# Everything that must pass, with an exit code that means it.
#
# This exists because I twice committed past a failing typecheck by writing
#   npx tsc | head -3; echo "clean"
# where the echo runs whatever tsc said, and once more by writing
#   ... | head -3 && echo "FAILING" || echo "clean"
# where head exits 0 on empty input, so it reported failure on success.
#
# A verification step that cannot fail is not a verification step, and one
# whose result depends on getting shell precedence right is barely better.
set -uo pipefail
fail=0

# THE NODE FLOOR, FIRST, because everything below assumes it.
#
# This script grew a dependency on a runtime feature and said nothing about it:
# check-coverage.mjs imports globSync from node:fs, which does not exist before
# Node 22, so on an older one the coverage line printed a bare
#
#   SyntaxError: The requested module 'node:fs' does not provide an export
#   named 'globSync'
#
# and this script then reported "SOMETHING FAILED — do not commit" for a tree
# that was completely fine. The message named neither the floor nor the file,
# which makes it a bug hunt rather than a sentence.
#
# THE NUMBER COMES FROM package.json, not from a literal here. That is the whole
# point of install-node-floor.test.js, which exists because this floor was
# written down in four places and three of them drifted. A fifth copy in the
# script that checks everything else would be the same joke told again.
node_floor=$(node -p "require('./package.json').engines.node.match(/\d+/)[0]" 2>/dev/null || echo '')
node_major=$(node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo '')
if [ -n "$node_floor" ] && [ -n "$node_major" ] && [ "$node_major" -lt "$node_floor" ]; then
  printf 'node       ... FAILED\n'
  printf '  This is Node %s. package.json says >=%s, and the checks below need it —\n' "$node_major" "$node_floor"
  printf '  scripts/check-coverage.mjs imports globSync from node:fs, which is 22+.\n'
  printf '  Nothing was run: a green tick from an unsupported runtime is worth less\n'
  printf '  than no tick at all.\n'
  printf '\nSOMETHING FAILED — do not commit\n'
  exit 1
fi

# VERIFY_SKIP_TESTS=1 runs everything EXCEPT the suite.
#
# For CI, and it is the reason CI can run this file rather than a copy of it.
# The suite is the one part of this script whose answer depends on which Node
# is running it, so it belongs in a version matrix; nothing else here does —
# `bash -n`, an esbuild bundle and a JSON comparison do not change between
# Node 24 and Node 26, and running them twice bought two identical answers.
#
# Skipping is ANNOUNCED rather than silent. A verification script that can
# quietly do less than it says is the same failure this file's header is about.
# ONE RUN OF THE SUITE, NOT TWO, when coverage runs as well: coverage runs
# every test file `npm test` does (scripts/check-coverage.mjs, testFiles), under
# the same build, and its exit says whether the suite passed and names what
# failed. Running both meant every local verify ran the whole suite twice: on
# 4 November that was 59 seconds for the suite and 66 for coverage, of a 127
# second gate, and each grows with every test added, which is why this got
# slower and slower. CI is unchanged: its suite runs in the Node matrix with
# coverage skipped, and coverage runs in `checks` with the suite skipped.
cov_out=''
cov_ok=''
if [ -z "${VERIFY_SKIP_TESTS:-}" ] && [ -z "${VERIFY_SKIP_COVERAGE:-}" ]; then
  if cov_out=$(node scripts/check-coverage.mjs 2>&1); then cov_ok=1; else cov_ok=0; fi
fi

printf 'tests      ... '
if [ -n "${VERIFY_SKIP_TESTS:-}" ]; then
  printf 'skipped (VERIFY_SKIP_TESTS)\n'
elif [ -n "$cov_ok" ]; then
  if printf '%s' "$cov_out" | grep -q 'the suite did not pass'; then
    # THE FAILING TESTS BY NAME, and when the run failed without one, what
    # check-coverage said ended it. This printed only the names, so a runner
    # that was killed, or died after its last test, came out as `FAILED` over
    # an empty line, and was rerun until it was green.
    named=$(printf '%s' "$cov_out" | grep -E '^(not ok|✖|and the (test runner|run) was then )' | head -11)
    # All of what it said, and not its first lines: the line that says which
    # process it was is the last one, after however much the runner wrote.
    [ -n "$named" ] || named=$(printf '%s\n' "$cov_out" | sed -n '/the suite did not pass/,$p' | tail -n +2 | head -40)
    printf 'FAILED\n%s\n' "$named"; fail=1
  else
    printf '%s (one run, under coverage)\n' "$(printf '%s' "$cov_out" | sed -n 's/^suite: //p' | head -1)"
  fi
elif out=$(npm test --silent 2>&1); then
  # BOTH REPORTER FORMATS, and the second one is why this line was blank.
  #
  # `# pass 1182` is TAP; `ℹ pass 1182` is the spec reporter, which is what
  # node emits now. The grep named only TAP, so it matched nothing and this
  # printed an empty summary after a suite of 1183 tests — the exit code was
  # still right, so nothing was WRONG, and that is the point: a line that
  # reports nothing looks exactly like a line reporting good news.
  printf '%s\n' "$(printf '%s' "$out" | grep -E '^(#|ℹ) (pass|fail)' | tr '\n' ' ')"
else
  # And the same on the failing side, where it matters more: with the spec
  # reporter there is no `not ok`, so a failed suite printed "FAILED" and then
  # nothing at all — no test name, no assertion, nothing to act on.
  printf 'FAILED\n%s\n' "$(printf '%s' "$out" | grep -E '^(not ok|✖)' | head -10)"; fail=1
fi

# COVERAGE, and it runs even when VERIFY_SKIP_TESTS does not.
#
# Its own flag on purpose. VERIFY_SKIP_TESTS exists because the suite's answer
# depends on which Node is running it and therefore belongs in CI's version
# matrix; coverage's answer does not — it is a property of the code — so it runs
# once, here, in the `checks` job that skips the suite. One place, one
# implementation, and CI keeps running this file rather than a copy of it.
#
# It runs the suite itself, and locally that run is the `tests` line's too
# (above), so the suite runs once. It is worth its time against the class of
# bug that is the whole reason the comments in this file exist: code that
# shipped because nothing ever executed it.
#
# It fails on a DROP, never on a low number. See scripts/check-coverage.mjs.
printf 'coverage   ... '
if [ -n "${VERIFY_SKIP_COVERAGE:-}" ]; then
  printf 'skipped (VERIFY_SKIP_COVERAGE)\n'
elif [ "$cov_ok" = 1 ]; then
  printf '%s\n' "$(printf '%s' "$cov_out" | tail -1)"
elif [ "$cov_ok" = 0 ]; then
  # A failing suite was said on the `tests` line; a drop is said here.
  if printf '%s' "$cov_out" | grep -q 'the suite did not pass'; then
    printf 'not judged: the suite did not pass (above)\n'
  else
    printf 'FAILED\n%s\n' "$cov_out"
  fi
  fail=1
elif out=$(node scripts/check-coverage.mjs 2>&1); then
  printf '%s\n' "$(printf '%s' "$out" | tail -1)"
else
  printf 'FAILED\n%s\n' "$out"; fail=1
fi

printf 'typecheck  ... '
if out=$(npx tsc -p . --noEmit 2>&1) && [ -z "$out" ]; then
  printf 'clean\n'
else
  printf 'FAILED\n%s\n' "$(printf '%s' "$out" | head -10)"; fail=1
fi

# `--external:cloudflare:*` for the same reason as node: those modules exist in
# the Workers runtime and nowhere else. Wrangler resolves them; esbuild here is
# checking that everything ELSE resolves, and treating a runtime built-in as a
# missing dependency would make this check fail on correct code.
#
# `--conditions=workerd,worker,browser` because those are the export
# conditions wrangler resolves with, and without them esbuild's neutral
# platform picks a package's "default" export, which is a different file. It
# was the same file until @sentry/server-utils 11.26 pointed "default" at a
# Node build importing node:diagnostics_channel, node:net and four more: the
# wrangler deploy was clean, while this bundle, the container's and the
# runtime-imports test all named modules nodejs_als does not provide, and the
# container's coordinator did not start. The same flags in
# worker/Containerfile, scripts/check-worker-filter.mjs and the two tests that
# bundle the Worker, so all of them describe the graph the deploy ships.
printf 'worker     ... '
if out=$(cd worker && ./node_modules/.bin/esbuild src/worker.js --bundle --format=esm --platform=neutral --conditions=workerd,worker,browser --outfile=/dev/null --external:node:* --external:cloudflare:* 2>&1); then
  printf 'bundles\n'
else
  printf 'FAILED\n%s\n' "$out"; fail=1
fi

# The demo Worker, bundled SEPARATELY and with no `--external` at all — because
# the point of it having its own script is that it needs nothing the platform
# has to provide. If `demo-worker.js` ever grows an import that drags the
# coordinator in, this is where it stops being true out loud.
printf 'demo       ... '
if out=$(cd worker && ./node_modules/.bin/esbuild src/demo-worker.js --bundle --format=esm --platform=neutral --outfile=/dev/null 2>&1); then
  printf 'bundles\n'
else
  printf 'FAILED\n%s\n' "$out"; fail=1
fi

# The minting Worker, bundled SEPARATELY for the demo's reason and a stronger
# one: it holds the GitHub App key, so what it imports is the whole of what
# could ever touch that key. No `--external` at all, like the demo: it needs
# nothing from Node or from the platform, and an import that did would be
# something new standing next to the key.
printf 'minter     ... '
if out=$(cd worker && ./node_modules/.bin/esbuild src/minter.js --bundle --format=esm --platform=neutral --outfile=/dev/null 2>&1); then
  printf 'bundles\n'
else
  printf 'FAILED\n%s\n' "$out"; fail=1
fi

# The relays' Worker, bundled separately for the minter's reason: it holds
# our APNs key, our Firebase service account and the App's client secret, so
# what it imports is the whole of what could touch them. No `--external`.
printf 'relay      ... '
if out=$(cd worker && ./node_modules/.bin/esbuild src/relay.js --bundle --format=esm --platform=neutral --outfile=/dev/null 2>&1); then
  printf 'bundles\n'
else
  printf 'FAILED\n%s\n' "$out"; fail=1
fi

# The apt Worker too. It is deployed by apt-repo.yml, which cannot run on a
# pull request (it holds the signing key), so this is the only place before
# main that its bundle is resolved at all.
printf 'apt        ... '
if out=$(cd worker && ./node_modules/.bin/esbuild ../apt/src/index.js --bundle --format=esm --platform=neutral --outfile=/dev/null --external:cloudflare:* 2>&1); then
  printf 'bundles\n'
else
  printf 'FAILED\n%s\n' "$out"; fail=1
fi

# PUSH-APN-RELAY, in push-relay/ while it lives in this repository: a Worker
# of its own with its own package.json, lockfile and tests, kept apart so that
# moving it to its own repository later is a copy (push-relay/README.md). Its
# `check` is its whole gate: the typecheck, the contract is valid OpenAPI, the
# fixtures validate (its own, and the requests this repository's coordinator
# records under test/fixtures/push-apn-relay/v1, against the relay's own
# validator as well as the contract), and its tests, one of them in workerd. Its own dependencies, so they have to be
# installed: `npm ci --prefix push-relay`, which CI does.
printf 'push-relay ... '
if [ ! -d push-relay/node_modules ]; then
  printf 'FAILED\n  push-relay/node_modules is missing. Run: npm ci --ignore-scripts --prefix push-relay\n'; fail=1
elif out=$(cd push-relay && npm run -s check 2>&1); then
  printf '%s tests pass; contract and fixtures valid\n' "$(printf '%s' "$out" | grep -oE '^(ℹ|#) pass [0-9]+' | tail -1 | grep -oE '[0-9]+$')"
else
  printf 'FAILED\n%s\n' "$(printf '%s' "$out" | tail -30)"; fail=1
fi

# The contract, and the copy of it the Worker ships. openapi.json is the source
# and test/openapi.test.js executes it against BOTH coordinators — but the
# Worker inlines its own copy, and a copy of a contract is a thing that drifts.
# It did: a verb reached openapi.json and the protocol and not the bundle, so
# the two coordinators would have disagreed about what they accept.
printf 'contract   ... '
if out=$(node scripts/sync-openapi.mjs --check 2>&1); then
  printf 'in sync
'
else
  printf 'FAILED
%s
' "$out"; fail=1
fi

# THE DEPLOY FILTER, against the bundle it claims to describe.
#
# worker.yml names the directories whose changes redeploy the Worker, and that
# list has been wrong twice — src/core when the protocol module started
# importing it, and src/mcp, which was never named at all and cost a deploy:
# 0d3f8af changed src/mcp/authorize-page.js and otherwise only docs/ and test/,
# so the workflow never ran and production kept the old code.
#
# A missed deploy is the quietest failure here. Nothing is red, no job is
# visibly skipped, and the coordinator serves last week's code while main says
# otherwise. esbuild already knows the graph; this asks it.
printf 'deploy     ... '
if out=$(node scripts/check-worker-filter.mjs 2>&1); then
  printf '%s\n' "$out"
else
  printf 'FAILED\n%s\n' "$out"; fail=1
fi

# THE CHECKS THAT WOULD HAVE CAUGHT WHAT SHIPPED BROKEN.
#
# Three bugs reached main and every one was invisible to everything that ran:
# an expression in `permissions:` (invalid workflow, no line number, failed only
# after merge), a stray quote in a `run:` block (killed a live macOS runner
# after it had already enrolled), and a function called in the Worker and
# defined nowhere (a ReferenceError in the production coordinator, on a route no
# test reaches).
#
# None of them needed cleverness to catch. They needed something to look.
printf 'workflows  ... '
# The runner repository's workflows are not here: they live in
# TheTechNetwork/Fleetwright-Runners-Template, whose own check.yml runs THIS
# checker over them, from this repository, rather than a copy of it.
if out=$( { node scripts/check-workflows.mjs; } 2>&1); then
  printf '%s\n' "$(printf '%s' "$out" | tr '\n' ' ')"
else
  printf 'FAILED\n%s\n' "$out"; fail=1
fi

# TS2304 ONLY — "Cannot find name". worker/src, tools/ and sandbox/ carry
# pre-existing type complaints that are noise rather than defects, and demanding
# all of them be fixed before any of them can be checked is how a check never
# gets added. An identifier that does not exist is different: always a bug,
# always a runtime throw, invisible until the line runs.
printf 'names      ... '
if out=$(npx tsc --noEmit -p tsconfig.names.json 2>&1 | grep 'TS2304' || true); then
  if [ -n "$out" ]; then
    printf 'FAILED\n%s\n' "$out"; fail=1
  else
    printf 'all defined\n'
  fi
fi

printf 'installer  ... '
# scripts/container-smoke.sh rides along: it is bash that CI runs against a
# built image, and a syntax error in it is a red Worker check four minutes in.
# So do install/fleetwright-vm-join, which a machine runs at its first boot
# with nobody there, and scripts/lasting-smoke.mjs, which runs that first boot
# in CI (the `lasting` job in worker.yml) and nowhere before it.
if bash -n install/install.sh 2>/dev/null && sh -n install/bootstrap.sh 2>/dev/null && bash -n scripts/container-smoke.sh 2>/dev/null \
   && bash -n install/fleetwright-vm-join 2>/dev/null && node --check scripts/lasting-smoke.mjs 2>/dev/null; then
  printf 'parses\n'
else
  printf 'FAILED\n'; fail=1
fi

# The scripts that run INSIDE a session's container. They are not covered by the
# installer check above and have no test that executes them, so a syntax error
# would first be seen by somebody whose session could not start.
# tool-shim.sh is a template: @TOOL@ substitutes into a filename, which parses
# on its own, so it is checked as written.
# THE CONTAINERFILE, WHICH `sandbox ... parses` DID NOT COVER. That line meant
# the two shell scripts beside it; nothing looked at the file that actually
# builds the image, so three bare `//` from a converted comment block reached
# main and failed four minutes into a build matrix.
printf 'container  ... '
if node scripts/check-containerfile.mjs sandbox/Containerfile sandbox/egress/Containerfile worker/Containerfile >/dev/null 2>&1; then
  printf 'parses\n'
else
  printf 'FAILED\n'; node scripts/check-containerfile.mjs sandbox/Containerfile sandbox/egress/Containerfile worker/Containerfile 2>&1 | sed 's/^/  /'; fail=1
fi

printf 'sandbox    ... '
if sh -n sandbox/entrypoint.sh 2>/dev/null && sh -n sandbox/tool-shim.sh 2>/dev/null; then
  printf 'parses\n'
else
  printf 'FAILED\n'; fail=1
fi

# THE ONE CHECK THAT USED TO BE CI-ONLY, and it cost a round trip every time.
#
# A commit message is the last thing written and the first thing CI rejects: an
# 83-character subject failed a pull request whose code had been green for an
# hour, and the fix was a rebase. Everything else in this file exists so that
# does not happen; there was no reason for this to be the exception.
#
# THE SAME RANGE CI USES — this branch against main — rather than the last
# commit, because a rebase can leave an old subject behind two commits down and
# `HEAD~1..HEAD` would never look at it.
#
# Skipped rather than failed when there is nothing to compare against: a
# detached head, a shallow clone, or somebody sitting on main has no range, and
# a check that fails for want of a question is a check people learn to skip.
# AND WHETHER THE HOOK IS ON, because this check cannot catch the message it is
# usually run against. verify.sh is run BEFORE committing, so the range below is
# the messages already written and never the one about to be — it has missed two
# bad subjects for that reason, and both reached CI.
#
# The hook is the only place the message exists and the commit has not happened
# yet. Said once, not failed on: hooks are opt-in per clone by design, and a
# gate that refuses to run because somebody has not configured their checkout is
# a gate people route around.
if [ "$(git config core.hooksPath 2>/dev/null)" != ".githooks" ] && [ -x .githooks/commit-msg ]; then
  printf 'hooks      ... off — `git config core.hooksPath .githooks` checks messages before they are written\n'
fi

printf 'commits    ... '
if ! command -v git >/dev/null 2>&1 || ! git rev-parse --git-dir >/dev/null 2>&1; then
  printf 'skipped (not a git checkout)\n'
elif [ -n "${VERIFY_SKIP_COMMITS:-}" ]; then
  printf 'skipped (VERIFY_SKIP_COMMITS)\n'
else
  base="$(git merge-base origin/main HEAD 2>/dev/null || git merge-base main HEAD 2>/dev/null || true)"
  if [ -z "$base" ] || [ "$base" = "$(git rev-parse HEAD 2>/dev/null)" ]; then
    printf 'skipped (nothing on this branch yet)\n'
  elif out=$(npx --no-install commitlint --from "$base" --to HEAD 2>&1); then
    printf '%s ok\n' "$(git rev-list --count "$base"..HEAD)"
  else
    printf 'FAILED\n'
    printf '%s\n' "$out" | sed 's/^/  /'
    fail=1
  fi
fi

[ "$fail" = 0 ] && printf '\nALL GREEN\n' || printf '\nSOMETHING FAILED — do not commit\n'
exit "$fail"
