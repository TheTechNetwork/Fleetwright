#!/usr/bin/env node
// The egress probe a box runs (`fleetwright doctor --egress`), run on a CI
// runner's rootless Podman. docs/egress.md, "What is measured".
//
// WHY THIS EXISTS. The limit on where a session may reach is a claim about
// what podman does with an internal network, a proxy on two networks and a
// container's capabilities, and the tests in this repository can only show
// what podman is asked (test/egress.test.js, test/egress-probe.test.js). The
// runner is the one real Podman this repository has, so the probe that a
// box's operator runs is run here, on every change to the code it measures,
// through the same module and with the same lines, and those lines are what
// docs/security.md quotes for G9 and G16. Round 3's lines are among them:
// a list read again by a running proxy (SIGHUP, delivered by `podman kill`
// to a proxy that holds no capability), a removed site's tunnel closed, and
// observe letting an unlisted site through and printing it in its tally.
//
// WHAT IT IS NOT: a box. GitHub's Ubuntu runner, not Debian under systemd; no
// person's sign-in, no Claude Code session, no Remote Control. Those are seen
// on a box (docs/egress.md, the operator's steps).
//
// A RUNNER'S CONFIGURATION, built here rather than read from an env file: the
// sandbox on, the limit asked for, a state directory of its own, and the
// session image the job before this loaded into podman. The proxy image is
// built from this checkout's sandbox/egress/Containerfile, as a box builds
// it, the first time it is asked for.
//
//   node scripts/egress-smoke.mjs --image localhost/fleetwright-session:engines-smoke
//
// Prints every line, and exits 1 on any FAIL.

import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { formatProbeLine, probeEgress } from '../src/core/egress-probe.js';

const argv = process.argv.slice(2);
const at = argv.indexOf('--image');
const image = at >= 0 ? argv[at + 1] ?? '' : '';
if (!image) {
  console.error('egress-smoke: name the session image to run: --image <name>');
  process.exit(2);
}

const state = mkdtempSync(path.join(os.tmpdir(), 'fleetwright-egress-smoke-'));
const cfg = loadConfig({
  ...process.env,
  FLEETWRIGHT_STATE_DIR: state,
  FLEETWRIGHT_SANDBOX: '1',
  FLEETWRIGHT_SANDBOX_EGRESS: 'allowlist',
  FLEETWRIGHT_SANDBOX_IMAGE: image,
});
let ok = false;
try {
  // Every line of how the networks looked, failed or not: a runner's log is
  // the only place its networks can be seen.
  const probed = await probeEgress(cfg, { image, diagnose: true });
  for (const line of probed.lines) console.log(formatProbeLine(line));
  ok = probed.ok;
} finally {
  rmSync(state, { recursive: true, force: true });
}
process.exit(ok ? 0 : 1);
