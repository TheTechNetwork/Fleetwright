package network.thetech.fleetwright

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * A machine's Engines section, row by row (machineEngineRows), from what the
 * machine reported (protocol 25, docs/engines.md).
 *
 * WHAT IS PINNED is the word a person reads on each row, and where a switch
 * or the image with engines is offered: never on a row where it would do
 * nothing (C-2), and nothing but Unknown where the machine did not say
 * (C-5). test/engines-android-in-apps.test.js holds the words to the source;
 * this runs them.
 */
class MachineEnginesTest {

    private fun machine(
        engines: List<String>? = listOf("claude-code"),
        image: List<String>? = emptyList(),
        off: List<String>? = emptyList(),
        providers: List<String> = emptyList(),
        providersOff: List<String>? = emptyList(),
    ) = Fleet.FleetHost(
        hostId = "ops-box",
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
        sandboxed = true,
        engines = engines,
        enginesImage = image,
        enginesOff = off,
        apiProviders = providers,
        apiProvidersOff = providersOff,
        protocol = ENGINES_PROTOCOL,
    )

    private fun rows(host: Fleet.FleetHost, switchable: Boolean = true, variant: String? = "minimal") =
        machineEngineRows(host, variant, switchable).associateBy { it.id }

    @Test
    fun aMachineThatDidNotSayWhatItRunsIsUnknownOnEveryRow() {
        val all = machineEngineRows(machine(engines = null), "minimal", true)
        assertEquals(listOf("claude-code", "codex", "opencode", "openrouter", "ai-gateway"), all.map { it.id })
        all.forEach { row ->
            assertEquals(MachineEngineWords.UNKNOWN, row.state)
            assertNull(row.on)
            assertEquals(false, row.useImage)
        }
    }

    @Test
    fun anImageWithoutEnginesOffersTheImageWithEnginesOnlyWhereItMayBeSwitched() {
        val got = rows(machine())
        assertEquals(MachineEngineWords.RUNS, got.getValue("claude-code").state)
        assertEquals(MachineEngineWords.NOT_IN_IMAGE, got.getValue("codex").state)
        assertEquals(true, got.getValue("codex").useImage)
        assertNull(got.getValue("codex").on)
        // A provider says why OpenCode does not run, with nothing to press.
        assertEquals(MachineEngineWords.NOT_IN_IMAGE, got.getValue("openrouter").state)
        assertEquals(false, got.getValue("openrouter").useImage)
        assertEquals(false, rows(machine(), switchable = false).getValue("codex").useImage)
    }

    @Test
    fun whatRunsAndWhatTheMachineTurnedOffHaveASwitchAndNothingElseDoes() {
        val got = rows(
            machine(
                engines = listOf("claude-code", "codex"),
                image = listOf("codex", "opencode"),
                off = listOf("opencode"),
                providers = emptyList(),
                providersOff = listOf("openrouter"),
            ),
        )
        assertEquals(MachineEngineWords.RUNS to true, got.getValue("codex").let { it.state to it.on })
        assertEquals(MachineEngineWords.TURNED_OFF to false, got.getValue("opencode").let { it.state to it.on })
        assertEquals(MachineEngineWords.TURNED_OFF to false, got.getValue("openrouter").let { it.state to it.on })
        // Off with OpenCode, and not by its own switch: no switch.
        assertEquals(MachineEngineWords.TURNED_OFF to null, got.getValue("ai-gateway").let { it.state to it.on })
        // Claude Code runs on every machine and is not turned off from here.
        assertNull(got.getValue("claude-code").on)
        // A machine too old to say what is off offers no switch at all.
        assertNull(rows(machine(engines = listOf("claude-code", "codex"), off = null)).getValue("codex").on)
        // The whole list, as the switch sends it.
        assertEquals("opencode,codex", turnedOffAfter(listOf("opencode"), "codex", on = false))
        assertEquals("", turnedOffAfter(listOf("opencode"), "opencode", on = true))
    }

    /**
     * ON A CUSTOM IMAGE THE ENGINES ARE ITS OPERATOR'S SETTING, and the list
     * turned off does not apply: no row has the machine's own switch, and
     * one on the list that does not run says Turned off with nothing to
     * press. The same with the image not said.
     */
    @Test
    fun aCustomImageHasNoEngineSwitch() {
        val host = machine(engines = listOf("claude-code", "codex"), image = null, off = listOf("opencode"))
        for (variant in listOf("ghcr.io/example/own-image", null)) {
            val got = rows(host, variant = variant)
            assertEquals(MachineEngineWords.RUNS to null, got.getValue("codex").let { it.state to it.on })
            assertEquals(MachineEngineWords.TURNED_OFF to null, got.getValue("opencode").let { it.state to it.on })
        }
        // And on a published image the same machine has both switches.
        assertEquals(true, rows(host, variant = "engines").getValue("codex").on)
        assertEquals(false, rows(host, variant = "engines").getValue("opencode").on)
    }

    @Test
    fun aMachineWithNoContainerSaysSoAndOffersNoImage() {
        val mac = machine().copy(sandboxed = false, sandboxedWhy = "platform")
        assertEquals(MachineEngineWords.NEEDS_CONTAINER, rows(mac).getValue("codex").state)
        assertEquals(false, rows(mac).getValue("codex").useImage)
    }

    @Test
    fun anImageWithEnginesThatTheMachineDoesNotRunWasTurnedOffByItsOwnSetting() {
        val narrowed = rows(machine(image = listOf("codex", "opencode")))
        assertEquals(MachineEngineWords.TURNED_OFF to null, narrowed.getValue("codex").let { it.state to it.on })
    }
}
