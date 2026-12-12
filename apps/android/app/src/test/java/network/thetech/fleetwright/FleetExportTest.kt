package network.thetech.fleetwright

import java.io.File
import java.time.Instant
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * What a reply from `GET /api/tenant/export` comes to on the phone, and the
 * file a copy is kept in (FleetExport.kt). Same cases as iOS's
 * `FleetExportTests.swift`.
 *
 * WHAT IS PINNED: that a copy is counted from its rows and what it left out;
 * that a 403 is the admin sentence whatever its body; that a reply that is
 * not a copy (not JSON, a refusal in a sentence, JSON without rows) is never
 * treated as one, so nothing is written for it (C-5); that the file is named
 * for the fleet and the UTC day; and that what is written is the reply,
 * unchanged. Where the button sits and who sees it is read by
 * test/fleet-export-android-in-apps.test.js.
 */
class FleetExportTest {

    @get:Rule val folder = TemporaryFolder()

    private val copy = """{"ok":true,"fleet":{"id":"aaaaaaaaaaaaaaaaaaaa","slug":"bbb","origin":"https://fleet.example"},"exportedAt":"2026-12-11T23:59:00.000Z","rows":{"clients":[{"email":"admin@example.com","admin":true}],"hostIds":[],"invites":[]},"withheld":[{"key":"spentTokens","why":"x"},{"key":"enrollment","why":"y"}]}"""

    @Test
    fun aCopyIsCountedFromItsRowsAndWhatItLeftOut() {
        assertEquals(FleetExport.Outcome.Taken(rows = 3, withheld = 2, slug = "bbb"), FleetExport.outcome(200, copy))
        assertEquals(
            "Copied 3 rows, with credentials left out. The copy names the 2 rows it skipped and why.",
            FleetExport.taken(rows = 3, withheld = 2),
        )
        assertEquals("Copied 1 row, with credentials left out. The copy names the 1 row it skipped and why.", FleetExport.taken(1, 1))
        assertEquals("Copied 5 rows, with credentials left out.", FleetExport.taken(5, 0))
    }

    @Test
    fun aFleetWithNoNameIsStillACopy() {
        val single = """{"ok":true,"fleet":null,"rows":{},"withheld":[]}"""
        assertEquals(FleetExport.Outcome.Taken(rows = 0, withheld = 0, slug = null), FleetExport.outcome(200, single))
    }

    @Test
    fun onlyAnAdminMayTakeOne() {
        val refused = """{"ok":false,"error":{"code":"not_admin"},"text":"A copy of the whole fleet is for its admins to take."}"""
        assertEquals(FleetExport.Outcome.NotAdmin, FleetExport.outcome(403, refused))
        assertEquals(FleetExport.Outcome.NotAdmin, FleetExport.outcome(403, "Forbidden"))
    }

    @Test
    fun whatIsNotACopyIsNeverTakenAsOne() {
        val notACopy = FleetExport.Outcome.Failed(FleetExport.NOT_A_COPY)
        assertEquals(notACopy, FleetExport.outcome(200, "<html>gateway</html>"))
        assertEquals(notACopy, FleetExport.outcome(502, ""))
        assertEquals(notACopy, FleetExport.outcome(200, """{"ok":true}"""))
        assertEquals(notACopy, FleetExport.outcome(200, "[1,2]"))
        // A refusal that says why keeps its sentence.
        assertEquals(FleetExport.Outcome.Failed("Not signed in yet."), FleetExport.outcome(503, """{"ok":false,"text":"Not signed in yet."}"""))
        // A body that has rows but says it is not ok is not a copy.
        assertEquals(notACopy, FleetExport.outcome(200, copy.replace("\"ok\":true", "\"ok\":false")))
    }

    @Test
    fun theFileIsNamedForTheFleetAndTheUtcDay() {
        // 23:30 on the 11th in UTC is already the 12th in much of the world.
        val late = Instant.parse("2026-12-11T23:30:00Z")
        assertEquals("fleetwright-bbb-2026-12-11.json", FleetExport.fileName("bbb", late))
        assertEquals("fleetwright-fleet-2026-12-11.json", FleetExport.fileName(null, late))
        assertEquals("fleetwright-fleet-2026-12-11.json", FleetExport.fileName("", late))
        assertEquals("fleetwright-elifleet-2026-12-11.json", FleetExport.fileName("../Eli Fleet", late))
    }

    @Test
    fun whatIsWrittenIsTheReplyUnchanged() {
        val cache = folder.newFolder("cache")
        val file = FleetExport.write(cache, copy, "fleetwright-bbb-2026-12-11.json")
        assertArrayEquals(copy.toByteArray(Charsets.UTF_8), file.readBytes())
        // Nothing half-written beside it, and a second copy replaces the first.
        assertEquals(listOf(file.name), file.parentFile!!.list()!!.toList())
        val again = FleetExport.write(cache, copy, "fleetwright-bbb-2026-12-12.json")
        assertFalse(file.exists())
        FleetExport.discard(cache)
        assertFalse(again.exists())
        assertFalse(File(cache, "fleet-export").exists())
    }
}
