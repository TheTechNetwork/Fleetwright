// What is left here of the driver for machines rented from a sandbox
// provider, which this release does not include. The driver itself, and
// the rest of that work, is kept on the branch
// claude/intelligent-cori-0sfasc-e2b-later.
//
// ONE FUNCTION, KEPT FOR ONE IMPORTER: test/sandbox-coordinator.test.js
// names a template the way the driver did. That test belongs to the
// coordinator's layer, which reduces it to a box's own machines in the same
// round; this file goes when it stops importing it. Nothing on a box calls
// this.

import { createHash } from 'node:crypto';

/**
 * A UUID for a provider's template, as the driver made one, so a template
 * was an image id like any other.
 *
 * @param {string} provider @param {string} template
 */
export function sandboxImageId(provider, template) {
  const h = createHash('sha256').update(`sandbox\0${provider}\0${template}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
