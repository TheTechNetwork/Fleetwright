// Which GitHub organizations a fleet of its own mints runner tokens into
// (Eli's decision 4, 12 December 2026; CONTRACT-T §3.5; docs/tenancy.md
// "GitHub organizations"), as the coordinator keeps its own copy of the
// list and says its refusals.
//
// THE FLEET'S OWN ADMINS SET IT, not the operator, and the PROOF IS THE
// MINTER'S (src/fleet/minter/org-proof.js): the phone seals a fresh GitHub
// sign-in to the minter's key, the coordinator relays it unopened, and the
// minter checks it and writes the list. The coordinator keeps a copy of what
// the minter took, to show the admins and the operator.

export { ORG_TEXT, orgName } from '../minter/org-proof.js';

/**
 * The most organizations a fleet's own record of its list holds, as the
 * minter holds at most this many for a fleet (minter/answer.js,
 * MAX_FLEET_OWNERS): the record is a copy of what the minter took.
 */
export const MAX_MIRRORED_ORGS = 32;
