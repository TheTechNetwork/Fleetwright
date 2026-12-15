package network.thetech.fleetwright

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * A join token as this phone checks and shows one (JoinToken).
 *
 * WHAT IS PINNED: which values are a token and which names a machine may
 * take; that an install command is shown only when it carries the token as
 * an environment variable and nowhere else; and that the cloud-init made from
 * the command is the coordinator's own document, byte for byte
 * (src/fleet/coordinator/join-tokens.js, joinCloudConfig). The same cases as
 * JoinTokenTests.swift. Where the words are drawn is
 * test/join-token-android-in-apps.test.js's.
 */
class JoinTokenTest {

    private val token = "fwj_0a0a0a0a0a0a_" + "5c".repeat(24)

    @Test
    fun theTokenShapeIsTheCoordinators() {
        assertTrue(JoinToken.isToken(token))
        for (not in listOf("123456", token + "0", token.uppercase(), "fwt_0a0a0a0a0a0a_" + "5c".repeat(24), "", " $token")) {
            assertFalse(not, JoinToken.isToken(not))
        }
    }

    @Test
    fun aNameIsOfferedTheButtonOnlyWhenTheFleetWouldTakeIt() {
        for (good in listOf("build-3", "pi", "a.b_c-d", "3d-printer", "a".repeat(64), " build-3 ")) {
            assertNull(good, JoinToken.nameProblem(good))
            assertTrue(good, JoinToken.canMake(good))
        }
        for (bad in listOf("-x", ".x", "a b", "a;b", "é", "a".repeat(65))) {
            assertEquals(bad, JoinToken.NAME_PROBLEM, JoinToken.nameProblem(bad))
            assertFalse(bad, JoinToken.canMake(bad))
        }
        // Blank is not a refusal out loud; the button just waits for a name.
        assertNull(JoinToken.nameProblem("  "))
        assertFalse(JoinToken.canMake("  "))
    }

    @Test
    fun theInstallCommandIsShownOnlyWithTheTokenInItsEnvironment() {
        val line = "curl -fsSL https://fleet.example/install | sudo FLEETWRIGHT_HOST_ID=build-3 FLEETWRIGHT_JOIN_TOKEN=$token /bin/sh"
        assertEquals(line, JoinToken.checkedInstall(line, token))
        for (leaky in listOf(
            "curl -fsSL https://fleet.example/install?token=$token | sudo FLEETWRIGHT_JOIN_TOKEN=$token /bin/sh",
            "curl -fsSL https://fleet.example/install | sudo FLEETWRIGHT_JOIN_TOKEN=$token /bin/sh; echo $token",
            "curl -fsSL https://fleet.example/install | sudo FLEETWRIGHT_ENROL_PIN=$token /bin/sh",
            "curl -fsSL https://fleet.example/install | sudo /bin/sh",
        )) {
            assertNull(leaky, JoinToken.checkedInstall(leaky, token))
        }
        assertNull(JoinToken.checkedInstall(null, token))
    }

    @Test
    fun theCloudInitIsTheCoordinatorsDocument() {
        val line = "curl -fsSL https://fleet.example/install | sudo FLEETWRIGHT_USER=fleetbox FLEETWRIGHT_HOST_ID=build-3 FLEETWRIGHT_JOIN_TOKEN=$token /bin/sh"
        val expected = "#cloud-config\nruncmd:\n  - 'curl -fsSL https://fleet.example/install | FLEETWRIGHT_USER=fleetbox FLEETWRIGHT_HOST_ID=build-3 FLEETWRIGHT_JOIN_TOKEN=$token /bin/sh'\n"
        assertEquals(expected, JoinToken.cloudInitFromInstall(line))
        // The reply's own is used when it is one, and made from the command otherwise.
        assertEquals(expected, JoinToken.cloudInit(expected, line, token))
        assertEquals(expected, JoinToken.cloudInit(null, line, token))
        assertEquals(expected, JoinToken.cloudInit("runcmd: []", line, token))
        // No command, or one with a quote in it: no document.
        assertNull(JoinToken.cloudInit(null, null, token))
        assertNull(JoinToken.cloudInitFromInstall("curl -fsSL 'x' | sudo /bin/sh"))
    }

    @Test
    fun theWarningNamesTheMachineAndTheTime() {
        assertEquals(
            "Anyone with this can add a machine named build-3 to your fleet until 16 Dec 2026, 09:00. Put it in that one machine's setup, never in an image others start from.",
            JoinToken.warning("build-3", "16 Dec 2026, 09:00"),
        )
        assertEquals(listOf(1, 24, 168), JoinToken.LIVES.map { it.hours })
        assertEquals(24, JoinToken.DEFAULT_HOURS)
    }
}
