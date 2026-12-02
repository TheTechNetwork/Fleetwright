package network.thetech.fleetwright

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * A box on a Mac, read from its health and decided on: the `platform` block
 * of the macOS box contract.
 *
 * WHAT IS PINNED: that no block, and a block with nothing in the box's own
 * words, read as null, and that a field the box did not say in its words is
 * null and never available, unavailable, true or false (C-5); that the Mac's
 * sandbox line is said only where the box says it is a Mac and has no
 * sandbox, by either of its two ways of saying so; that only the word
 * "unavailable" takes System upgrades, Reboot or the Session image away; and that Apply update
 * asks for the restart on a box with no block, as before, and on a box with
 * one only where it says it restarts itself. Where each is drawn, and that
 * the words are the iPhone's, is read by test/mac-box-android-in-apps.test.js.
 */
class MacBoxTest {

    private val mac = """{"os":"darwin","service":"launchd","selfRestart":true,"autoRevert":true,
        "sandbox":"unavailable","systemUpgrades":"unavailable","reboot":"unavailable"}"""

    private fun platform(json: String) = parsePlatform(JSONObject(json))

    private fun host(platform: Fleet.Platform?, sandboxedWhy: String? = null, sandboxedAlso: List<String> = emptyList()) =
        Fleet.FleetHost(
            hostId = "mac-mini",
            state = "healthy",
            reason = null,
            loggedIn = null,
            accountEmail = null,
            accountPlan = null,
            accountOrg = null,
            version = null,
            behind = null,
            systemUpdates = null,
            rebootRequired = false,
            sandboxed = false,
            sandboxedWhy = sandboxedWhy,
            sandboxedAlso = sandboxedAlso,
            platform = platform,
        )

    @Test
    fun noBlockIsCannotTell() {
        assertNull(parsePlatform(null))
        assertNull(platform("{}"))
        // Nothing in the box's words is the same as nothing at all.
        assertNull(platform("""{"os":"windows","reboot":"maybe","selfRestart":"true","sandbox":null}"""))
    }

    @Test
    fun aMacIsReadInItsOwnWords() {
        assertEquals(
            Fleet.Platform(
                os = "darwin",
                service = "launchd",
                selfRestart = true,
                autoRevert = true,
                sandbox = "unavailable",
                systemUpgrades = "unavailable",
                reboot = "unavailable",
            ),
            platform(mac),
        )
    }

    @Test
    fun aFieldNotInTheBoxsWordsIsLeftOutNotDefaulted() {
        val p = platform("""{"os":"darwin","selfRestart":"yes","autoRevert":null,"reboot":"off","systemUpgrades":"available"}""")
        assertEquals(Fleet.Platform(os = "darwin", systemUpgrades = "available"), p)
    }

    @Test
    fun theSandboxLineIsSaidOnlyOnAMacThatSaysItHasNone() {
        val said = "This Mac runs sessions without a sandbox, so only its admins can start them here."
        assertEquals(said, host(platform(mac)).macSandboxLine)
        // The reason code alone, from a Mac whose block says nothing of a sandbox.
        assertEquals(said, host(Fleet.Platform(os = "darwin"), sandboxedWhy = "platform").macSandboxLine)
        assertEquals(said, host(Fleet.Platform(os = "darwin"), sandboxedWhy = "userns_root", sandboxedAlso = listOf("platform")).macSandboxLine)
        // Not a Mac, or not said to be one: never called one.
        assertNull(host(null, sandboxedWhy = "platform").macSandboxLine)
        assertNull(host(Fleet.Platform(os = "linux", sandbox = "unavailable")).macSandboxLine)
        assertNull(host(Fleet.Platform(os = "darwin", sandbox = "available"), sandboxedWhy = "off").macSandboxLine)
    }

    @Test
    fun onlyUnavailableTakesUpgradesAndRebootAway() {
        val m = host(platform(mac))
        assertTrue(m.systemUpgradesUnavailable)
        assertTrue(m.rebootUnavailable)
        assertTrue(m.onMac)
        for (h in listOf(host(null), host(Fleet.Platform(os = "darwin")), host(Fleet.Platform(os = "linux", systemUpgrades = "available", reboot = "available")))) {
            assertFalse(h.systemUpgradesUnavailable)
            assertFalse(h.rebootUnavailable)
        }
        assertEquals("Not available on macOS.", MacWords.NOT_AVAILABLE)
    }

    @Test
    fun onlyNoSandboxHidesTheSessionImage() {
        assertTrue(host(platform(mac)).sandboxUnavailable)
        // No block, a block that does not say, and a sandbox that is there:
        // the Session image section as before.
        for (p in listOf(null, Fleet.Platform(os = "darwin"), Fleet.Platform(os = "linux", sandbox = "available"))) {
            assertFalse(host(p).sandboxUnavailable)
        }
        // The reason code alone is not the block's word, and keeps it.
        assertFalse(host(Fleet.Platform(os = "darwin"), sandboxedWhy = "platform").sandboxUnavailable)
    }

    @Test
    fun applyUpdateRestartsWhereTheBoxSaysItCanAndOnAnOlderBoxAsBefore() {
        assertTrue(host(null).restartsToApply)
        assertTrue(host(Fleet.Platform(os = "darwin", selfRestart = true)).restartsToApply)
        assertFalse(host(Fleet.Platform(os = "darwin", selfRestart = false)).restartsToApply)
        // A block that does not say is not a box that said yes.
        assertFalse(host(Fleet.Platform(os = "darwin")).restartsToApply)
    }
}
