package network.thetech.fleetwright

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * EngineFirstUse: which engine a Credentials item asks about, the mark the
 * page leaves on this phone, and which sentences it says.
 * EngineFirstUseTests.swift does the same on iOS. The words themselves, and
 * that the mark is kept under noBackupFilesDir, are held across both phones
 * by test/engine-first-use-in-apps.test.js.
 *
 * WHAT IS PINNED is "once on each phone for each engine": Continue on one
 * engine leaves the other still to be asked, and Not now leaves its own
 * still to be asked. A mark that went to the wrong engine, or one Not now
 * wrote, would let somebody keep a key they were never told about. The
 * marks are the production store, in a folder of the test's own in place of
 * noBackupFilesDir.
 */
class EngineFirstUseTest {
    @get:Rule val folder = TemporaryFolder()

    private fun marks() = EngineFirstUseMarks(folder.root.resolve("engine-first-use"))

    @Test
    fun everyEngineItemAsksAboutItsOwnEngine() {
        assertEquals("codex", EngineFirstUse.engineOfItem("codex"))
        assertEquals("opencode", EngineFirstUse.engineOfItem("copilot"))
        assertEquals("opencode", EngineFirstUse.engineOfItem("apikey:openrouter"))
        assertEquals("opencode", EngineFirstUse.engineOfItem("apikey:ai-gateway"))
        // Every item an engine runs on asks about one, and nothing else does.
        for (item in ENGINE_VAULT_ITEMS) assertNotNull(item, EngineFirstUse.engineOfItem(item))
        assertNull(EngineFirstUse.engineOfItem("claude"))
    }

    @Test
    fun continueOnCodexLeavesOpenCodeUnseen() {
        val marks = marks()
        assertFalse(marks.seen("codex"))
        assertTrue(marks.answered(goOn = true, engine = "codex"))
        assertTrue(marks.seen("codex"))
        assertFalse(marks.seen("opencode"))
        // And it is still there for the next screen that reads it.
        assertTrue(marks().seen("codex"))
    }

    @Test
    fun notNowLeavesItUnseen() {
        val marks = marks()
        assertFalse(marks.answered(goOn = false, engine = "opencode"))
        assertFalse(marks.seen("opencode"))
    }

    /**
     * Each sentence only where it is true: the machine's own for a sign-in on
     * a machine, the vault's for a paste or a key, Codex's renewal for Codex
     * alone, the bill for a key alone.
     */
    @Test
    fun eachSentenceOnlyWhereItApplies() {
        val machine = EngineFirstUse.sentences("codex", EngineFirstUseWhose.YourOwn, EngineFirstUseWay.MACHINE)
        assertTrue(EngineFirstUse.STAYS_ON_THE_MACHINE in machine)
        assertTrue(EngineFirstUse.CODEX_RENEWS in machine)
        assertFalse(EngineFirstUse.savedIn(EngineFirstUseWhose.YourOwn) in machine)
        assertFalse(EngineFirstUse.KEY_BILLED in machine)

        val agent = EngineFirstUseWhose.Member("ops-agent")
        val key = EngineFirstUse.sentences("opencode", agent, EngineFirstUseWay.API_KEY)
        assertTrue(EngineFirstUse.savedIn(agent) in key)
        assertTrue(EngineFirstUse.KEY_BILLED in key)
        assertFalse(EngineFirstUse.STAYS_ON_THE_MACHINE in key)
        assertFalse(EngineFirstUse.CODEX_RENEWS in key)
        assertEquals(EngineFirstUse.usedFor(agent), key.first())
        assertEquals(EngineFirstUse.takenBack(EngineFirstUseWay.API_KEY), key.last())
    }

    /** NOT KNOWN IS NOT NONE: a person's own page counts as having no member only once the vault has said so. */
    @Test
    fun ownPageIsYourOwnOnlyWhenTheVaultSaidNoMember() {
        assertEquals(EngineFirstUseWhose.Member("ops-agent"), EngineFirstUseWhose.of("ops-agent", noMember = false))
        assertEquals(EngineFirstUseWhose.YourOwn, EngineFirstUseWhose.of(null, noMember = true))
        assertEquals(EngineFirstUseWhose.AsYou, EngineFirstUseWhose.of(null, noMember = false))
    }
}
