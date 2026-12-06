// How this box's Podman runs what the hub asks of it, against containers of
// the smoke's own (src/core/runtime-smoke.js, which says what each check is
// and what it never touches). CI runs it in sandbox.yml on the session image,
// under rootless Podman, as the only proof that a session's port is reached
// through a helper with `--network container:` under `--userns=nomap`.
//
//   node scripts/runtime-smoke.mjs --runtime crun [--only port]
//   node scripts/runtime-smoke.mjs --runtime crun --only port --limits-if-granted
//
// The box's own settings say which image and which user namespace, as the
// hub reads them (FLEETWRIGHT_SANDBOX_IMAGE names one outright).
//
// --limits-if-granted: a helper is given a few processes and a little memory
// where the box limits its sessions, and a user whose cgroup controllers were
// not handed to it (a CI job's shell) cannot be given either. Podman is asked
// first; where it refuses, the checks run with no limit, as a box set to none
// runs its helpers, and the first line says so. Without it, a refusal fails.
//
// Exits 0 when every check passed, 1 when one failed, 2 when asked wrongly.
// NOT RUN ANYWHERE BUT CI: no machine this was written on has Podman.

import { loadConfig } from '../src/config.js';
import { podmanAsync, podmanAvailable } from '../src/core/podman.js';
import { sessionImage } from '../src/core/sandbox-variant.js';
import { usernsArgs } from '../src/core/sandbox-userns.js';
import { runtimeSmoke, SMOKE_CHECKS, SMOKE_RUNTIMES } from '../src/core/runtime-smoke.js';

/** @param {string} flag */
const valueOf = (flag) => {
  const at = process.argv.indexOf(flag);
  return at > 0 ? process.argv[at + 1] ?? '' : null;
};
const runtime = valueOf('--runtime') ?? 'crun';
const only = valueOf('--only');
if (!SMOKE_RUNTIMES.includes(runtime) || (only !== null && !SMOKE_CHECKS.includes(only))) {
  console.error(`usage: node scripts/runtime-smoke.mjs --runtime ${SMOKE_RUNTIMES.join('|')} [--only ${SMOKE_CHECKS.join('|')}] [--limits-if-granted]`);
  process.exit(2);
}

/** @param {string} mark @param {string} label */
const line = (mark, label) => console.log(`${mark}  ${label}`);

// A copy, because the limits come off it below where Podman will not set them.
const cfg = { ...loadConfig() };
if (!podmanAvailable(cfg)) {
  line('FAIL', `${cfg.podmanBin} is not on PATH, and every check here asks Podman`);
  process.exit(1);
}
if (process.argv.includes('--limits-if-granted') && (cfg.sandboxMemory || cfg.sandboxPidsLimit)) {
  const tried = await podmanAsync(cfg, ['run', '--rm', ...usernsArgs(cfg), '--pids-limit=16', '--memory=128m', '--entrypoint', 'true', sessionImage(cfg)], { timeout: 120_000 });
  // Under the older cgroups Podman starts the container and says the limits are ignored.
  if (tried.status !== 0 || /not supported|ignored/i.test(tried.stderr)) {
    Object.assign(cfg, { sandboxMemory: '', sandboxPidsLimit: '' });
    line('warn', `helpers run with no limit here: Podman would not set one for this user (${(tried.stderr || tried.stdout).trim().split('\n').pop()?.slice(0, 200) || 'it said nothing'})`);
  }
}

const { ok } = await runtimeSmoke(cfg, { runtime, only, say: (l) => line(l.mark, l.label) });
process.exit(ok ? 0 : 1);
