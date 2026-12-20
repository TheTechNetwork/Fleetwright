package network.thetech.fleetwright

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Checkpoint commits as this phone says, offers and sends them
 * (Checkpoints.kt, protocol 35), run against the table both phones share.
 *
 * WHAT IS PINNED. The line on a session's page for everything a machine can
 * report, which never says "pushed" without the push the machine recorded
 * (C-5). Which branch names New session takes, the same ones the fleet and
 * every machine take. Whether the section is offered, from what the fleet and
 * the machine said, where "has not said" is never "cannot" and a fleet too
 * old to carry the setting is offered nothing (C-2). And what a start
 * carries: three parameters, the interval always, the switch only when on.
 *
 * The answers live in test/fixtures/parity/checkpoint-line.json, read here
 * and by FleetwrightTests/CheckpointTests.swift; test/checkpoint-in-apps.test.js
 * holds its branch names to the rule in src/fleet/protocol/checkpoint.js. The
 * bytes signed for a start with a checkpoint are IntentSigningTest's, against
 * the shared signing table.
 *
 * A PLAIN JVM UNIT TEST: every function here is pure, so it runs with no
 * emulator. `org.json` is the real implementation (build.gradle.kts).
 */
class CheckpointTest {

    private val table: JSONObject by lazy {
        val stream = javaClass.classLoader!!.getResourceAsStream("parity/checkpoint-line.json")
        requireNotNull(stream) { "parity/checkpoint-line.json is not on the test classpath" }
        JSONObject(stream.bufferedReader().use { it.readText() })
    }

    private fun rows(key: String): List<JSONObject> {
        val array = table.getJSONArray(key)
        return (0 until array.length()).map { array.getJSONObject(it) }
    }

    /** A field that is absent or null in the table is null here, never a default. */
    private fun JSONObject.word(key: String): String? = if (has(key) && !isNull(key)) getString(key) else null
    private fun JSONObject.whole(key: String): Int? = if (has(key) && !isNull(key)) getInt(key) else null
    private fun JSONObject.time(key: String): Long? = if (has(key) && !isNull(key)) getLong(key) else null
    private fun JSONObject.flag(key: String): Boolean? = if (has(key) && !isNull(key)) getBoolean(key) else null

    private fun machine(o: JSONObject) = Checkpoints.Machine(
        hostId = o.getString("hostId"),
        checkpoints = o.flag("checkpoints"),
        why = o.word("why"),
        speaks = o.whole("speaks"),
    )

    @Test
    fun `the table is not empty, because a vacuous pass is the failure this guards`() {
        assertTrue("too few lines were read", rows("lines").size > 10)
        assertTrue("too few branches were read", rows("branches").size > 20)
        assertTrue("too few offers were read", rows("offers").size > 15)
    }

    @Test
    fun `the line on a session's page is the table's for everything a machine can report`() {
        val now = table.getLong("now")
        for (case in rows("lines")) {
            val s = case.getJSONObject("said")
            val said = Checkpoints.Said(
                branch = s.word("branch"),
                every = s.whole("every"),
                allowPublic = s.flag("public"),
                repo = s.word("repo"),
                at = s.time("at"),
                ok = s.flag("ok"),
                pushedAt = s.time("pushedAt"),
                commit = s.word("commit"),
                text = s.word("text"),
            )
            assertEquals(case.getString("why"), case.word("line"), Checkpoints.line(said, now))
        }
    }

    @Test
    fun `a branch is taken or refused as the fleet would`() {
        for (case in rows("branches")) {
            val typed = case.getString("typed")
            val word = when (Checkpoints.branchProblem(typed)) {
                null -> null
                CheckpointWords.NAME_ONE -> "name-one"
                CheckpointWords.NOT_A_NAME -> "not-a-name"
                else -> "another sentence"
            }
            assertEquals("“$typed”", case.word("problem"), word)
        }
    }

    @Test
    fun `the section is offered only where the fleet and the machine can do it`() {
        for (case in rows("offers")) {
            val reachable = case.getJSONArray("reachable")
            val offer = Checkpoints.offer(
                fleetSpeaks = case.whole("fleetSpeaks"),
                newPlatform = case.word("newPlatform"),
                chosen = if (case.has("chosen") && !case.isNull("chosen")) machine(case.getJSONObject("chosen")) else null,
                reachable = (0 until reachable.length()).map { machine(reachable.getJSONObject(it)) },
            )
            val word = when (offer) {
                Checkpoints.Offer.Drawn -> "drawn"
                Checkpoints.Offer.Hidden -> "nothing"
                is Checkpoints.Offer.Says -> offer.text
            }
            assertEquals(case.getString("why"), case.getString("offer"), word)
        }
    }

    /**
     * What a start carries: the interval always, as the digits a number is
     * sent from, and the switch only when it is on. And the fields a held
     * start's grant is made over include all three, or a machine refuses the
     * start it becomes.
     */
    @Test
    fun `a start carries the three parameters and a held start's grant names them`() {
        assertEquals(
            mapOf("checkpointBranch" to "cloud-work", "checkpointEvery" to "30", "checkpointPublic" to "yes"),
            Checkpoints.Ask(branch = "cloud-work", every = 30, allowPublic = true).params,
        )
        assertEquals(
            mapOf("checkpointBranch" to "cloud-work", "checkpointEvery" to "15"),
            Checkpoints.Ask(branch = "cloud-work", every = 15, allowPublic = false).params,
        )
        for (key in listOf("checkpointBranch", "checkpointEvery", "checkpointPublic")) {
            assertTrue("a held start's grant would not name $key", key in HELD_START_KEYS)
        }
        assertTrue(Checkpoints.EVERY_DEFAULT in Checkpoints.EVERY_CHOICES)
    }
}
