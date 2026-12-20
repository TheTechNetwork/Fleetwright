// A clock a test can move in a program it started, loaded with `--import`
// at the process boundary, so the program runs unchanged and offers no way
// in of its own (.claude/skills/test-audit, "a production seam").
//
//   node --import ./test/helpers/clock-file.mjs program.mjs
//
// FLEETWRIGHT_TEST_CLOCK_FILE names a file holding milliseconds, which
// `Date.now()` is ahead of the real clock by, read on every call; with no
// file, or one that does not hold a number, the clock is the real one.
// `new Date()` is left alone: it is what a program reports, not what it
// counts time with.
import { readFileSync } from 'node:fs';

const file = process.env.FLEETWRIGHT_TEST_CLOCK_FILE;
if (file) {
  const real = Date.now.bind(Date);
  Date.now = () => {
    let ahead = 0;
    try {
      ahead = Number(readFileSync(file, 'utf8')) || 0;
    } catch {
      // No file yet: the real clock.
    }
    return real() + ahead;
  };
}
