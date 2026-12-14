// AN IDLE BOX, for a test that starts, resumes or restores a real session and
// is not asking about room.
//
// SessionManager asks the machine it runs on before every launch
// (src/core/sessions.js, `machine`; src/core/capacity.js): a load per core
// over the limit, or too little memory, and the start is refused, "Too busy
// for another session". Left alone, that machine is the one running the
// tests. A GitHub runner under the whole suite reached a load of 6.6 on 4
// cores, and tests about a task's words or a runner's Remote Control failed
// on a refusal that had nothing to do with them (PR #2121, test (node 24)).
//
// So such a test says what the box has: plenty of memory and no load. A test
// whose question IS room sets its own numbers (test/capacity.test.js) and
// does not use this. test/egress.test.js replaces capacity() whole instead,
// and needs to: its panes outlive each test on one tmux server, every live
// one counts against the ceiling, and an idle machine alone left its later
// starts at "the session limit this box sets (8/8)".

const GB = 1024 ** 3;

/**
 * What `SessionManager.machine` reads, for a box with 64GB available, a load
 * of 0 and 8 cores: room for any start a test makes, under the ceiling the
 * test's own config sets.
 * @returns {{ freeMemBytes: () => number, load1: () => number, cpus: () => number }}
 */
export function idleMachine() {
  return { freeMemBytes: () => 64 * GB, load1: () => 0, cpus: () => 8 };
}
