import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { unsafeSandboxArgs, unsafeSandboxMessage, egressBypassArgs, splitArgs } from '../src/core/sandbox-args.js';
import { jobRuns, valueOn } from './helpers/job-if.js';

test('the options that end containment are refused', () => {
  const cases = [
    ['--privileged'],
    ['--network', 'host'],
    ['--network=host'],
    ['--net=host'],
    ['--pid=host'],
    ['--ipc=host'],
    ['--uts=host'],
    ['--userns=host'],
    ['--cap-add=ALL'],
    ['--cap-add', 'SYS_ADMIN'],
    ['--security-opt', 'seccomp=unconfined'],
    ['--security-opt=label=disable'],
    ['-v', '/:/host'],
    ['--volume=/:/host:ro'],
    ['--mount', 'type=bind,source=/,target=/host'],
    // The mount that actually gets typed: the container runtime's socket,
    // which is root on the host one API call away. The first version of this
    // check refused only `/` and let every one of these through.
    ['-v', '/run/podman/podman.sock:/run/podman.sock'],
    ['-v', '/var/run/docker.sock:/var/run/docker.sock'],
    ['--mount', 'type=bind,src=/run/podman/podman.sock,dst=/run/podman.sock'],
    ['-v', '/etc:/host-etc:ro'],
    ['-v', '/etc/ssh:/keys'],
    ['-v', '/root:/root'],
    ['--volume=/home/agent/.ssh:/root/.ssh'],
    ['-v', '/home/agent/.claude:/root/.claude'],
    ['-v', '/proc:/host-proc'],
    ['-v', '/dev:/dev'],
    ['-v', '/run:/run'],
    // EVERY SPELLING PODMAN READS AS ON (review of R1-H): a boolean flag
    // takes =true, =1, =True; a capability list is CSV, any case, with or
    // without CAP_, and a typed name among others counts.
    ['--privileged=true'],
    ['--privileged=1'],
    ['--privileged=True'],
    ['--cap-add=sys_admin,chown'],
    ['--cap-add=CAP_SYS_ADMIN'],
    // A mount inside a cluster of short flags is still a mount.
    ['-dv', '/:/host'],
    splitArgs(`--cap-add='"SYS_PTRACE"'`),
  ];
  for (const argv of cases) {
    assert.equal(unsafeSandboxArgs(argv).length, 1, `should refuse ${argv.join(' ')}`);
  }
});

test('the ordinary uses of the escape hatch still work', () => {
  // This variable exists for a reason and most of what it is asked to do is
  // fine. A check that refused these would be deleted within a week, and the
  // dangerous ones would come back with it.
  const fine = [
    ['-v', '/srv/code:/work'],
    ['--volume=/home/agent/shared:/shared:ro'],
    ['--device=/dev/kvm'],
    ['--network=slirp4netns'],
    ['--cap-add=NET_ADMIN'],
    ['--security-opt', 'no-new-privileges'],
    ['--mount', 'type=bind,source=/srv,target=/srv'],
    ['--dns=1.1.1.1'],
    // Off is off.
    ['--privileged=false'],
    // A name that merely starts like a refused one is not it.
    ['-v', '/etcetera/data:/data'],
    ['-v', '/home/agent/projects:/projects'],
    ['-v', '/devices/firmware:/fw:ro'],
  ];
  for (const argv of fine) {
    assert.deepEqual(unsafeSandboxArgs(argv), [], `should allow ${argv.join(' ')}`);
  }
});

// A ROUTE AROUND A LIMIT ON WHERE SESSIONS REACH (docs/security.md G18). Not
// containment, so not refused above: `--network=slirp4netns` and
// `--cap-add=NET_ADMIN` are fine there, and found here, where a box with a
// limit refuses them (config.js resolveEgress). Each comes back as typed, so
// the refusal names the option the operator wrote.
test('the options that would route a session around a limit are found, and the rest are not', () => {
  /** @type {Array<[string[], string]>} */
  const found = [
    [['--network', 'mynet'], '--network mynet'],
    [['--network=slirp4netns'], '--network=slirp4netns'],
    [['--net=pasta'], '--net=pasta'],
    [['--network=host'], '--network=host'],
    [['--ip', '10.89.201.9'], '--ip 10.89.201.9'],
    [['--ip6=fd00::9'], '--ip6=fd00::9'],
    [['--mac-address', '92:d0:c6:0a:29:33'], '--mac-address 92:d0:c6:0a:29:33'],
    [['--cap-add=NET_ADMIN'], '--cap-add=NET_ADMIN'],
    [['--cap-add', 'cap_net_raw'], '--cap-add cap_net_raw'],
    [['--cap-add=CHOWN,NET_RAW'], '--cap-add=CHOWN,NET_RAW'],
    [['--cap-add=all'], '--cap-add=all'],
    [['--privileged', '-v', '/srv:/srv'], '--privileged'],
    [['--privileged=true'], '--privileged=true'],
    [splitArgs(`--cap-add='"NET_ADMIN"'`), '--cap-add="NET_ADMIN"'],
    // A way in, as well as out: a published port reaches the session past its network.
    [['-p', '0.0.0.0:2222:22'], '-p 0.0.0.0:2222:22'],
    [['-p8080:80'], '-p8080:80'],
    [['--publish=8080:80'], '--publish=8080:80'],
    [['--publish', '8080:80'], '--publish 8080:80'],
    [['-P'], '-P'],
    // Inside a cluster of short flags, as podman reads `-dP` and `-tp2222:22`.
    [['-dP'], '-dP'],
    [['-itP'], '-itP'],
    [['-tp2222:22'], '-tp2222:22'],
    [['-tp', '2222:22'], '-tp 2222:22'],
    [['--publish-all=1'], '--publish-all=1'],
  ];
  for (const [argv, arg] of found) {
    assert.deepEqual(egressBypassArgs(argv).map((f) => f.arg), [arg], argv.join(' '));
  }
  for (const argv of [['-v', '/srv/code:/work'], ['--device=/dev/kvm'], ['--dns=1.1.1.1'], ['--cap-add=CHOWN'], ['--security-opt', 'no-new-privileges'], ['--privileged=false'], ['--publish-all=false'], ['--pids-limit=64'], ['-it'], ['-e', 'P=1'], ['-ePP'], ['-dx']]) {
    assert.deepEqual(egressBypassArgs(argv), [], argv.join(' '));
  }
  // The host network is both: it ends containment, and it routes around a limit.
  assert.equal(unsafeSandboxArgs(['--network=host']).length, 1);
});

test('the separated form is matched as well as the joined one', () => {
  // `--userns host` and `--userns=host` are the same instruction to podman, and
  // a check that only understood one of them would be a check somebody could
  // pass by pressing the space bar.
  assert.equal(unsafeSandboxArgs(['--userns', 'host']).length, 1);
  assert.equal(unsafeSandboxArgs(['--userns=host']).length, 1);
});

test('a refusal names the option and how to proceed anyway', () => {
  // A refusal somebody cannot act on gets worked around by deleting the check.
  const msg = unsafeSandboxMessage(unsafeSandboxArgs(['--privileged']));
  assert.match(msg, /--privileged/);
  assert.match(msg, /FLEETWRIGHT_SANDBOX_ALLOW_UNSAFE_ARGS=1/);
});

test('the config refuses to start, and the override downgrades it to a warning', async () => {
  const { loadConfig, validateConfig } = await import('../src/config.js');
  const base = { FLEETWRIGHT_SANDBOX: '1', FLEETWRIGHT_SANDBOX_ARGS: '--privileged' };

  const refused = validateConfig(loadConfig({ ...base }));
  assert.equal(refused.errors.some((e) => /--privileged/.test(e)), true);

  const allowed = validateConfig(loadConfig({ ...base, FLEETWRIGHT_SANDBOX_ALLOW_UNSAFE_ARGS: '1' }));
  assert.equal(allowed.errors.some((e) => /--privileged/.test(e)), false);
  // STILL SAID. Somebody who typed the override knows; somebody who inherited
  // the box does not, and this is the line that tells them.
  assert.equal(allowed.warnings.some((w) => /--privileged/.test(w)), true);
});

test('the browser is a variant, not a bigger default', () => {
  // The Containerfile's own rule is that this is not a place to put a
  // toolchain: a session has real root and can install anything, and all of it
  // is thrown away, so baking a tool in buys a faster start and costs the
  // property that makes the image trustworthy.
  //
  // Chromium is the argued exception rather than the first crack in it — it is
  // a capability rather than a tool, and its install is hundreds of megabytes
  // and minutes, PER SESSION, repeated. So it is a second tag, and the minimal
  // image every box gets stays minimal.
  const containerfile = readFileSync(new URL('../sandbox/Containerfile', import.meta.url), 'utf8');
  assert.match(containerfile, /^ARG WITH_CHROMIUM=0$/m, 'the browser is on by default');
  assert.match(containerfile, /if \[ "\$WITH_CHROMIUM" = "1" \]/);

  // ONE FILE, TWO TAGS. A second Containerfile is a second thing to keep in
  // step, and the half nobody uses is the half that rots.
  const workflow = readFileSync(new URL('../.github/workflows/sandbox.yml', import.meta.url), 'utf8');
  assert.equal((workflow.match(/file: sandbox\/Containerfile/g) || []).length >= 3, true);
  assert.match(workflow, /build-args: WITH_CHROMIUM=1/);
  assert.match(workflow, /type=raw,value=web/);
});

/** sandbox.yml as GitHub reads it, and as text for what is only said in a script. */
const SANDBOX_TEXT = readFileSync(new URL('../.github/workflows/sandbox.yml', import.meta.url), 'utf8');
const SANDBOX = /** @type {any} */ (load(SANDBOX_TEXT));
/** The events whose run gives an image a name a box pulls. */
const PUBLISHING = ['push', 'schedule', 'workflow_dispatch'];
const VARIANTS = ['minimal', 'web', 'engines', 'web-engines'];
/** Whether a step runs on an event, every step before it having passed. */
const stepRuns = (/** @type {any} */ step, /** @type {string} */ event) => jobRuns({ if: step.if }, { github: { event_name: event } });
/** A job's `run:` scripts on an event, one string each. */
const scripts = (/** @type {any} */ job, /** @type {string} */ event) => job.steps.filter((/** @type {any} */ s) => s.run && stepRuns(s, event)).map((/** @type {any} */ s) => String(s.run));

test('the session image is run before it is published, under any of its four names', () => {
  // `latest`, `web` and `engines` were pushed by the job that built them, and
  // the job that runs the image came after it: on main a smoke that failed
  // left the image it had just failed under the name every box pulls.
  const { image, smoke, publish } = SANDBOX.jobs;
  assert.equal(image.needs, undefined, 'the job that builds waits for nothing');
  assert.deepEqual([smoke.needs].flat(), ['image'], 'the job that runs the image runs what was built');
  assert.deepEqual([publish.needs].flat(), ['smoke'], 'and the job that names it waits for both architectures to have run it');
  for (const event of PUBLISHING) {
    assert.equal(jobRuns(publish, { github: { event_name: event } }), true, `${event} names what it ran`);
    for (const result of ['failure', 'cancelled', 'skipped']) {
      assert.equal(jobRuns(publish, { github: { event_name: event }, needs: { smoke: { result } } }), false, `on ${event}, a smoke that ${result} names nothing`);
    }
    // `skipped` is what a smoke is when a build failed.
    assert.equal(jobRuns(smoke, { github: { event_name: event }, needs: { image: { result: 'failure' } } }), false);
  }
  assert.equal(jobRuns(publish, { github: { event_name: 'pull_request' } }), false, 'a pull request names nothing');
  // On every architecture it publishes: an architecture built by `image` and
  // not run by `smoke` is one a box pulls without anything having started it.
  const arches = (/** @type {any} */ job) => job.strategy.matrix.include.map((/** @type {any} */ m) => m.arch).sort();
  assert.deepEqual(arches(smoke), arches(image));
  assert.deepEqual(arches(image), ['amd64', 'arm64']);
  // Every push is in `image`, and is by digest: a push there gives nothing a
  // name a box pulls. Names are given only by `publish`.
  /** One job's text, from its name to the next job's or the end. */
  const job = (/** @type {string} */ name) => {
    const from = SANDBOX_TEXT.indexOf(`\n  ${name}:\n`);
    assert.ok(from > 0, `no job called ${name}`);
    const next = /\n {2}[a-z][\w-]*:\n/.exec(SANDBOX_TEXT.slice(from + 1));
    return SANDBOX_TEXT.slice(from, next ? from + 1 + next.index : undefined);
  };
  const pushes = (/** @type {string} */ text) => (text.match(/push-by-digest=true,name-canonical=true,push=/g) ?? []).length;
  assert.deepEqual([pushes(job('image')), pushes(SANDBOX_TEXT)], [4, 4]);
  assert.doesNotMatch(SANDBOX_TEXT, /^ {10}push: /m, 'no build pushes by tag');
  const naming = (/** @type {string} */ text) => (text.match(/imagetools create/g) ?? []).length;
  assert.deepEqual([naming(job('publish')), naming(SANDBOX_TEXT)], [1, 1]);
  // AND EVERY VARIANT PUSHED IS CHECKED FOR BOTH HALVES AND THEN NAMED. One
  // recorded and missing from either loop is pushed by digest and never
  // tagged, or tagged without the check: a box put on it pulls nothing, or
  // half of an image.
  const recorded = [...job('image').matchAll(/^ {10}record (\S+) /gm)].map((m) => m[1]);
  assert.deepEqual(recorded, VARIANTS);
  const loops = [...job('publish').matchAll(/^ {10}for variant in (.+); do$/gm)].map((m) => m[1].split(' '));
  assert.deepEqual(loops, [recorded, recorded]);
  // `:web-engines` is the browser and the engines together: the tag a box
  // put on both pulls, built from the one file with both of its arguments.
  assert.match(job('image'), /type=raw,value=web-engines,enable=\{\{is_default_branch\}\}/);
  assert.match(job('image'), /build-args: \|\n {12}WITH_CHROMIUM=1\n {12}WITH_ENGINES=1\n/);
});

test('what gets a name is the image the smoke pulled and ran, and a pull request still builds its own', () => {
  // The smoke built copies of its own, three of them with a plain `docker
  // build` that had no cache to read, and `image` then published what the
  // layer cache held: on 15 December 2026 all four variants in six seconds
  // each. The Chromium a box pulled had been started by nothing.
  const { smoke, publish } = SANDBOX.jobs;
  const builds = (/** @type {string} */ event) => smoke.steps.filter((/** @type {any} */ s) => String(s.uses).startsWith('docker/build-push-action@') && stepRuns(s, event));
  /** The names docker runs an image under. Not `localhost/…`, which is Podman's name for the one docker hands it. */
  const names = (/** @type {string[]} */ texts) => [...new Set(texts.flatMap((t) => [...t.matchAll(/(?<![\w/])fleetwright-session:([a-z-]+)\b/g)].map((m) => m[1])))].sort();
  for (const event of PUBLISHING) {
    assert.deepEqual(builds(event), [], `on ${event} the smoke builds no image of its own`);
    const run = scripts(smoke, event);
    // Every `docker build` left in a script is a pull request's.
    for (const text of run) {
      const lines = text.split('\n').map((l) => l.trim());
      lines.forEach((line, i) => {
        if (!line.startsWith('docker build ')) return;
        assert.equal(lines[i - 1], 'if [ "$GITHUB_EVENT_NAME" = pull_request ]; then', `on ${event} this is built, not pulled: ${line}`);
        assert.equal(lines[i + 1], 'fi');
      });
    }
    // The four names it runs are the four it pulled by digest, one to a variant.
    const pull = run.filter((t) => t.includes('docker pull "$image@sha256:$digests"'));
    assert.equal(pull.length, 1, `on ${event} one step pulls what image pushed, by digest`);
    const pairs = /for pair in (.+); do/.exec(pull[0])?.[1].split(' ') ?? [];
    assert.deepEqual(pairs.map((p) => p.split(':')[0]), VARIANTS, 'every variant that is named is pulled');
    assert.match(pull[0], /docker tag "\$image@sha256:\$digests" "fleetwright-session:\$tag"/);
    assert.deepEqual(names(run.filter((t) => t !== pull[0])), pairs.map((p) => p.split(':')[1]).sort(), 'and nothing is run under a name the pull did not give');
    // What it pulled is what `image` pushed for its own architecture.
    const handed = smoke.steps.filter((/** @type {any} */ s) => String(s.uses).startsWith('actions/download-artifact@') && stepRuns(s, event));
    assert.deepEqual(handed.map((/** @type {any} */ s) => s.with.name), ['session-digests-${{ matrix.arch }}']);
  }
  // A pull request pushes nothing, so it has nothing to pull: it builds.
  assert.equal(builds('pull_request').length, 1);
  assert.equal(scripts(smoke, 'pull_request').some((t) => t.includes('docker pull')), false);
  assert.equal(scripts(smoke, 'pull_request').filter((t) => /^\s*docker build /m.test(t)).length, 3);

  // `publish` IS HANDED ONLY WHAT A SMOKE LEG WROTE DOWN AFTER ITS LAST
  // CHECK: the upload is the leg's last step, runs only if every step
  // before it passed, and no step may fail quietly on the way there.
  const last = smoke.steps.at(-1);
  assert.match(String(last.uses), /^actions\/upload-artifact@/);
  assert.equal(last.with.name, 'session-smoked-${{ matrix.arch }}');
  assert.doesNotMatch(String(last.if ?? ''), /always|failure|cancelled/, 'a leg that failed uploads nothing');
  for (const event of PUBLISHING) assert.equal(stepRuns(last, event), true);
  assert.equal(stepRuns(last, 'pull_request'), false);
  assert.deepEqual(smoke.steps.filter((/** @type {any} */ s) => s['continue-on-error']), []);
  assert.equal(smoke['continue-on-error'], undefined);
  const read = publish.steps.filter((/** @type {any} */ s) => String(s.uses).startsWith('actions/download-artifact@'));
  assert.deepEqual(read.map((/** @type {any} */ s) => s.with.pattern ?? s.with.name), ['session-smoked-*'], 'publish reads what was run, not what was built');
});

test('the weekly run and a run by hand build every layer new, and a push still builds from the cache', () => {
  // A push built from the layer cache, and nothing else ever rebuilt a
  // package: the image published on 15 December 2026 held a Chromium with
  // 165 critical or high findings Debian had already fixed.
  const builds = SANDBOX.jobs.image.steps.filter((/** @type {any} */ s) => String(s.uses).startsWith('docker/build-push-action@'));
  assert.equal(builds.length, VARIANTS.length);
  /** Each build's inputs on one event, as the action is handed them. */
  const on = (/** @type {string} */ event) => {
    const github = { event_name: event };
    const env = Object.fromEntries(Object.entries(SANDBOX.env ?? {}).map(([k, v]) => [k, valueOn(v, { github })]));
    const run = { github, env, matrix: { arch: 'arm64' }, steps: { name: { outputs: { image: 'ghcr.io/o/fleetwright-session' } } } };
    return builds.map((/** @type {any} */ b) => Object.fromEntries(Object.entries(b.with).filter(([k]) => k !== 'labels').map(([k, v]) => [k, valueOn(v, run)])));
  };
  for (const event of ['schedule', 'workflow_dispatch']) {
    const [first, ...rest] = on(event);
    // The first uses nothing: no layer from anywhere, and the registry's base.
    assert.deepEqual([first['no-cache'], first.pull], ['true', 'true'], `${event}: the first build`);
    // Those after it read nothing from the store, so all they can reuse is
    // what this job built minutes before.
    for (const b of rest) assert.deepEqual([b['cache-from'], b.pull], ['', 'true'], `${event}: a later build reads the cache`);
    // And each leaves its layers for the week's pushes to start from.
    [first, ...rest].forEach((b, i) => {
      assert.equal(b['cache-to'], `type=gha,mode=max,scope=session-${VARIANTS[i]}-arm64`);
      assert.ok(b.outputs.endsWith(',push=true'), 'and is pushed, by digest, for the smoke to pull');
    });
  }
  for (const event of ['push', 'pull_request']) {
    on(event).forEach((b, i) => {
      assert.notEqual(b['no-cache'], 'true', `${event}: built from the cache`);
      assert.equal(b['cache-from'], `type=gha,scope=session-${VARIANTS[i]}-arm64`, `${event}: each variant reads its own cache`);
      assert.equal(b['cache-to'], `type=gha,mode=max,scope=session-${VARIANTS[i]}-arm64`);
      assert.ok(b.outputs.endsWith(`,push=${event === 'push'}`));
    });
  }
});

test('the session image is rebuilt once a week, when the runners are not short and before the day’s Trivy scan', () => {
  const crons = (SANDBOX.on.schedule ?? []).map((/** @type {any} */ s) => s.cron);
  assert.equal(crons.length, 1, 'one schedule');
  const [minute, hour, day, month, weekday] = crons[0].split(' ');
  assert.deepEqual([day, month], ['*', '*']);
  assert.match(weekday, /^[0-6]$/, 'one day of the week');
  assert.match(`${minute} ${hour}`, /^\d+ \d+$/, 'one time of that day');
  // 13:00 to 22:00 UTC is when this repository's runners have been short
  // (docs/ci.md), and the top of an hour is when every schedule starts late.
  assert.ok(Number(hour) < 13 || Number(hour) >= 22, `${hour}:00 UTC is inside the hours the runners are short`);
  assert.ok(Number(minute) % 30 !== 0, 'off the hour and the half hour');
  // Trivy's daily run scans the image as published. Before it, with room for
  // the run itself, or that day's scan is of the image this replaces.
  const trivy = /** @type {any} */ (load(readFileSync(new URL('../.github/workflows/trivy.yml', import.meta.url), 'utf8'))).on.schedule[0].cron.split(' ');
  assert.deepEqual(trivy.slice(2), ['*', '*', '*'], 'Trivy scans every day, so on the day of the rebuild too');
  const gap = (Number(trivy[1]) * 60 + Number(trivy[0])) - (Number(hour) * 60 + Number(minute));
  assert.ok(gap >= 180, `the rebuild starts ${gap} minutes before Trivy's scan; it and its smoke need most of an hour, and a schedule starts late`);
  // It names every variant on both architectures, as a push does: no job is
  // told to sit the schedule out.
  for (const name of ['image', 'smoke', 'publish']) assert.equal(jobRuns(SANDBOX.jobs[name], { github: { event_name: 'schedule' } }), true, name);
});

test('the image points the browser drivers at the browser it has', () => {
  // Playwright and Puppeteer download their own copy otherwise — inside a
  // container that is discarded, so it downloads again next session, which is
  // the whole cost this variant exists to remove.
  const containerfile = readFileSync(new URL('../sandbox/Containerfile', import.meta.url), 'utf8');
  for (const v of ['CHROME_BIN', 'PUPPETEER_EXECUTABLE_PATH', 'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD']) {
    assert.match(containerfile, new RegExp(`^ENV ${v}=`, 'm'), `${v} is not set`);
  }
  // SET ON BOTH IMAGES on purpose: on the minimal one it names a binary that is
  // not there, and a tool that says "chromium is missing" is better than one
  // that quietly fetches 150MB into a container about to be thrown away.
  const at = containerfile.indexOf('ENV CHROME_BIN');
  const guard = containerfile.indexOf('if [ "$WITH_CHROMIUM" = "1" ]');
  assert.ok(at > guard, 'the driver hints are inside the conditional');
});

test('whether the browser keeps its own sandbox is measured, not assumed', () => {
  // Chromium's sandbox needs user namespaces, which a rootless container may or
  // may not give it, and the usual response is to reach for --no-sandbox and
  // stop thinking. The smoke job tries WITHOUT it first and says which way it
  // went — on the image we actually ship.
  const workflow = readFileSync(new URL('../.github/workflows/sandbox.yml', import.meta.url), 'utf8');
  const job = workflow.slice(workflow.indexOf('The browser variant starts'), workflow.indexOf('THE BUG THIS WHOLE JOB EXISTS FOR'));
  assert.ok(job.indexOf('--dump-dom') < job.indexOf('--no-sandbox'), 'it reaches for --no-sandbox first');
  // And it records the trade rather than hiding it: a page rendered without the
  // browser's sandbox is inside the session container, with the session's
  // credentials, and somebody should know that before pointing a fleet at it.
  // AND IT NAMES THE RUNTIME. This job runs under docker; a session runs under
  // rootless podman (`FLEETWRIGHT_PODMAN_BIN`), and the two differ on exactly the
  // thing being measured — seccomp defaults and user namespaces. Left unnamed,
  // this was a true answer about a container we do not ship into, presented as
  // the answer about the one we do.
  assert.match(job, /::warning::under docker, chromium needs --no-sandbox/);
  assert.match(job, /rootless podman and is probed separately by entrypoint\.sh/);
});

// The block entrypoint.sh runs on the real box, lifted out and executed here so
// this test is about behaviour rather than about the file containing a word.
// Its /etc/chromium.d, where Debian's wrapper reads flags from, is a directory
// of the test's own: the block is the file's, run against a scratch /etc.
function probe(bin) {
  const src = readFileSync(new URL('../sandbox/entrypoint.sh', import.meta.url), 'utf8');
  const from = src.indexOf('if command -v chromium');
  const to = src.indexOf('\nfi\n', from);
  assert.ok(from > 0 && to > from, 'the chromium probe is no longer where this test looks');
  const etc = mkdtempSync(join(tmpdir(), 'chromium.d-'));
  const block = src.slice(from, to + 4).replaceAll('/etc/chromium.d', etc);
  // PATH is REPLACED, not prepended: with the real /usr/bin/unshare still
  // reachable, the "no unshare" case silently found it and the test passed by
  // measuring the machine running the suite instead of the case it named.
  const out = execFileSync('sh', ['-c', `exec 2>&1; PATH=${bin}; ${block}\necho "FLAGS=[$CHROMIUM_FLAGS]"`], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const written = join(etc, 'zz-fleetwright-sandbox');
  return { out, wrapper: existsSync(written) ? readFileSync(written, 'utf8') : null };
}

/** Each name exits with its number, or runs its string as a script. */
function fakeBins(names) {
  const dir = mkdtempSync(join(tmpdir(), 'probe-'));
  for (const [name, code] of Object.entries(names)) {
    writeFileSync(join(dir, name), `#!/bin/sh\n${typeof code === 'string' ? code : `exit ${code}`}\n`, { mode: 0o755 });
  }
  return dir;
}

// Not root, unless a test says so: `id` is one of the stand-ins.
const user = 'echo 1000';

test('the browser keeps its sandbox where the box can give it one', () => {
  // A box whose kernel and runtime allow a user namespace: the flag is NOT set.
  // This is the case that made the probe worth writing — --no-sandbox as a
  // build-time default would have taken chromium's confinement away on every
  // host, including the ones that never needed it taken away.
  const { out, wrapper } = probe(fakeBins({ chromium: 0, unshare: 0, id: user }));
  assert.match(out, /FLAGS=\[\]/);
  assert.match(out, /keeps its own sandbox/);
  assert.equal(wrapper, null);
});

test('a session that is root runs the browser without its sandbox, and the wrapper is told so', () => {
  // Chromium will not start as root with its sandbox, on any box, and a
  // session is root. AND THE FLAG REACHES IT: Debian's /usr/bin/chromium
  // starts with CHROMIUM_FLAGS="" and reads /etc/chromium.d, so an exported
  // variable alone never did, and every `chromium` started by name on the
  // browser image refused to run as root.
  const { out, wrapper } = probe(fakeBins({ chromium: 0, unshare: 0, id: 'echo 0' }));
  assert.match(out, /FLAGS=\[--no-sandbox\]/);
  assert.match(out, /runs as root/);
  assert.match(out, /as confined as this session is, and no more/);
  assert.equal(wrapper, 'export CHROMIUM_FLAGS="$CHROMIUM_FLAGS --no-sandbox"\n');
});

test('a box with no user namespace is degraded out loud, not silently', () => {
  const { out, wrapper } = probe(fakeBins({ chromium: 0, unshare: 1, id: user }));
  assert.match(out, /FLAGS=\[--no-sandbox\]/);
  assert.match(wrapper ?? '', /--no-sandbox/);
  // SAID INTO THE SESSION LOG. The person reading a transcript later should not
  // have to work out which of the two happened.
  assert.match(out, /as confined as this session is, and no more/);
});

test('no way to ask is answered as no, and says so differently', () => {
  // Without unshare the question cannot be put, and "cannot tell" resolves to
  // the safe-for-function side — but with its own sentence, because "no user
  // namespace" and "no way to check" send somebody to different places.
  const { out } = probe(fakeBins({ chromium: 0, id: user }));
  assert.match(out, /FLAGS=\[--no-sandbox\]/);
  assert.match(out, /cannot be checked/);
});

test('a session with no browser is not told about browser sandboxes', () => {
  // The minimal image is the default and most sessions run on it. It gets no
  // CHROMIUM_FLAGS and no line in its log about a binary it does not have.
  const { out, wrapper } = probe(fakeBins({ unshare: 1, id: 'echo 0' }));
  assert.match(out, /FLAGS=\[\]/);
  assert.equal(wrapper, null);
  assert.doesNotMatch(out, /chromium/);
});

test('the Containerfile is checked by something before a builder sees it', () => {
  // `sandbox ... parses` in verify.sh meant entrypoint.sh and tool-shim.sh —
  // the two shell scripts beside it. Nothing looked at the file that actually
  // builds the image, so three bare `//` left by a converted comment block
  // reached main and failed four minutes into a build matrix:
  //
  //   Containerfile:141
  //   >>> //
  //   ERROR: dockerfile parse error on line 141: unknown instruction: //
  const verify = readFileSync(new URL('../scripts/verify.sh', import.meta.url), 'utf8');
  assert.match(verify, /check-containerfile\.mjs sandbox\/Containerfile/);
  assert.match(verify, /^printf 'container  \.\.\. '$/m);
});

test('the extra arguments are split like a command line, not on every space', async () => {
  const { splitArgs } = await import('../src/core/sandbox-args.js');
  assert.deepEqual(splitArgs(''), []);
  assert.deepEqual(splitArgs('  --dns=1.1.1.1   --network=slirp4netns '), ['--dns=1.1.1.1', '--network=slirp4netns']);
  // The two cases the naive split got wrong: a quoted value, and a path with a
  // space in it. Both reached podman as two arguments, and the unsafe-args
  // check saw the same two, so what was checked and what was meant disagreed.
  assert.deepEqual(splitArgs('--label="my session" -v "/srv/my code:/work"'), ['--label=my session', '-v', '/srv/my code:/work']);
  assert.deepEqual(splitArgs("-v '/srv/it''s:/work'"), ['-v', "/srv/its:/work"]);
  assert.deepEqual(splitArgs('-v /srv/my\\ code:/work'), ['-v', '/srv/my code:/work']);
  // And the refusal still sees the argument the operator meant.
  assert.equal(unsafeSandboxArgs(splitArgs('-v "/run/podman/podman.sock:/run/podman.sock"')).length, 1);
});
