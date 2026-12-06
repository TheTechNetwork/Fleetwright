// What a machine says its sessions can reach on the internet: the words, held
// in one place because four sides read them (docs/egress.md).
//
// THE BOX SAYS, THE COORDINATOR HOLDS IT TO ITS WORDS, THE PHONES DRAW IT. A
// hub works out its own limit (config.js resolveEgress) and reports it in
// health; the sidecar and the coordinator's registry each keep a value only
// when it is one of these words, and make anything else null; both phones
// decode it, strictly on iOS, and choose a row and a sentence for each word.
// A box that sent `"list"` or a number would otherwise blank a machine's page
// on every phone, or be read as something it did not say.
//
// NULL IS UNKNOWN, NEVER OPEN (C-5). A hub too old to report this says
// nothing, and a phone says "Unknown" and tells its person to update it. Only
// a hub that has the code says `open`, and it says why when that is not the
// operator's choice (`egressWhy`).
//
// SOME WORDS HERE NO HUB SAYS YET (`observe`, `admins`, `machines`). They are
// fixed with the rest so that every side holds the same list from the start,
// and a phone has its sentence ready before any machine sends one.
//
// NO IMPORTS, so the Worker bundles take this file, and so the host can read
// it without reaching for the protocol table.

/**
 * What a machine's sessions start with, as its health `egress` says:
 *
 *   allowlist  each session reaches only the sites allowed for it, through
 *              its person's proxy on a network of their own
 *   observe    through that proxy, with nothing refused yet, and what a list
 *              would refuse written down
 *   open       any site on the internet
 *   none       no container, so nothing on the machine limits a session
 *              (the sandbox off, or macOS)
 */
export const EGRESS_FACTS = Object.freeze(/** @type {const} */ (['allowlist', 'observe', 'open', 'none']));

/**
 * Where that mode came from (`egressSource`): the machine's environment
 * (FLEETWRIGHT_SANDBOX_EGRESS), its admins' setting, or the release's
 * default. A phone offers an admin the setting only where it is not the
 * environment's.
 */
export const EGRESS_SOURCES = Object.freeze(/** @type {const} */ (['env', 'admins', 'default']));

/**
 * Why a machine is `open` when nobody chose open (`egressWhy`), and null
 * beside anything else:
 *
 *   docker    it runs its containers with docker, and the limit needs podman
 *   args      its FLEETWRIGHT_SANDBOX_ARGS give sessions a network of their
 *             own, a route around the limit, and its operator let them
 *   machines  reserved: a machine the fleet starts cannot yet sit behind the
 *             proxy, if that is the answer the owner gives
 */
export const EGRESS_WHY = Object.freeze(/** @type {const} */ (['docker', 'args', 'machines']));

/**
 * What one session started with (a session's `egress`), the same four words
 * as the machine's. Kept beside them under its own name because the two can
 * differ, and the difference is what a phone says: a session started before
 * its machine was limited keeps what it started with until it restarts.
 */
export const EGRESS_SESSION_FACTS = EGRESS_FACTS;
