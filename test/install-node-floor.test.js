// The Node floor, in the two places that disagree about it.
//
// package.json says what this code needs. install/install.sh is what stops
// somebody running it on a box that cannot. They drifted: the manifest said
// `>=24` and docs/deployment.md said 24, while the installer checked for 18 and
// recommended nodesource's 22 line — so `install.sh --check` printed
// **"ok node v20.19.2"** and exited 0 on a machine that cannot run this.
//
// A floor nobody enforces is a hope. This one was a hope that printed the word
// "ok", which is worse: it is the same shape as the beta finding where a
// `--check` passed on a script that could not get past its own fourth line.
//
// They live in different files and only one of them is read when the
// requirement changes, which is exactly the kind of pair this repository pins.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (/** @type {string} */ p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

/** The major from `">=24"`, `"^24.11.0"`, `">=24 <27"`. */
function floorOf(range) {
  const m = /(\d+)/.exec(String(range || ''));
  assert.ok(m, `cannot read a major version out of ${JSON.stringify(range)}`);
  return Number(m[1]);
}

test('the installer refuses exactly what the manifest refuses', () => {
  const wanted = floorOf(JSON.parse(read('package.json')).engines?.node);
  const sh = read('install/install.sh');

  // The floor is a variable now, named once, because it appears in the gate,
  // two messages and a nodesource URL — four copies is four chances to drift.
  const floor = /^NODE_FLOOR=(\d+)$/m.exec(sh);
  assert.ok(floor, 'the installer no longer names a node floor');
  assert.equal(
    Number(floor[1]),
    wanted,
    `install.sh admits node ${floor[1]} while package.json needs ${wanted} — a box that installs cleanly and cannot run`,
  );
  // And the gate uses it rather than a literal beside it.
  assert.match(sh, /\[ "\$NODE_MAJOR" -ge "\$NODE_FLOOR" \]/);
  // As does the choice of the service's node, which read 18 and so settled on
  // a distribution's older one beside the new node from the prerequisite step.
  assert.match(sh, /\[ "\$candidate_major" -ge "\$NODE_FLOOR" \]/);
  assert.equal(/-ge 1[0-9]\b/.test(sh.replace(/^\s*#.*$/gm, '')), false, 'a node major compared against a literal');
});

test('the message it prints names the same version it enforces', () => {
  // The number in the sentence and the number in the comparison were different
  // for months. Somebody reading "this needs 18 or newer" and installing 18
  // would have been refused by a check that said 24 — or, as it actually
  // happened, admitted by a check that said 18 while the code needed 24.
  const wanted = floorOf(JSON.parse(read('package.json')).engines?.node);
  const sh = read('install/install.sh');

  assert.match(sh, /this needs \$NODE_FLOOR or newer/, 'the refusal no longer says which version it wants');

  // And the nodesource line it hands somebody has to install a version that
  // passes. Recommending setup_22.x under a floor of 24 sends them round the
  // loop a second time.
  //
  // EVERY occurrence, not the first. A stale version left anywhere in this file
  // is a stale recommendation, and the first match is whichever line happens to
  // sort earliest — including a comment.
  // THE WAY OUT IS THE PREREQUISITE STEP, not a nodesource command pasted into
  // a refusal. The installer names a supported command; prereq.sh is what knows
  // about apt repositories, and it is separate precisely so that adding one is
  // a line somebody typed.
  assert.match(sh, /\/prereq \| sudo \/bin\/sh/);
  // COMMENTS ARE WHERE THE HISTORY LIVES, and one of them records that this
  // script used to recommend nodesource's 22 line. Asserting over raw text
  // would fire on the sentence explaining why it no longer does.
  assert.equal(/nodesource/.test(sh.replace(/^\s*#.*$/gm, '')), false,
    'install.sh is back to naming a third-party repository');

  // From the variable, like everything else — the could-not-install path used
  // to carry its own literal, which is the fourth copy that made this drift.
  assert.match(sh, /Install Node \$NODE_FLOOR or newer/, 'the could-not-install path names its own version');
});

test('the documents agree with the installer', () => {
  // docs/deployment.md is what somebody reads before running any of this, and
  // it was the one place that was already right — which is how the drift
  // survived: the document and the manifest agreed, and the only file that
  // could actually stop anybody was the one nobody re-read.
  const wanted = floorOf(JSON.parse(read('package.json')).engines?.node);
  const deployment = read('docs/deployment.md');
  assert.ok(
    new RegExp(`[Nn]ode[^.\n]*${wanted}`).test(deployment),
    `docs/deployment.md does not say node ${wanted}`,
  );
});

test('too old is refused, and the refusal says nothing was changed', () => {
  // NOT HEALED, deliberately. Piping a third-party installer into root bash to
  // add an apt repository and a signing key is a different act from
  // `apt-get install nodejs`, and not one this script makes on somebody's
  // behalf — which is the whole reason the ordering below matters instead.
  const sh = readFileSync(new URL('../install/install.sh', import.meta.url), 'utf8');
  const gate = sh.slice(sh.indexOf('REFUSED, AND NOT HEALED'));
  assert.match(gate, /Nothing has been changed on this box/);
  assert.match(gate, /FLEETWRIGHT_NODE_BIN/, 'no way out for somebody who already has a new node');
  // And nothing pipes nodesource into a shell.
  assert.equal(/nodesource[^\n]*\|\s*bash/.test(sh.replace(/^\s*#.*$/gm, '')), false,
    'the installer pipes a third-party script into root bash');
});

test('nothing is destroyed before the install is known to be possible', async () => {
  // A BOX WAS STRANDED BY THIS. The previous-install block ran first, so
  // deb13-staging was taken apart — services stopped, identity deleted, config
  // removed — and then refused at the node version. Out of the fleet, with no
  // way back except by hand.
  //
  // docs/packaging.md already states the rule, about the packaged path:
  // "Nothing is removed until the new fleetwright has been SEEN to start.
  // Removing first would leave a box with neither." Only that path had been
  // taught it.
  const sh = readFileSync(new URL('../install/install.sh', import.meta.url), 'utf8');
  const prerequisites = sh.indexOf('# --- 1. prerequisites');
  const nodeGate = sh.indexOf('|| die "node $NODE_MAJOR');
  const clean = sh.indexOf("uninstall.sh\" --yes");

  assert.ok(prerequisites > 0 && nodeGate > 0 && clean > 0, 'a landmark moved');
  assert.ok(nodeGate < clean, 'the node check runs after the clean — a box can be uninstalled and then refused');
  assert.ok(prerequisites < clean, 'the prerequisites run after the clean');
});

test('the prerequisite step installs a Node root owns, the deb\'s version, and nothing else', () => {
  // Its whole justification is being narrow: it installs Node, now from the
  // installer as well as on its own line. A prereq script that also installed
  // podman, or wrote config, would be the installer again in another file.
  const sh = read('install/prereq.sh');
  const wanted = floorOf(JSON.parse(read('package.json')).engines?.node);
  assert.match(sh, new RegExp(`^FLOOR=${wanted}$`, 'm'), 'prereq.sh wants a different node than package.json');

  // THE SAME NODE THE DEB CARRIES. A box from the one-liner and a box from apt
  // run one version, and Renovate moves both; checked against the same file
  // nodejs.org publishes beside it.
  const deb = /^NODE_VERSION=(\S+)$/m.exec(read('install/deb/node.env'));
  const mine = /^NODE_VERSION=(\S+)$/m.exec(sh);
  assert.ok(deb && mine, 'a NODE_VERSION is gone');
  assert.equal(mine[1], deb[1], 'prereq.sh installs a different Node from the one the deb ships');
  assert.ok(floorOf(mine[1]) >= wanted, `prereq.sh installs Node ${mine[1]}, under the floor of ${wanted}`);
  assert.match(sh, /SHASUMS256\.txt/);

  // ROOT'S, NOT THE SERVICE USER'S. nvm put node in their home, which the heal
  // after an update refuses to run as root: every box set up that way got an
  // update that stopped.
  const body = sh.replace(/^\s*#.*$/gm, '');
  assert.equal(/nvm/.test(body), false, 'prereq.sh is back to nvm, in the service user\'s home');
  assert.equal(/nodesource/i.test(body), false, 'prereq.sh is back to adding an apt repository');
  for (const other of ['podman', 'tmux', 'systemctl', 'useradd', '/etc/']) {
    assert.equal(body.includes(other), false, `prereq.sh is doing installer work: ${other}`);
  }
  // ALREADY FINE IS A NO-OP, and it says how to undo what it does.
  assert.match(sh, /is root's and new enough — nothing to do/);
  assert.match(sh, /Undo it with: rm -rf/);
});

test('Renovate moves the prerequisite step\'s Node with the deb\'s', () => {
  // A version in a shell script is invisible to every manager Renovate has, so
  // it is annotated in place and matched by a custom manager. The failure mode
  // is silent: the regex stops matching and the pin quietly stops moving.
  const config = JSON.parse(read('renovate.json'));
  const manager = (config.customManagers || []).find((m) =>
    (m.managerFilePatterns || []).some((f) => f.includes('prereq')),
  );
  assert.ok(manager, 'renovate.json has no custom manager for install/prereq.sh');
  assert.ok(manager.managerFilePatterns.some((f) => f.includes('node')), 'the deb\'s node.env and prereq.sh are moved apart');

  const sh = read('install/prereq.sh');
  const matched = new RegExp(manager.matchStrings[0]).exec(sh);
  assert.ok(matched, 'the custom manager matches nothing in install/prereq.sh');
  assert.equal(matched.groups.depName, 'node');
  assert.equal(matched.groups.datasource, 'node-version');
  assert.match(matched.groups.currentValue, /^\d+\.\d+\.\d+$/, 'the pin is not an exact release');
  // And it is the version the script fetches.
  assert.match(sh, /nodejs\.org\/dist\/v\$NODE_VERSION/);
  // nvm is not pinned for nothing.
  assert.equal(JSON.stringify(config).includes('NVM_RELEASE'), false, 'renovate.json still maintains an nvm pin nothing reads');
});

test('the installer picks a node that WORKS, not the first one it finds', () => {
  // REPORTED FROM A REAL INSTALL. find_node returned on its first hit, which is
  // `command -v node`. On a box that has never had node, that misses and it
  // falls through to the nvm and fnm search — which is why it worked on a clean
  // host. On a box with the DISTRIBUTION's node installed, /usr/bin/node wins,
  // and Debian ships 20: the installer refused a machine where prereq.sh had
  // put 24 in the run user's home minutes earlier, and named the wrong node in
  // the error.
  //
  // "Found something" is not the same question as "found the thing that works",
  // and the two only diverge on boxes that are not fresh — which is every box
  // after the first install.
  const sh = readFileSync(new URL('../install/install.sh', import.meta.url), 'utf8');

  // Candidates are ENUMERATED rather than returned one at a time.
  assert.match(sh, /^node_candidates\(\) \{/m, 'there is no candidate list to choose from');
  assert.equal(/command -v node 2>\/dev\/null && return 0/.test(sh), false,
    'find_node returns on its first hit again');

  const fn = /find_node\(\) \{[\s\S]*?\n\}/.exec(sh);
  assert.ok(fn, 'find_node is gone');
  // It compares against the floor rather than accepting whatever it found.
  assert.match(fn[0], /-ge "\$NODE_FLOOR"/);
  // And falls back to the first candidate when none qualifies, so the refusal
  // can say WHICH node it looked at rather than "node is not installed" on a
  // box that plainly has one.
  assert.match(fn[0], /\[ -n "\$first" \]/);

  // The nvm and fnm roots are still searched: a person's own node, found and
  // then passed over for root's (root_may_run), on a box an older prereq.sh
  // set up.
  assert.match(sh, /\.nvm\/versions\/node/);
  assert.match(sh, /sort -V/, 'v9.9.9 would beat v24.10.0');
});

test('an update soaks before it is proposed, and a security fix does not', () => {
  // WHAT THE SOAK IS FOR, because "wait three days" reads like caution and is
  // not. This project pins every version and CI builds the APK, the iOS app and
  // the Worker on every pull request, so a version that is merely BROKEN says
  // so in minutes. Nothing here needs protecting from bugs.
  //
  // It is the supply chain. The npm and Actions attacks of the last few years
  // share one shape: a malicious version is published, and it is found and
  // pulled within hours to a couple of days. The repository that updates within
  // the hour is the one that catches it.
  const config = JSON.parse(read('renovate.json'));
  assert.equal(config.minimumReleaseAge, '3 days');

  // STRICT, OR THE SOAK IS DECORATION. Renovate's default filter lets an update
  // through when its other checks pass; `strict` is what actually holds the
  // pull request back until the age is met. Without this the setting is
  // recorded and does nothing, which is worse than not having it — it is a
  // protection somebody will believe in.
  assert.equal(config.internalChecksFilter, 'strict');

  // AND THE CARVE-OUT, WHICH IS THE HALF THAT COULD KILL SOMEBODY QUIETLY. In
  // an advisory the reasoning inverts: the known-bad version is the one already
  // INSTALLED, and three days of soaking is three more days of running it.
  //
  // `null` rather than "0 days", because null is how Renovate says "inherit
  // nothing" — a zero would be a number that looks deliberate and behaves the
  // same, right up until somebody reads it as a duration and edits it.
  assert.equal(config.vulnerabilityAlerts.minimumReleaseAge, null);
  assert.deepEqual(config.vulnerabilityAlerts.schedule, ['at any time']);

  // IT MATTERS MOST WHERE AUTOMERGE IS ON. A grouped Actions patch merges with
  // nobody reading it, so the soak is the only thing between this repository
  // and a version that was compromised at breakfast and yanked by lunch. If a
  // rule ever turns automerge on WITHOUT inheriting the wait, that is the one
  // to notice.
  for (const rule of config.packageRules || []) {
    if (!rule.automerge) continue;
    assert.notEqual(
      rule.minimumReleaseAge, 0,
      `${rule.groupName || rule.description}: automerges with the soak disabled`,
    );
  }
});

test('a commit message is checked before it is written, not after', () => {
  // verify.sh gained a commitlint step so a bad subject would stop being
  // something CI found. It has since missed two of them, both mine, for the
  // same structural reason: verify.sh is run BEFORE committing, so the range it
  // checks is the messages already written and never the one about to be.
  //
  // The check is correct and cannot fire at the moment it is used. A commit-msg
  // hook is the only point where the message exists and the commit has not
  // happened yet — that is the whole argument for it.
  const hook = read('.githooks/commit-msg');
  assert.match(hook, /commitlint --edit "\$MSG_FILE"/, 'the hook does not check the message being written');
  // `--edit` reads the file git is about to commit, which is exactly the case a
  // range cannot cover: there is no commit yet to name.
  assert.doesNotMatch(hook, /--from|--to/, 'the hook checks a range, which is the thing that misses');
  // It says where the message went, because a rejected commit that eats the
  // text is a worse gate than no gate.
  assert.match(hook, /The message is still in/);

  // AND verify.sh SAYS WHEN THE HOOK IS OFF rather than failing. Hooks are
  // opt-in per clone by design — git will not run one out of a fresh clone,
  // because that would make `git clone` execute somebody else's code — and a
  // gate that refuses because somebody has not configured their checkout is a
  // gate people route around.
  const verify = read('scripts/verify.sh');
  assert.match(verify, /core\.hooksPath 2>\/dev\/null.*!= "\.githooks"/);
  assert.match(verify, /hooks {6}\.\.\. off/);
  assert.doesNotMatch(verify, /hooksPath[\s\S]{0,200}?fail=1/, 'a missing hook fails the build');
});

test('a named node is honoured before the search, not after it has failed', () => {
  // The deb's postinst names the node it ships in FLEETWRIGHT_NODE_BIN and
  // sets FLEETWRIGHT_NO_INSTALL_DEPS, on a box that may have no other node —
  // which is the point of shipping one. The search ran first, found nothing,
  // and died asking for node to be installed, one line above the override it
  // would have honoured. The first deb job on main found it: every install
  // into a bare Debian container failed in postinst.
  const sh = read('install/install.sh');
  const probe = sh.indexOf('NODE_BIN="${FLEETWRIGHT_NODE_BIN:-$(find_node || true)}"');
  const missing = sh.indexOf('# Missing entirely: install it');
  assert.notEqual(probe, -1, 'the override no longer takes precedence over the search');
  assert.notEqual(missing, -1);
  assert.ok(probe < missing, 'the override has to be read before the "not installed" refusal can fire');
});
