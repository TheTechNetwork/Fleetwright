package network.thetech.fleetwright

import org.json.JSONObject

/**
 * Adding Fleetwright's reconnect watchdog to a Xen Orchestra that predates it:
 * the half that is arithmetic and words, kept apart from the screen so a JVM
 * test can run it, as XoDeploy is for an install. docs/hypervisors.md, "When
 * Xen Orchestra loses a pool"; the machine's half is the `watchdog` phase in
 * src/fleet/host/xo-setup.js and src/fleet/host/xo-watchdog.js.
 *
 * WHY THROUGH THE POOL MASTER. Xen Orchestra's API can load a plugin and
 * cannot install one, and one Fleetwright installed has no login. What does
 * reach inside it is the pool master that runs its VM, with its root
 * password: the VM is shut down, its disk opened on the pool master, the
 * watchdog put in, and the VM started again.
 *
 * WHAT THE PHONE HAS TO GET RIGHT is an install's first half (XoDeploy), with
 * names of its own:
 *
 *   1. The pool master's SSH host key is shown and compared before anything
 *      is begun, and `watchdog` is pinned to its SHA-256 in hex.
 *   2. The machine signs the job's key under this job's own context
 *      (`xowatchdog-key`), which this checks ([signingInput]): an install's
 *      key, or a setup's, does not pass, so a key made for one can never be
 *      sent a root password for the other.
 *   3. The root password is sealed under this job's own binding ([aad]), so
 *      a root password sealed for this is never opened as an install's, which
 *      would also make a VM. Beside it goes where Xen Orchestra answers, the
 *      address the machine finds its VM by. Nothing is handed back, so there
 *      is no reply key.
 */
internal object XoWatchdog {

    /** What the sealed message names as its purpose, what `can` holds, and what progress says it is. */
    const val PURPOSE = "watchdog"

    /**
     * Its steps, in XOWATCHDOG_STEPS order (src/fleet/protocol/intents.js),
     * each with the words this app says for it: the host's own (STEP_WORDS in
     * xo-setup.js). `reach` is an install's first step, said the same.
     */
    val STEPS: List<Pair<String, String>> = listOf(
        "reach" to "Reaching the pool master",
        "find" to "Finding Xen Orchestra’s VM",
        "stop" to "Shutting it down",
        "add" to "Adding the watchdog to its disk",
        "start" to "Starting it again",
    )

    /** The words for one of its steps, or null for a key that is not one. */
    fun words(phase: String?): String? = STEPS.firstOrNull { it.first == phase }?.second

    fun stepWords(phase: String?, step: Int, of: Int): String {
        if (phase == "done") return "Done"
        words(phase)?.let { return it }
        val n = (step + 1).coerceIn(1, maxOf(of, 1))
        return "Step $n of ${maxOf(of, 1)}"
    }

    /** The ongoing notification's title, and the screen's once it ends: the coordinator's words (WATCHDOG_TITLES in core.js). */
    fun title(state: String): String = when (state) {
        "done" -> "Watchdog added"
        "failed" -> "The watchdog was not added"
        "cancelled" -> "Adding the watchdog cancelled"
        else -> "Adding the reconnect watchdog"
    }

    /** What it does and when to add it, in one line each; how it gets in is what the rest of the screen asks for. The same words as iOS (WatchdogWords.intro). */
    const val INTRO = "Reconnects lost pools automatically. Add it if Fleetwright didn’t install this Xen Orchestra."

    /** Where the pool master is typed: filled in from an install’s record or from setup’s read of the pool, or said in one line. */
    fun whereHint(filled: Filled?): String = when (filled) {
        Filled.Install -> "Filled in from when Fleetwright installed this Xen Orchestra."
        is Filled.Pool -> "Filled in from the pool’s master, as Xen Orchestra named it." +
            (if (filled.also.isEmpty()) "" else " It also answers on ${filled.also.joinToString(", ")}.")
        null -> "The host that runs Xen Orchestra’s VM, or its pool’s master."
    }

    /** Where the address in the field came from: the one an install began with, or the first setup read off the pool for its master. */
    sealed interface Filled {
        object Install : Filled
        data class Pool(val also: List<String>) : Filled
    }

    fun filled(installed: String?, read: List<String>): Filled? = when {
        installed != null -> Filled.Install
        read.isNotEmpty() -> Filled.Pool(read.drop(1))
        else -> null
    }

    /**
     * Said when the address typed is Xen Orchestra's own. A machine that
     * finds Xen Orchestra at an address does not look for SSH there, so every
     * machine came back with nothing to say about SSH, and the sheet read
     * that as machines needing an update: the wrong cause and the wrong fix,
     * for the address a person is most likely to type here.
     */
    fun isXo(address: String): String =
        "$address is Xen Orchestra itself. Enter the pool master’s address: the XCP-ng host its VM runs on."

    /** Why no machine is offered: [isXo] when Xen Orchestra answered and no machine reached SSH, otherwise an install's words (XoDeploy.nobody). */
    fun nobody(probes: List<Fleet.Probe>, address: String): String? =
        if (probes.none { it.ssh?.reachable == true } && probes.any { it.xo == true }) isXo(address) else XoDeploy.nobody(probes, address)

    /**
     * What will happen, said before the root password is asked for, because
     * it takes Xen Orchestra away for a while and the person should choose
     * when. [xo] is where this pool's Xen Orchestra answers.
     */
    fun whatHappens(xo: String): String = "Xen Orchestra at $xo goes offline for 1 to 2 minutes."

    /**
     * What a machine that says `watchdog-unprotect` in `begin`'s `can` does
     * with a VM whose "Protect from accidental shutdown" is on: lifted for
     * the add, and put back as it was. Said only for that machine, since an
     * older one stops at the shutdown instead (C-5). The same sentence on
     * iOS (WatchdogWords.unprotect).
     */
    const val UNPROTECT = "If its VM is protected from shutdown, that is turned off for this and turned back on after."

    /** Whether the machine that began this job lifts a protected VM's block and puts it back. */
    fun unprotects(setup: Fleet.Setup): Boolean = "watchdog-unprotect" in setup.can

    /** The footer says the result; the custody is behind the disclosure. */
    const val PASSWORD_FOOTER = "Used once and not stored."
    fun custody(host: String): String =
        "The root password signs in to the pool master over SSH once, and $host forgets it as soon as it has. " +
            "It is encrypted on this phone so that only $host can read it."

    /** What one machine found over SSH, in an install's words: the job reaches the pool master with the same tools (XoDeploy.describe). */
    fun describe(probe: Fleet.Probe): String = XoDeploy.describe(probe)

    /**
     * The bytes the machine signed for this job: its own context, then the
     * four values as canonical JSON, keys sorted (src/fleet/crypto.js
     * `signingInput`). Every value is held to its own shape first, and none
     * of those shapes can hold a quote or a backslash, so writing the JSON by
     * hand is safe.
     */
    fun signingInput(address: String, job: String, key: String, pin: String): ByteArray {
        require(XoSetup.ADDRESS_RE.matches(address)) { "not a pool master address" }
        require(XoSetup.JOB_RE.matches(job)) { "not a setup job" }
        require(Seal.KEY_RE.matches(key)) { "not a P-256 public key" }
        require(XoSetup.PIN_RE.matches(pin)) { "not a host key's SHA-256" }
        return "agent-fleet/v1/xowatchdog-key\n{\"address\":\"$address\",\"job\":\"$job\",\"key\":\"$key\",\"pin\":\"$pin\"}"
            .toByteArray(Charsets.UTF_8)
    }

    /** What the root password is sealed under (xowatchdogAad in src/fleet/seal.js): the pool master's address, as begun. */
    fun aad(job: String, address: String): String = "fleetwright-xowatchdog/v1:$job:$address"

    /**
     * The root password and where Xen Orchestra answers, sealed to the job's
     * key, as the one string `run` carries. [address] is the pool master's,
     * as the job was begun; [xoAddress] is the one this phone keeps the pool
     * under. Built and returned rather than kept: the caller clears the
     * field the moment this returns.
     */
    fun sealRoot(key: String, job: String, address: String, rootPassword: String, xoAddress: String): String {
        val payload = JSONObject()
            .put("v", 1)
            .put("purpose", PURPOSE)
            .put("root", JSONObject().put("password", rootPassword))
            .put("xo", JSONObject().put("address", xoAddress))
        val sealed = Seal.seal(key, aad(job, address), payload)
        return "${sealed.getString("epk")}.${sealed.getString("iv")}.${sealed.getString("ct")}"
    }
}
