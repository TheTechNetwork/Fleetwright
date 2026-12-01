package network.thetech.fleetwright

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * The packages apt keeps back, read from the host's JSON and said as words.
 *
 * WHAT IS PINNED: that a host which could not tell reads as null and is said
 * as nothing, never as none held (C-5); that a plan which could not be
 * confirmed (no valid id, or nothing in it) is no plan, so no button (C-2);
 * and the line and the confirmation's upgrade lines, word for word. Where
 * they are drawn is read by test/held-packages-android-in-apps.test.js.
 */
class HeldPackagesTest {

    private fun system(json: String) = JSONObject(json)

    @Test
    fun cannotTellIsNotNone() {
        assertNull(parseHeld(null))
        assertNull(parseHeld(system("""{"pending":true}""")))
        assertNull(parseHeld(system("""{"held":null}""")))
        assertEquals(emptyList<Fleet.HeldPackage>(), parseHeld(system("""{"held":[]}""")))
        // Neither is said as a line.
        assertNull(HeldWords.line(null))
        assertNull(HeldWords.line(emptyList()))
    }

    @Test
    fun heldPackagesAreReadAndNamelessOnesDropped() {
        val held = parseHeld(system("""{"held":[{"name":"rpd-applications","from":"1.2","to":"1.3"},{"name":""},{"from":"1"}]}"""))
        assertEquals(listOf(Fleet.HeldPackage("rpd-applications", "1.2", "1.3")), held)
    }

    @Test
    fun theLineSaysWhichAndWhy() {
        assertEquals(
            "Held back: rpd-applications. Apply system upgrade leaves it, because upgrading it adds or removes other packages.",
            HeldWords.line(listOf(Fleet.HeldPackage("rpd-applications", "1.2", "1.3"))),
        )
        assertEquals(
            "Held back: rpd-applications, rpd-wayland. Apply system upgrade leaves them, because upgrading them adds or removes other packages.",
            HeldWords.line(listOf(Fleet.HeldPackage("rpd-applications", null, null), Fleet.HeldPackage("rpd-wayland", null, null))),
        )
    }

    @Test
    fun aPlanIsReadWithEveryLineItHas() {
        val plan = parseHeldPlan(
            JSONObject(
                """{"id":"0123456789abcdef",
                   "upgrade":[{"name":"rpd-applications","from":"1.2","to":"1.3"}],
                   "install":[{"name":"labwc","to":"0.8"}],
                   "remove":[{"name":"lxpanel","from":"0.10"}]}""",
            ),
        )
        assertEquals(
            Fleet.HeldPlan(
                id = "0123456789abcdef",
                install = listOf(Fleet.HeldStep("labwc", null, "0.8")),
                upgrade = listOf(Fleet.HeldStep("rpd-applications", "1.2", "1.3")),
                remove = listOf(Fleet.HeldStep("lxpanel", "0.10", null)),
            ),
            plan,
        )
    }

    @Test
    fun aPlanThatCannotBeConfirmedIsNoPlan() {
        assertNull(parseHeldPlan(null))
        // The host would refuse any id but its own 16 hex characters.
        assertNull(parseHeldPlan(JSONObject("""{"id":"not-a-plan","upgrade":[{"name":"a","from":"1","to":"2"}]}""")))
        assertNull(parseHeldPlan(JSONObject("""{"upgrade":[{"name":"a","from":"1","to":"2"}]}""")))
        // Nothing to say yes to.
        assertNull(parseHeldPlan(JSONObject("""{"id":"0123456789abcdef","upgrade":[],"install":[],"remove":[]}""")))
    }

    @Test
    fun anUpgradeLineIsTheNameThenFromAndTo() {
        assertEquals("rpd-applications 1.2 → 1.3", HeldWords.upgradeLine(Fleet.HeldStep("rpd-applications", "1.2", "1.3")))
        assertEquals("rpd-applications → 1.3", HeldWords.upgradeLine(Fleet.HeldStep("rpd-applications", null, "1.3")))
        assertEquals("rpd-applications", HeldWords.upgradeLine(Fleet.HeldStep("rpd-applications", null, null)))
    }
}
