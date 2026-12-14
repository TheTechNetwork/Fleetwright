package network.thetech.fleetwright

import java.security.KeyPairGenerator
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * [OperatorAccess] against test/fixtures/parity/operator-grant.json: one grant
 * as an admin's phone signs it, which src/fleet/protocol/operator-grant.js
 * checks on the coordinator and OperatorGrantTests.swift checks on iOS. The
 * coordinator keeps the signature as evidence of who let the operator in, so
 * the bytes have to be the ones it checks, and a grant changed after signing
 * has to stop holding. And [OperatorAccess.read], which decides that a state
 * this phone could not read is unknown and never off.
 */
class OperatorGrantTest {

    private val fixture: JSONObject by lazy {
        val stream = javaClass.classLoader!!.getResourceAsStream("parity/operator-grant.json")
            ?: error("parity/operator-grant.json is not on the test classpath")
        JSONObject(stream.bufferedReader().use { it.readText() })
    }

    private val grant get() = fixture.getJSONObject("grant")
    private val device get() = fixture.getJSONObject("deviceKey")
    private val signature get() = fixture.getString("signature")

    private fun holds(g: JSONObject, sig: String, key: JSONObject): Boolean =
        XoSetup.verifyKeySig(key, sig, OperatorAccess.grantInput(g).toByteArray(Charsets.UTF_8))

    @Test
    fun buildsTheBytesTheCoordinatorChecks() {
        assertEquals(fixture.getString("signingInput"), OperatorAccess.grantInput(grant))
    }

    /** The grant this phone makes from the same fields is the fixture's, byte for byte. */
    @Test
    fun makesTheGrantInItsShape() {
        val want = grant
        val from = want.getLong("from")
        val made = OperatorAccess.grant(
            want.getString("fleet"), want.getString("level"), want.getLong("until") - from, " Eli@Example.com ", from, want.getString("nonce"),
        )
        assertEquals(fixture.getString("signingInput"), OperatorAccess.grantInput(made))
        assertEquals(listOf(3_600_000L, 86_400_000L, 604_800_000L), OperatorAccess.DURATIONS.map { it.ms })
        val nonce = OperatorAccess.nonce()
        assertTrue(nonce, Regex("^[A-Za-z0-9_-]{16,64}$").matches(nonce))
    }

    @Test
    fun theSignatureHoldsUnderTheDeviceKeyAndNoOther() {
        assertTrue(holds(grant, signature, device))
        assertFalse(holds(grant, signature, fixture.getJSONObject("otherKey")))
        assertEquals(fixture.getString("kid"), IntentSigning.kid(device.getString("x"), device.getString("y")))
    }

    /** Every field changed by one value: none of them holds under the original's signature. */
    @Test
    fun aGrantChangedAfterSigningDoesNotHold() {
        val changed = fixture.getJSONArray("changed")
        assertTrue("the fixture lost its changes", changed.length() >= 4)
        for (i in 0 until changed.length()) {
            val c = changed.getJSONObject(i)
            val g = JSONObject(grant.toString()).put(c.getString("field"), c.get("value"))
            assertFalse(c.getString("why"), holds(g, signature, device))
        }
    }

    /** What this phone sends: the grant, a signature that holds under the key sent beside it, and its id. */
    @Test
    fun signsWhatItSends() {
        val pair = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
        val key = DeviceKey.of(pair.private, pair.public as ECPublicKey, hardware = false)
        val g = OperatorAccess.grant("k3v9q2m7x4t8w1p6r5zc", "fix", 86_400_000L, "eli@example.com", System.currentTimeMillis(), OperatorAccess.nonce())
        val sent = OperatorAccess.signed(g, key)
        assertEquals(key.kid, sent.getString("kid"))
        assertTrue(holds(sent.getJSONObject("grant"), sent.getString("sig"), sent.getJSONObject("key")))
    }

    /** Off only from the coordinator's answer: a 404, a 500 and a reply that is not one are unknown. */
    @Test
    fun aStateItCouldNotReadIsUnknownNeverOff() {
        assertTrue(OperatorAccess.read(404, "Not found") is OperatorAccess.State.Unknown)
        assertTrue(OperatorAccess.read(500, """{"ok":false}""") is OperatorAccess.State.Unknown)
        assertTrue(OperatorAccess.read(200, "<html>") is OperatorAccess.State.Unknown)
        val off = OperatorAccess.read(200, """{"ok":true,"applies":true,"on":false}""")
        assertTrue(off is OperatorAccess.State.Known && !off.access.on && off.access.applies)
        val on = OperatorAccess.read(200, """{"ok":true,"applies":true,"on":true,"level":"look","until":1799586000000,"grantedBy":"eli@example.com"}""")
        assertTrue(on is OperatorAccess.State.Known && on.access.on && on.access.until == 1799586000000L)
        val none = OperatorAccess.read(200, """{"ok":true,"applies":false}""")
        assertTrue(none is OperatorAccess.State.Known && !none.access.applies)
    }

    /**
     * An audit row says who did what and how it ended in words, never an empty
     * slot between two dots, and never puts an admin where the operator goes.
     */
    @Test
    fun anAuditRowIsASentence() {
        val read = OperatorAccess.AuditRow(1, 0, "op@ops.test", "look", "GET /api/hosts", null, "ok")
        assertTrue(OperatorAccess.auditLine(read), OperatorAccess.auditLine(read).endsWith("op@ops.test · GET /api/hosts · done"))
        val granted = OperatorAccess.AuditRow(2, 0, null, "fix", "grant", "eli@example.com", "fix until 2027-01-01T00:00:00.000Z")
        assertTrue(OperatorAccess.auditLine(granted).endsWith("eli@example.com turned operator access on, at Look and fix."))
        val refused = OperatorAccess.AuditRow(3, 0, null, null, "grant", "eli@example.com", "bad_grant:from")
        assertTrue(OperatorAccess.auditLine(refused).endsWith("eli@example.com tried to turn operator access on, and the grant was refused."))
        for (row in listOf(read, granted, refused)) assertFalse(OperatorAccess.auditLine(row).contains("·  ·"))
        val page = OperatorAccess.readAudit(200, """{"ok":true,"more":true,"rows":[{"seq":7,"at":1,"operator":null,"route":"revoke","target":"eli@example.com","result":"off"}]}""")
        assertTrue(page is OperatorAccess.Audit.Rows && page.more && page.rows.single().seq == 7L)
    }

    /** "turned on by ." with nobody to name ends at the time instead. */
    @Test
    fun saysOnWithoutAnEmptyName() {
        assertEquals("On: Look, until Thu 14 Jan 18:00.", OperatorAccess.on("Look", "Thu 14 Jan 18:00", ""))
        assertEquals("On: Look, until Thu 14 Jan 18:00, turned on by eli@example.com.", OperatorAccess.on("Look", "Thu 14 Jan 18:00", "eli@example.com"))
    }

    /** A reply that is not the answer says the coordinator's own sentence; a stopped fleet is said once. */
    @Test
    fun saysTheCoordinatorsOwnSentence() {
        val suspended = """{"ok":false,"error":{"code":"suspended"},"text":"This fleet is suspended."}"""
        assertEquals(OperatorAccess.State.Unknown("This fleet is suspended."), OperatorAccess.read(503, suspended))
        assertEquals("This fleet is suspended.", OperatorAccess.halted(503, suspended))
        assertEquals("This fleet was deleted.", OperatorAccess.halted(410, """{"text":"This fleet was deleted."}"""))
        assertNull(OperatorAccess.halted(500, suspended))
        assertEquals(OperatorAccess.answered(502), OperatorAccess.refusal(502, "<html>"))
        assertEquals(FleetDeletion.State.Unknown("This fleet is suspended."), FleetDeletion.read(503, suspended))
    }

    /** Collapsed rows say how many and the last; "not_invited" is words; a deletion row says its day. */
    @Test
    fun collapsedRowsAndTheirWords() {
        val many = OperatorAccess.AuditRow(4, 0, "op@ops.test", "look", "GET /api/hosts", null, "ok", count = 30, lastAt = 60_000)
        assertTrue(OperatorAccess.auditLine(many).endsWith("op@ops.test · GET /api/hosts · done ×30, last at ${OperatorAccess.moment(60_000)}"))
        val made = OperatorAccess.AuditRow(5, 0, "op@ops.test", null, "init", "koji@c.test", "not_invited")
        assertTrue(OperatorAccess.auditLine(made).endsWith("done, no invitation sent"))
        val scheduled = OperatorAccess.AuditRow(6, 0, "op@ops.test", null, "delete", "2027-01-14T19:05:00.000Z", "scheduled")
        assertTrue(OperatorAccess.auditLine(scheduled).contains(OperatorAccess.zoned(1_799_953_500_000L)))
        assertFalse(OperatorAccess.auditLine(scheduled).contains("2027-01-14T"))
    }

    /** A purge under way is read, and the same content read twice is the same state. */
    @Test
    fun readsAPurgeUnderWayAndEqualContentIsEqual() {
        val body = """{"ok":true,"applies":true,"requested":null,"deleting":{"purgeAt":1799953500000,"confirmedBy":["eli@example.com"],"purging":true}}"""
        val read = FleetDeletion.read(200, body)
        assertTrue(read is FleetDeletion.State.Known && read.deletion.deleting?.purging == true)
        assertEquals(read, FleetDeletion.read(200, body))
    }

    /** The deletion's moment, written as iOS writes it: the zone as an offset from GMT, never a name only one of them knows. */
    @Test
    fun theDeletionMomentIsWrittenAsIOSWritesIt() {
        val was = java.util.TimeZone.getDefault()
        try {
            java.util.TimeZone.setDefault(java.util.TimeZone.getTimeZone("Europe/Paris"))
            assertEquals("Thu 14 Jan 20:05 GMT+1", OperatorAccess.zoned(1_799_953_500_000L))
        } finally {
            java.util.TimeZone.setDefault(was)
        }
    }
}
