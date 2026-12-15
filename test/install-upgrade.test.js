// `--upgrade`: an already-enrolled box brought onto new code, unattended.
//
// THE GAP IT FILLS IS THAT THE OLD UNATTENDED MODE DID NOT APPLY THE CODE.
// `FLEETWRIGHT_NONINTERACTIVE=1` has existed all along and skips the wizard —
// and the wizard is also where the services get restarted. So an unattended
// run put new code on disk and left the OLD CODE RUNNING while reporting
// success, which is the failure src/core/update.js is written around ("the new
// code is on disk but this process is still the old one") happening in the one
// place nobody was looking.
//
// It matters most right now because protocol v3 is a flag day: a host one
// version behind stays CONNECTED AND GREEN — the coordinator checks the
// version per intent and not on connect or health — while every command
// against it is refused. The fleet looks up and nothing works.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const SH = readFileSync(new URL('../install/install.sh', import.meta.url), 'utf8');

test('the installer still parses, which is the floor for a root-executed script', () => {
  execFileSync('bash', ['-n', new URL('../install/install.sh', import.meta.url).pathname]);
});

test('--upgrade exists, is documented, and turns the wizard off', () => {
  assert.match(SH, /^\s*--upgrade\)/m, 'there is no --upgrade flag');
  assert.match(SH, /--upgrade\s+an already-enrolled box onto new code/, '--help does not mention it');
  // Both spellings, because a flag is what somebody types and an environment
  // variable is what a configuration-management tool sets.
  assert.match(SH, /FLEETWRIGHT_UPGRADE/);
  // It must not ask anything: the wizard with no stdin takes every default
  // silently, on a machine nobody is watching.
  assert.match(SH, /UPGRADE=1; WIZARD=no/);
});

test('it refuses a box that is not already in a fleet, and names what is missing', () => {
  // Enrolling needs a six-digit pin minted by a person in the app — short-lived,
  // single-use, and deliberately not something a script can obtain. So this
  // refuses rather than half-installing. That refusal is the boundary between
  // "unattended upgrade", which is this, and "unattended first enrolment",
  // which is a credential design decision and is not built.
  // ANCHORED TO A LINE START, because `elif [ "$UPGRADE" = 1 ]` contains
  // `if [ "$UPGRADE" = 1 ]` — and section 8 grew one of those, earlier in the
  // file, so an unanchored match found a block with none of this in it and the
  // failure read as "the upgrade section is gone".
  const block = /^if \[ "\$UPGRADE" = 1 \][\s\S]*?\n  fi\n/m.exec(SH);
  assert.ok(block, 'the upgrade section is gone');
  assert.match(block[0], /host-key\.json/, 'it does not check that the box is enrolled');
  assert.match(block[0], /\$SIDECAR_ENV/);
  assert.match(block[0], /fleetwright-sidecar enrol <pin>/, 'the refusal does not say how to fix it');
});

test('it restarts the services, which is the whole point', () => {
  const section = SH.slice(SH.indexOf('# --- 9.'));
  for (const unit of ['fleetwright', 'fleetwright-sidecar']) {
    assert.ok(section.includes(unit), `${unit} is never restarted`);
  }
  // Only units that exist, so a unit an older install wrote and this one
  // retired is not a failure about something absent on purpose.
  assert.match(section, /list-unit-files/);
  // And macOS, which reloads each daemon through one helper.
  assert.match(section, /if launchd_reload "\$unit"; then/);
  assert.match(SH, /launchd_running\(\) \{/);
  assert.match(SH.slice(SH.indexOf('launchd_running() {')), /state = /);
});

test('a Mac daemon is reloaded in one place: bootout, wait for it to go, bootstrap, then read its state', () => {
  const helper = SH.slice(SH.indexOf('launchd_reload() {'), SH.indexOf('\n}\n', SH.indexOf('launchd_reload() {')));
  // BOOTOUT FIRST: bootstrap on a loaded label fails rather than replacing it,
  // an upgrade that leaves the old code running while reporting success.
  // THEN WAIT: bootout returns before launchd has torn the job down, and a
  // bootstrap in that window fails with the old job already gone. A GitHub
  // macOS runner's upgrade did exactly that and printed only "did not come
  // back", because bootstrap's refusal went to /dev/null.
  const bootout = helper.indexOf('launchctl bootout');
  const gone = helper.indexOf('launchctl print "$label" >/dev/null 2>&1 || break');
  const bootstrap = helper.indexOf('launchctl bootstrap system');
  assert.ok(bootout >= 0 && gone > bootout && bootstrap > gone, 'bootout, then wait until the label is gone, then bootstrap');
  // Its refusal is kept and said, not thrown away.
  assert.match(helper, /err="\$\(launchctl bootstrap system "\$plist" 2>&1\)"/);
  assert.match(helper, /warn "launchd refused to load \$1: /);
  // And bootstrap's exit code is not the answer: the first macOS runner had
  // both daemons at "spawn scheduled" with EX_CONFIG behind an installer that
  // had printed "running". Every load reads launchd's own state line.
  assert.match(helper, /launchd_running "\$1"/);
  // NOWHERE ELSE: a bootstrap outside the helper is the race coming back.
  const elsewhere = (SH.slice(0, SH.indexOf('launchd_reload() {')) + SH.slice(SH.indexOf('launchd_reload() {') + helper.length))
    .split('\n')
    .filter((l) => /^\s*[^#\s].*launchctl bootstrap/.test(l));
  assert.deepEqual(elsewhere, [], 'a daemon is bootstrapped outside launchd_reload');
});

test('a launchd daemon is given a PATH that has Homebrew on it', () => {
  // launchd starts a daemon with /usr/bin:/bin:/usr/sbin:/sbin and nothing
  // else; the hub looks tmux and claude up on PATH. The first runner installed
  // tmux with brew and watched the hub exit on "tmux is not installed".
  for (const unit of ['fleetwright', 'fleetwright-sidecar']) {
    const plist = readFileSync(new URL(`../install/${unit}.plist`, import.meta.url), 'utf8');
    assert.match(plist, /<key>EnvironmentVariables<\/key>\s*<dict>\s*<key>PATH<\/key>\s*<string>__PATH__<\/string>/);
  }
  assert.match(SH, /-e "s\|__PATH__\|\$\(launchd_path\)\|g"/);
  const fn = SH.slice(SH.indexOf('launchd_path() {'), SH.indexOf('\n}\n', SH.indexOf('launchd_path() {')));
  // The tools this installer found come first, then launchd's own defaults
  // with Homebrew ahead of them.
  assert.match(fn, /tmux_bin/);
  assert.match(fn, /CLAUDE_BIN/);
  assert.match(fn, /\/opt\/homebrew\/bin \/usr\/local\/bin \/usr\/bin \/bin \/usr\/sbin \/sbin/);
});

test('on a Mac the log file the plist names exists before launchd spawns the job', () => {
  // launchd opens StandardOutPath as the job's user, and /var/log is root's.
  // Without the file, the spawn fails with EX_CONFIG and nothing is written
  // anywhere to say so — the install that found this had no log to tail.
  const unit = SH.slice(SH.indexOf('install_unit() {'), SH.indexOf('\n}\n', SH.indexOf('install_unit() {')));
  assert.match(unit, /\[ -e "\/var\/log\/\$1\.log" \] \|\| : > "\/var\/log\/\$1\.log"/);
  assert.match(unit, /chown "\$log_owner" "\/var\/log\/\$1\.log"/);
  // Owned by whoever the plist runs as, read back from the plist rather than
  // assumed — the sidecar's user and the hub's are one variable each.
  assert.match(unit, /<key>UserName<\\\/key>/);
});

test('it compares this box against the coordinator and says so plainly', () => {
  const section = SH.slice(SH.indexOf('# --- 9.'));
  // /healthz, which needs no credential — the point is to be readable from a
  // box that is being repaired.
  assert.match(section, /healthz/);
  assert.match(section, /PROTOCOL MISMATCH/);
  // The sentence has to say what the symptom LOOKS like, because the symptom
  // is the fleet looking healthy.
  assert.match(section, /look healthy/);
  assert.match(section, /unsupported_version/);
});

test('the version it reports is read from the protocol, not written down twice', async () => {
  // A number duplicated into a shell script is a number that is wrong one
  // release later, and this one's whole job is to be trusted during an upgrade.
  const section = SH.slice(SH.indexOf('# --- 9.'));
  assert.match(section, /src\/fleet\/protocol\/intents\.js/);
  assert.match(section, /PROTOCOL_VERSION/);

  const { PROTOCOL_VERSION } = await import('../src/fleet/protocol/intents.js');
  assert.equal(typeof PROTOCOL_VERSION, 'number');
  // No literal version number anywhere in the section — the failure mode is a
  // hardcoded 3 that keeps saying 3 after the next bump.
  assert.equal(/v[0-9]+\b/.test(section.replace(/\$UPGRADE_(MINE|THEIRS)/g, '')), false,
    'the upgrade section hardcodes a protocol number');
});

// --- the one-liner, which is the whole point of the two changes above -------

test('a piped install can still ask, because it asks the terminal', () => {
  // A piped install has no stdin of its own, so `read` sees EOF and every
  // question takes its default.
  //
  // bootstrap.sh ALREADY handles that for the documented one-liner — it opens
  // /dev/tty and re-execs install.sh with stdin attached — so `curl | sudo sh`
  // has always reached the wizard. Verified with a pty rather than assumed.
  //
  // What this removes is the DEPENDENCE on being invoked that way. Every other
  // route — `sh -c "$(curl …)"`, piping straight into install.sh, a wrapper —
  // got a silent wizard that took defaults on somebody's box.
  // OPENED, not stat'ed: `[ -r /dev/tty ]` is true with no controlling
  // terminal, and then every question printed "No such device or address".
  assert.match(SH, /elif \{ : <\/dev\/tty; \} 2>\/dev\/null; then ASK_IN=\/dev\/tty/);
  assert.equal(/\[ -r \/dev\/tty \]; then ASK_IN=/.test(SH), false, 'the stat test is back');
  assert.match(SH, /read -r __reply <"\$ASK_IN"/);

  // The auto-detection has to agree, or the questions exist and are never
  // reached. It was `[ -t 0 ] && [ -t 1 ]`, and the first half was the bug.
  assert.match(SH, /if \[ -n "\$ASK_IN" \] && \[ -t 1 \]; then WIZARD=yes/);
  assert.equal(/\[ -t 0 \] && \[ -t 1 \]; then WIZARD=yes/.test(SH), false, 'the old stdin-only test is back');

  // AND NOBODY AT ALL IS STILL A CASE. cron, a CI job, a container build: no
  // stdin and no tty, so `ask` returns the default without printing a prompt
  // into a log nobody reads.
  assert.match(SH, /else ASK_IN=""; fi/);
  assert.match(SH, /if \[ -z "\$ASK_IN" \]; then printf -v "\$__var"/);
});

test('curling a coordinator means joining that coordinator, without being asked twice', () => {
  // The address is in what somebody typed. Asking for it again is asking them
  // to repeat themselves, and offering to run a second coordinator on the box
  // is offering the opposite of what they asked for.
  assert.match(SH, /JOINING="\$\{FLEETWRIGHT_COORDINATOR_URL:-\}"/);
  assert.match(SH, /if \[ -n "\$JOINING" \]; then/);
  assert.match(SH, /ok "joining \$JOINING"/);

  // Telegram is not asked AT ALL any more — the adapter is archived, so the
  // prompt configured a feature that does nothing, which is worse than not
  // offering it: somebody answers it, is told "Telegram bot configured", and
  // messages a bot that will never reply. See docs/telegram.md.
  assert.doesNotMatch(SH, /ask TG_TOKEN/);
  assert.doesNotMatch(SH, /set_env "\$ENV_FILE" FLEETWRIGHT_TELEGRAM_TOKEN/);
  // The key is still READ once, so a box that has one is told it is inert.
  assert.match(SH, /Telegram : archived/);

  // Local and stdio are NOT a fleet being joined — they are what the wizard
  // offers to set up — so they must not suppress the questions.
  assert.match(SH, /stdio:\*\|http:\/\/127\.0\.0\.1\*/);
});

test('joining a fleet still costs a pin, and the one-liner changes nothing about that', () => {
  // The shim carries an ADDRESS. It is not a secret — it is the URL somebody
  // typed, and it is in their shell history. Enrolment is unchanged: a
  // six-digit pin, minted by a person in the app, short-lived and single-use.
  //
  // There used to be one path that minted a pin without asking: a box running
  // its own coordinator, with the admin token it had generated seconds earlier.
  // No box runs a coordinator now (docs/auth-and-join.md), so the installer
  // holds nothing that could mint a pin, and every enrolment is asked for.
  const enrol = /enrol_host\(\) \{[\s\S]*?\n\}/.exec(SH);
  assert.ok(enrol, 'enrol_host is gone');

  // It always asks.
  assert.match(enrol[0], /ask pin "Enrolment pin"/);
  assert.match(enrol[0], /not enrolled — this host will be refused until it is/);
  // Six digits or nothing — a pin is not free text.
  assert.match(enrol[0], /\$\{#pin\} -ne 6/);
  // And nothing in it can mint one: no admin token, no self-authorising branch.
  assert.doesNotMatch(enrol[0], /FLEETWRIGHT_API_TOKEN/);
  assert.doesNotMatch(enrol[0], /FLEET_LOCAL/);

  // NOTHING JOINS A FLEET FROM A CREDENTIAL IN THE ENVIRONMENT. The shim
  // exports one variable and it is an address. The ONE thing enrolment reads
  // from the environment is FLEETWRIGHT_ENROL_PIN — the same six digits the
  // person would otherwise be asked for, put on the command line by the
  // person, single-use and ten minutes long (test/install-command.test.js).
  // That is the person answering early, not the installer finding a key. A
  // token, secret or key here would be the other thing, and is refused.
  //
  // WITH ONE EXCEPTION, BY NAME: FLEETWRIGHT_JOIN_TOKEN (#357, option 2), the
  // pin with entropy in place of a short life. A person makes it in the app
  // for ONE new machine under ONE name, it is spent once, and a second spend
  // takes out the host the first admitted. It is not the fleet-wide secret
  // this rule exists against, and the installer takes nothing that does not
  // have its shape (docs/auth-and-join.md, "Join tokens").
  //
  // Matched on EXPANSION rather than on the name, because the name appears
  // twice for good reasons — see below — and a fuzzy absence test that fires on
  // the cleanup code is a test somebody deletes.
  assert.equal(/enrol[^\n]*\$\{?FLEETWRIGHT_(?!JOIN_TOKEN\b)[A-Z_]*(TOKEN|SECRET|KEY)/i.test(SH), false,
    'enrolment reads a credential out of the environment');
  const join = /join_with_token\(\) \{[\s\S]*?\n\}/.exec(SH);
  assert.ok(join, 'join_with_token is gone');
  assert.match(join[0], /\[\[ "\$token" =~ \^fwj_\[0-9a-f\]\{12\}_\[0-9a-f\]\{48\}\$ \]\]/, 'the installer takes a join token of any shape');

  // AND THE DEAD ONE IS REMOVED RATHER THAN HONOURED. A box installed before
  // per-host keypairs has FLEETWRIGHT_HOST_TOKEN in its env file — one string
  // every machine presented, indistinguishable hosts, no way to revoke one.
  // The installer strips it on upgrade, which is the migrate-and-clean-up half
  // of what a re-install is for.
  assert.match(SH, /replace\(\/\^FLEETWRIGHT_HOST_TOKEN=\.\*/);
});

test('an existing install is offered a clean, even from the one-liner', () => {
  // The offer already existed. Its gate was `! [ -t 0 ]`, which is correct for
  // the documented one-liner — bootstrap.sh attaches /dev/tty first — and wrong
  // for every other way of piping the script in, where it silently took
  // "update" on a box that may have been a clone. That is the case the prompt
  // itself calls out as the one where keeping is the broken choice.
  assert.match(SH, /elif \[ "\$WIZARD" = no \] \|\| \[ -z "\$ASK_IN" \]; then/);
  assert.match(SH, /1\) Update/);
  assert.match(SH, /2\) Clean/);

  // The second gate too — typing YES, which cannot be done by leaning on the
  // return key. It was behind `[ -t 0 ]` as well, so a piped install that chose
  // Clean would have skipped the confirmation for the one irreversible action
  // in the script.
  assert.match(SH, /if \[ -n "\$ASK_IN" \]; then\n        if \[ -f \/var\/lib\/fleetwright-sidecar\/host-key\.json \]/);
  assert.match(SH, /Are you sure you want to delete\? Type YES/);

  // And genuinely nobody still means update, never destroy.
  assert.match(SH, /Nobody to ask — updating/);
});

test('--repair puts back what the installer generates, and nothing it was told', () => {
  // The sections that write units, the hook and the directories already rewrite
  // what they own on every run, so an unattended run repairs most of a drifted
  // box. The two sudoers rules are the exception: they live behind questions in
  // the wizard, and the wizard does not run when nobody is there to answer.
  assert.match(SH, /^\s*--repair\)/m, 'there is no --repair flag');
  assert.match(SH, /REPAIR=1; UPGRADE=1; WIZARD=no/, 'repair should imply upgrade and ask nothing');
  assert.match(SH, /FLEETWRIGHT_REPAIR/, 'no environment form for configuration management');
  assert.match(SH, /--repair      --upgrade, and put back/, '--help does not mention it');
});

test('a repair reads the recorded answers and never writes one', () => {
  // A box that said no to system upgrades keeps its no. Re-applying a rule the
  // box already agreed to is acting on somebody's decision; turning one on
  // because a repair happened to run would be making it for them.
  const section = SH.slice(SH.indexOf('# --- 8b.'), SH.indexOf('# --- 9.'));

  // Root's recorded answers, not the env file's, which the service user can
  // write (install-root-sources.test.js runs the two together).
  assert.match(section, /"\$ROOT_SYSTEM_UPGRADE" = 1/);
  assert.match(section, /"\$ROOT_SYSTEM_REBOOT" = 1/);
  assert.equal(/set_env/.test(section), false, 'the repair writes a setting — it must only read them');

  // And says so when it leaves one alone, or a repair that silently did less
  // than expected looks like one that did nothing.
  assert.match(section, /leaving that alone/);
});

test('the sudoers rules have one implementation, behind one switch, with three callers', () => {
  // The wizard applies them when somebody says yes; --repair applies them
  // when the env file says they already did; --grant applies a changed
  // answer. Two copies of a rule that must match is how a box ends up
  // permitted to run a command the code no longer issues — which is the
  // drift --repair exists to undo — so the writers are called from
  // apply_grant and nowhere else, and apply_grant is what the three call.
  assert.match(SH, /^write_upgrade_sudoers\(\) \{/m);
  assert.match(SH, /^write_reboot_sudoers\(\) \{/m);
  assert.equal((SH.match(/if write_upgrade_sudoers; then/g) || []).length, 1, 'the upgrade writer has a second caller');
  assert.equal((SH.match(/if write_reboot_sudoers; then/g) || []).length, 1, 'the reboot writer has a second caller');
  assert.ok((SH.match(/apply_grant upgrades yes/g) || []).length >= 2, 'the wizard and --repair both apply the upgrade grant');
  assert.ok((SH.match(/apply_grant reboot yes/g) || []).length >= 2, 'the wizard and --repair both apply the reboot grant');

  // Every one of them validates before installing. A malformed file in
  // /etc/sudoers.d does not break one rule, it breaks sudo.
  const writers = SH.slice(SH.indexOf('write_upgrade_sudoers() {'), SH.indexOf('# --- 1. prerequisites'));
  assert.equal((writers.match(/visudo -cf/g) || []).length, 4, 'a rule is installed without being validated');
});

test('the migration rule names a path the service user cannot write', () => {
  // THE WHOLE SECURITY ARGUMENT FOR THE MIGRATION GRANT, as an assertion.
  //
  // install.sh does `chown -R "$RUN_USER" "$DIR"` — the service user can write
  // every file in the install tree, and must be able to, because applyRelease
  // unpacks releases and swaps `current` as that user. So a sudoers rule naming
  // anything under $DIR would let the service rewrite the script it is allowed
  // to run as root. That is not a narrow grant; it is root with extra steps.
  assert.match(SH, /^write_migrate_sudoers\(\) \{/m);
  assert.match(SH, /NOPASSWD: \/usr\/local\/sbin\/fleetwright-migrate/);
  assert.doesNotMatch(SH, /NOPASSWD:[^\n]*\$DIR/, 'a sudoers rule names a path in the install tree');

  // Installed as root, by root. The mode and the owner ARE the property — a
  // copy that inherited the checkout's ownership would defeat the paragraph
  // above while looking identical.
  // Root's group is spelled once at the top ($ROOT_GROUP: root, or wheel on a Mac).
  assert.match(SH, /install -m 0755 -o root -g "\$ROOT_GROUP" "\$SELF_DIR\/install\/fleetwright-migrate" \/usr\/local\/sbin\/fleetwright-migrate/);

  // NO ARGUMENTS is install-on-a-box.test.js's, which renders the rule. This
  // asserted that nothing followed the path, and to sudo nothing following the
  // path is what permits ANY arguments.

  // On every box that carries the helper, checkout or release. This used to say
  // "only on a checkout: a packaged box has nothing to migrate to" — true until
  // the helper became the root half of every update, at which point a box that
  // never refreshed it was a box whose updates never refreshed anything. The
  // grant is the same either way: the path the rule names is the one written.
  assert.match(SH, /if \[ "\$CHECK_ONLY" != 1 \] && \[ "\$MIGRATE_SAFE" = 1 \] && \[ -f "\$SELF_DIR\/install\/fleetwright-migrate" \]/);
});

test('the migration helper verifies before it unpacks, and refuses a path', () => {
  const mig = readFileSync(new URL('../install/fleetwright-migrate', import.meta.url), 'utf8');

  // The sha256 is checked BEFORE the tar runs. A tarball unpacked and then
  // checked has already written whatever it contained.
  const verify = mig.indexOf('sha256sum');
  const unpack = mig.indexOf('tar -xzf');
  assert.ok(verify > 0 && unpack > verify, 'the release is unpacked before its digest is checked');

  // version and file both become paths. src/core/release.js refuses the same
  // two shapes for the same reason.
  assert.match(mig, /\*\/\*\|\.\.\*\|\.\*\|""\)/, 'the manifest fields are not checked for being plain names');

  // The env file is READ, never sourced — sourcing it executes whatever is in
  // it, in a root shell.
  assert.doesNotMatch(mig, /^\s*\.\s+"?\$ENV_FILE/m);
  assert.doesNotMatch(mig, /source .*ENV_FILE/);

  // Already-packaged is not a failure: a retried migration must not take a
  // working box apart to rebuild it.
  assert.match(mig, /already on the packaged layout/);
});

test('the reclaim rule names a path the service user cannot write, scoped to .stale', () => {
  // Same security argument as the migration grant: the service user can write
  // the whole install tree, so a rule naming anything under $DIR would let it
  // rewrite the script it runs as root. The helper is root-owned, in
  // /usr/local/sbin, and takes no arguments (install-on-a-box.test.js).
  assert.match(SH, /^write_reclaim_sudoers\(\) \{/m);
  assert.match(SH, /NOPASSWD: \/usr\/local\/sbin\/fleetwright-reclaim/);

  // Installed as root, by root, on a packaged box — the mode and owner are the
  // property, a copy that inherited the checkout's ownership would defeat it.
  assert.match(SH, /install -m 0755 -o root -g root "\$RECLAIM_SRC\/install\/fleetwright-reclaim" \/usr\/local\/sbin\/fleetwright-reclaim/);

  // And the helper itself removes ONLY the quarantine, even as root — the second
  // gate. A blast radius wider than `<base>/releases/.stale-*` would make this a
  // general root `rm`, which is not what the sudoers rule is agreeing to.
  const helper = readFileSync(new URL('../install/fleetwright-reclaim', import.meta.url), 'utf8');
  assert.match(helper, /\.stale-\*/, 'the helper does not scope removal to the quarantine prefix');
  assert.doesNotMatch(helper, /^\s*\.\s+"?\$ENV_FILE/m, 'the env file is sourced, not read');
});

test('an install ends up packaged unless somebody asks for a checkout', () => {
  // THE GAP A REAL BOX FOUND. bootstrap.sh clones the repository — it has to,
  // because install.sh lives in it — so this script always runs from a
  // checkout, PACKAGED is always 0, and every install the documented way
  // produced a git working tree. Re-running the one-liner and choosing either
  // menu option rebuilt exactly the same shape.
  //
  // #376 installed the migration helper and nothing ever called it: the
  // capability existed and no path reached it.
  assert.match(SH, /--from-source\)/, 'the flag docs/packaging.md promises still does not exist');
  assert.match(SH, /\[ "\$PACKAGED" = 0 \] && \[ "\$FROM_SOURCE" = 0 \]/, 'the installer never offers to stop being a checkout');
  assert.match(SH, /\/usr\/local\/sbin\/fleetwright-migrate/);

  // NOBODY THERE MEANS NO. Changing the shape of a box nobody was asked about
  // is recoverable only by somebody with a shell — the same rule the identity
  // prompt follows, for the same reason.
  const block = SH.slice(SH.indexOf('# --- 9. and then it stops being a checkout'));
  assert.match(block, /if \[ -z "\$ASK_IN" \]; then\n\s+MIGRATE=no/, 'an unattended run would migrate silently');

  // AND A BOX THAT IS ALREADY RUNNING DEFAULTS TO NO. A fresh box has nothing
  // to disturb and should end up packaged; converting a working one moves
  // where its code lives and restarts its services, which is not a thing to
  // discover having happened because somebody leaned on the return key.
  assert.match(block, /if \[ "\$HAD_PREVIOUS" = 1 \]; then MIGRATE_DEFAULT=no; else MIGRATE_DEFAULT=yes; fi/);
  assert.match(block, /Convert it now\? \[y\/N\]/);
  assert.match(block, /\[Y\/n\]/, 'a fresh install does not default to packaged');

  // The empty answer must NOT be in the yes list: `ask` already substitutes the
  // default, so accepting "" here as well would make return mean yes on the
  // box where the default is deliberately no.
  assert.doesNotMatch(block, /y\|Y\|yes\|YES\|""/, 'return means yes even where the default is no');

  // And it says what it will do before it asks — where the code goes, that the
  // services restart, and that the checkout is left alone.
  assert.match(block, /RESTARTS the services/);
  assert.match(block, /--from-source/);
  // And it names the command, because "leaving this box as a checkout" without
  // one is a state with no way out of it.
  assert.match(block, /sudo \/usr\/local\/sbin\/fleetwright-migrate/);

  // A LOOP HERE WOULD BE A FORK BOMB, not a bug: the helper execs this script
  // from the release, and this script would call the helper again.
  assert.match(block, /FLEETWRIGHT_MIGRATING/);
  assert.match(SH, /\[ -z "\$\{FLEETWRIGHT_MIGRATING:-\}" \]/);

  // A failed migration must leave the box working. It has just finished a
  // complete checkout install; the release lay-out happens beside it and the
  // units are only re-templated at the very end.
  assert.match(block, /still the checkout it was, and still works/);
});

test('the release carries what it needs to reinstall itself', () => {
  // The helper's last act is `install.sh --upgrade` FROM THE RELEASE, which is
  // what re-templates the units at the new path. A tarball without install/ in
  // it would lay out perfectly and then fail on its last line, having already
  // moved the `current` symlink.
  const build = readFileSync(new URL('../tools/build-host-package.mjs', import.meta.url), 'utf8');
  const verbatim = /const VERBATIM = \[([^\]]*)\]/.exec(build);
  assert.ok(verbatim, 'the package builder no longer has a VERBATIM list');
  assert.match(verbatim[1], /'install'/, 'a release cannot reinstall itself');
});

test('an upgraded box is told what changed, not how to set itself up', () => {
  // FROM A REAL MIGRATION THAT SUCCEEDED. It ended with:
  //
  //   Next:
  //     1. Create a Telegram bot — message @BotFather ...
  //     2. Start the session manager: systemctl enable --now fleetwright
  //     ... put an FLEETWRIGHT_API_TOKEN in /etc/fleetwright-coordinator.env
  //
  // on a machine that had been enrolled and running for weeks, with all of it
  // already done. The closing block branches on `WIZARD = yes`, and --upgrade
  // sets WIZARD=no — so an unattended FRESH install and an upgrade of a
  // configured box took the same path.
  //
  // Everything in that list was already true. Printing it reads like the
  // install wiped the configuration, which is the one thing somebody watching
  // a migration is afraid of.
  const upgraded = SH.slice(
    SH.indexOf('elif [ "$UPGRADE" = 1 ] || [ "$HAD_PREVIOUS" = 1 ]; then'),
    SH.indexOf('\nelse\n  cat <<EOF\n\nNext:'),
  );
  assert.ok(upgraded.length > 0, 'an upgrade still falls through to the fresh-box instructions');

  // It says the thing somebody is actually anxious about.
  assert.match(upgraded, /Nothing above was reconfigured/);
  assert.match(upgraded, /Running from/);

  // And none of the fresh-box setup appears in it.
  for (const wrong of [/BotFather/, /Create a Telegram bot/, /enable --now fleetwright/, /FLEETWRIGHT_API_TOKEN in/]) {
    assert.doesNotMatch(upgraded, wrong, 'an upgraded box is still told to set itself up');
  }

  // A migration says what it converted TO, because "it worked" and "it worked
  // and here is the release you are on" are different amounts of help when the
  // next thing you do is check whether it worked.
  assert.match(upgraded, /This box now takes packaged releases/);
  assert.match(upgraded, /readlink "\$FLEET_BASE\/current"/);
});

test('the migrate helper is refreshed on a packaged box, and never by --check', () => {
  // The helper is the one root step every update has, and the installer is the
  // only thing that writes it. Written only on a checkout, a packaged box kept
  // the helper it converted with forever — one box's was from before the heal
  // existed, so it exited 0 saying "nothing to do", the hub called that the
  // installer having run, and the sidecar stayed on the old tree. The stale
  // helper could not fix itself: refreshing it is the installer's job, and
  // the stale helper is the one thing that would not run the installer.
  assert.match(SH, /if \[ "\$CHECK_ONLY" != 1 \] && \[ "\$MIGRATE_SAFE" = 1 \] && \[ -f "\$SELF_DIR\/install\/fleetwright-migrate" \]; then/);
  assert.doesNotMatch(SH, /\[ "\$PACKAGED" = 0 \] && \[ -f "\$(SELF_)?DIR\/install\/fleetwright-migrate" \]/, 'gated on being a checkout again');
  // Still root-owned and 0755, still outside the tree the service user owns:
  // the sudoers rule names this path, and a rule naming a path that user can
  // write is root with extra steps.
  // Root's group is spelled once at the top ($ROOT_GROUP: root, or wheel on a Mac).
  assert.match(SH, /install -m 0755 -o root -g "\$ROOT_GROUP" "\$SELF_DIR\/install\/fleetwright-migrate" \/usr\/local\/sbin\/fleetwright-migrate/);
});

test('the installer records the manifest the one-liner verified against, before it guesses from git', () => {
  // A fresh box installed from a release has no remote to read. bootstrap.sh
  // hands the address down in the environment, and the installer writes that
  // one — the address the tarball was just checked against — ahead of the one
  // it would derive from a checkout's origin.
  // Root's copy is decided first and the env file follows it; the order of
  // the rest (told, kept, seeded) is driven in install-root-sources.test.js.
  const start = SH.indexOf('ENV_MANIFEST="$(get_env "$ENV_FILE" FLEETWRIGHT_RELEASE_MANIFEST)"');
  assert.ok(start > 0, 'the manifest block is not where this test looks for it');
  const block = SH.slice(start);
  const told = block.indexOf('if [ -n "${FLEETWRIGHT_RELEASE_MANIFEST:-}" ]; then');
  const guessed = block.indexOf('ROOT_MANIFEST=$(release_manifest_url');
  assert.ok(told > 0 && guessed > told, 'the environment is consulted before the git remote');
  assert.match(block.slice(told, guessed), /ROOT_MANIFEST="\$FLEETWRIGHT_RELEASE_MANIFEST"/);
});

test('any box retires a leftover local coordinator, and one that was its own fleet is told where to go', () => {
  // No box runs a coordinator any more (docs/auth-and-join.md), and a checkout
  // no longer carries the binary — so a unit an older install wrote would
  // crash-loop against a file that is gone. It is retired on every run,
  // through root's half of an update, with no shell needed.
  //
  // This test used to assert the opposite gate: retire ONLY under a remote
  // URL, spare loopback/stdio because that coordinator was in use. There is
  // nothing left for it to run now, so the gate went; what replaced it is a
  // sentence for the box that WAS its own fleet, naming where the fleet meets
  // now and what to set.
  const start = SH.indexOf('AND RETIRE A LEFTOVER ONE');
  assert.ok(start > 0, 'the retire block moved');
  const block = SH.slice(start, start + 3400);

  // It reads the coordinator URL from the sidecar env, to decide what to SAY —
  // not whether to retire.
  assert.match(block, /FLEETWRIGHT_COORDINATOR_URL=/, 'the sidecar URL is not consulted');
  assert.match(block, /systemctl disable --now fleetwright-coordinator/, 'the leftover unit is never disabled');

  // DISABLE IS NOT ENOUGH — it leaves the unit file, and section 9 restarts
  // every unit list-unit-files still reports, so a mere disable is undone in
  // the same run. The file has to go, then a daemon-reload, or the retirement
  // does not stick.
  assert.match(
    block,
    /rm -f \/etc\/systemd\/system\/fleetwright-coordinator\.service/,
    'the unit file is left on disk, so the restart step resurrects it',
  );
  assert.match(block, /systemctl daemon-reload/, 'systemd is not told the unit is gone');

  // The loopback / stdio / unset case is the box that ran its own fleet. It is
  // still retired — there is no binary — and it is told, in the installer's
  // output, what to deploy and which variable to set.
  assert.match(block, /''\|stdio:\*\|\*127\.0\.0\.1\*\|\*localhost\*\)/, 'the box that was its own fleet is not recognised');
  assert.match(block, /this box ran its own coordinator, and that is no longer shipped/);
  assert.match(block, /FLEETWRIGHT_COORDINATOR_URL=https:\/\/your-coordinator/);
  assert.match(block, /docs\/coordinator-deploy\.md/);

  // Never touched by --check: the installer exits at the prerequisites gate
  // before any unit work.
  assert.match(SH, /Prerequisites look fine[\s\S]*?exit 0/);
});

test('the SessionStart hook names the node the units run on a box whose shell has none', () => {
  // bin/fleetwright starts `#!/usr/bin/env node`, and Claude runs the hook with
  // the session's PATH. A deb box has node only under /usr/lib/fleetwright, so
  // the bare command opened every session with "SessionStart hook error: env:
  // 'node': No such file or directory" and the hook never ran. The links in
  // /usr/local/bin were already wrapped on that box; the hook has to be too,
  // which means the wrapper decision is made BEFORE the hook is written.
  const decision = SH.indexOf('CLI_NEEDS_WRAPPER=0\nPATH_NODE=');
  const hook = SH.indexOf('HOOK_CMD="$DIR/bin/fleetwright hook"');
  assert.notEqual(decision, -1, 'the wrapper decision is gone');
  assert.notEqual(hook, -1, 'the hook command is gone');
  assert.ok(decision < hook, 'the wrapper decision must come before the hook is written');
  assert.match(SH, /HOOK_CMD="\$UNIT_NODE_BIN \$DIR\/bin\/fleetwright hook"/, 'the hook is never wrapped');
  // And an already-installed bare hook is rewritten on the next run, not left
  // beside the wrapped one to fail twice.
  assert.match(SH, /\/\\\/bin\\\/\(agent-hub\|fleetwright\) hook\$\/\.test\(h\.command\)/);
});

test('a pin given to join enrols with a remote coordinator whether or not anything was started here', () => {
  // `fleetwright join fleet.example.com --pin` on a box without systemd wrote
  // the address, printed "has not joined yet" and dropped the pin: enrolment
  // lived only on the started path, on reasoning that holds for a local
  // coordinator and not for a Worker that is up regardless — and the Worker is
  // the only coordinator there is now, so the path is not gated on a local one.
  assert.match(
    SH,
    /if \[ "\$\{STARTED:-0\}" != 1 \] && \[ -n "\$ENROL_URL" \]; then\n\s+enrol_host/,
    'the not-started path no longer enrols with a remote coordinator',
  );
  // The closing "has not joined yet" is about being enrolled, not about
  // whether systemd started anything.
  assert.match(SH, /if \[ -n "\$ENROL_URL" \] && \[ "\$\{ENROLLED:-0\}" != 1 \]; then/);
  // A box known already, a pin spent, and a join token spent.
  assert.equal((SH.match(/^\s+ENROLLED=1$/gm) || []).length, 3, 'every enrolled outcome sets ENROLLED');
});

test('a bare coordinator address handed to the installer means https, as join already says', () => {
  // debconf's "Coordinator URL to join" was answered `fleet.thetech.network`
  // on the first apt box, written as typed, and enrolment failed with "Failed
  // to parse URL" — the same thing `fleetwright join` accepts, refused one
  // screen later. src/core/join.js is the rule; this is it in the installer.
  const block = /JOINING="\$\{FLEETWRIGHT_COORDINATOR_URL:-\}"[\s\S]*?\nif \[ "\$WIZARD" = yes \]; then/.exec(SH);
  assert.ok(block, 'the joining block is gone');
  assert.match(block[0], /\*\) JOINING="https:\/\/\$JOINING" ;;/, 'a bare host is not made https');
  assert.match(block[0], /localhost\*\|127\.\*\|\\\[::1\\\]\*\) JOINING="http:\/\/\$JOINING" ;;/, 'loopback is not made http');
  assert.match(block[0], /''\|\*:\/\/\*\) ;;/, 'an explicit scheme must be kept as typed');
  // Normalised BEFORE the local/stdio check, or http://127.0.0.1 typed bare
  // would slip past it as a fleet to join.
  assert.ok(block[0].indexOf('JOINING="https://$JOINING"') < block[0].indexOf("''|stdio:*|http://127.0.0.1*"));
});

test('a sandbox image that is already present is not built again on a re-run', () => {
  // "already present" followed by "image build failed", on every re-run of a
  // box that had pulled the image: the present branch left IMAGE set, and the
  // build below is keyed on exactly that.
  const present = /ok "\$IMAGE already present for \$RUN_USER"\n(?:\s*#[^\n]*\n)*\s*IMAGE=""/.exec(SH);
  assert.ok(present, 'the already-present branch does not clear IMAGE, so the build runs anyway');
});

test('the closing summary names this host the way the sidecar does, not from a blank env line', () => {
  // FLEETWRIGHT_HOST_ID is blank on most boxes — the hostname is the default,
  // and the coordinator may have recorded a different name beside the key —
  // so reading the env file printed "This host:   fingerprint …" with nothing
  // where the name goes. Seen on the first unattended box run.
  assert.match(SH, /IDENT="\$\(sidecar_cli identity 2>\/dev\/null \|\| true\)"/);
  assert.match(SH, /HID="\$\(printf '%s\\n' "\$IDENT" \| sed -n 's\/\^host id  \*\/\/p'\)"/);
  assert.match(SH, /This host: %s  fingerprint %s\\n' "\$HID" "\$FP"/);
  assert.equal(/This host: %s  fingerprint %s\\n' "\$\(get_env "\$SIDECAR_ENV" FLEETWRIGHT_HOST_ID\)"/.test(SH), false,
    'the summary reads the name from the env file again');
});
