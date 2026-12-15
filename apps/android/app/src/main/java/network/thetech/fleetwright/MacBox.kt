package network.thetech.fleetwright

import org.json.JSONObject

// A FLEETWRIGHT BOX ON A MAC, as this phone reads and says it.
//
// A Mac runs the box as a LaunchDaemon and serves sessions like any other
// machine, with three things a Linux box has and it does not: a sandbox
// (podman on a Mac is a Linux machine of its own, with no Xcode in it),
// system upgrades from the fleet (its updates are installed on the Mac), and
// a reboot from the fleet (FileVault leaves a Mac rebooted with nobody there
// at its unlock screen). The box says so in its health, `platform`, and the
// coordinator holds that block to its words (registry.js platformShape) and
// refuses a reboot or upgrade it says it has not got (core.js cannotFromHere,
// `platform_unavailable`). This file is the phone's half: reading the block,
// and the words. Where they are drawn is MachinesScreen.kt, and both are
// read by test/mac-box-android-in-apps.test.js.
//
// The words are the contract's, the same on both phones, and the iPhone's
// test holds the same strings.

/**
 * `health.platform`, keeping CANNOT TELL apart from every answer.
 *
 * Null for no block, and for a block with no field this phone recognises:
 * that is a box older than the Mac, and nothing about it changes. Inside a
 * block, a field is kept only as one of the box's own words, and anything
 * else, a missing key, a JSON null, a word from a later box, is left null
 * rather than read as available, unavailable, true or false (C-5). The same
 * rule as the coordinator's, so the two never disagree about a field.
 */
fun parsePlatform(p: JSONObject?): Fleet.Platform? {
    if (p == null) return null
    // optString makes "" of a missing key and "null" of a JSON null, and
    // neither is one of the words.
    fun word(key: String, words: Set<String>): String? = p.optString(key).takeIf { it in words }
    // The value's own type, not optBoolean, which reads a missing key as
    // false and the string "true" as true: answers the box never gave.
    fun flag(key: String): Boolean? = p.opt(key) as? Boolean
    val read = Fleet.Platform(
        os = word("os", setOf("linux", "darwin")),
        service = word("service", setOf("systemd", "launchd", "none")),
        selfRestart = flag("selfRestart"),
        autoRevert = flag("autoRevert"),
        sandbox = word("sandbox", ABILITY),
        systemUpgrades = word("systemUpgrades", ABILITY),
        reboot = word("reboot", ABILITY),
        kvm = word("kvm", ABILITY),
        kvmWhy = word("kvmWhy", setOf("platform", "no_cpu", "no_module", "no_access", "no_vm")),
    )
    return read.takeIf { it != Fleet.Platform() }
}

private val ABILITY = setOf("available", "unavailable")

/** The words, once, so the page and the tests read the same ones. The same as iOS. */
object MacWords {
    /**
     * The machine page's sandbox line on a Mac ([Fleet.FleetHost.macSandboxLine]).
     * No way on, because there is none: nothing set on a Mac gives it a sandbox.
     */
    const val NO_SANDBOX = "This Mac runs sessions without a sandbox, so only its admins can start them here."

    /** In place of the System upgrades and Reboot controls on a Mac, and of the line that would turn them on. */
    const val NOT_AVAILABLE = "Not available on macOS."

    /**
     * Add a machine: which machines a pairing code is for, and on a Mac who
     * runs the line. The line beside it says "as root", which is true on
     * Linux and not on a Mac, where a box installed from a root shell runs as
     * root. It asks for sudo, so a standard account cannot run it: an
     * administrator does, and a box meant to run as a standard account is
     * named under "Account on the machine" on the same page, which the line
     * then carries as FLEETWRIGHT_USER.
     *
     * HOMEBREW IS NO LONGER A STEP FIRST. On a Mac without it, with somebody
     * at the keyboard, the installer offers to install it, from a copy of
     * Homebrew's installer pinned and checked against a digest, run as the
     * administrator and never as root (install.sh, offer_homebrew). The
     * sentence says what happens, not the mechanism. It is true only once the
     * installer that bootstrap fetches has the offer, which is why the host's
     * pull request merges and is released before this one.
     */
    const val ADD_A_MACHINE = "Linux or macOS. On a Mac, run it from an administrator account, not a root shell. It installs Homebrew if the Mac has none."
}
